import os from 'node:os';
import path from 'node:path';
import type {
  Emit,
  MessagesRequest,
  MessagesResponse,
  PermissionContext,
} from '../../multi-core/src/kit/adapter.ts';
import {
  CliHarness,
  type CliTurn,
  commitHarnessResponse,
  continuation,
  digest,
  type HarnessExchange,
  HarnessResponse,
  type HarnessSession,
  type HarnessSessionBase,
  type HarnessUsageFields,
  harnessFailure,
  historyRewound,
  interruptedNotice,
  NativeActionTracker,
  stderrDiagnostics,
  writeNotices,
} from '../../multi-core/src/kit/harness.ts';
import { settleOrAbort } from '../../multi-core/src/kit/util.ts';
import { type GrokAgent, GrokAgents } from './acp.ts';
import type { GrokResult, GrokRunResult, GrokStreamEvent } from './cli.ts';
import { grokFailureAdvice } from './errors.ts';
import type { GrokModel } from './models.ts';
import { selectGrokModel } from './models.ts';
import { type GrokPolicy, grokCompactionPolicy, grokToolCheck } from './permissions.ts';
import { observeGrokEvent } from './progress.ts';
import { grokHistoryHash, prepareGrokRequest } from './request.ts';

export type CheckGrokPermissions = (cwd: string, context: PermissionContext) => Promise<GrokPolicy>;

/** Display tag used in exchange and replay messages, kept as today's messages spell it. */
const PROVIDER = 'Grok';
/** The persisted session discriminator; it is written to disk, so it stays as-is. */
const STORE_PROVIDER = 'grok';

type GrokSaved = HarnessSessionBase & {
  version: 1;
  /** grok's own session, which every later turn resumes. */
  sessionId?: string;
};
type GrokSession = HarnessSession<GrokSaved>;

type GrokSelection = ReturnType<typeof selectGrokModel>;

export class GrokHarness extends CliHarness<GrokSaved, GrokSelection> {
  private readonly models: readonly GrokModel[];
  private readonly agents: GrokAgents;
  private readonly checkPermissions: CheckGrokPermissions;

  constructor(
    models: readonly GrokModel[],
    {
      cwd = process.cwd(),
      stateDirectory = path.join(os.homedir(), '.grok', 'multi-harness'),
      env,
      checkPermissions,
      platform = process.platform,
    }: {
      cwd?: string;
      stateDirectory?: string;
      /** The environment grok starts with: Multi's own home folder (`home.ts`). */
      env: () => Promise<NodeJS.ProcessEnv>;
      checkPermissions?: CheckGrokPermissions;
      platform?: NodeJS.Platform;
    },
  ) {
    super({
      tag: PROVIDER,
      storeProvider: STORE_PROVIDER,
      stateDirectory,
      defaultCwd: cwd,
      platform,
      version: 1,
      fresh: (identity) => ({ version: 1, provider: STORE_PROVIDER, identity, interrupted: false }),
      validate: (saved) => saved.sessionId === undefined || isUuid(saved.sessionId),
    });
    this.models = models;
    this.agents = new GrokAgents({ platform, env });
    this.checkPermissions = checkPermissions ?? missingPermissions;
  }

  protected selection(body: MessagesRequest) {
    return selectGrokModel(this.models, body.model, body.output_config?.effort);
  }

  validate(body: MessagesRequest) {
    const selection = this.selection(body);
    return prepareGrokRequest(body, selection.model.id).inputTokens;
  }

  protected requestKey(body: MessagesRequest) {
    return {
      ...body,
      stream: undefined,
      messages: grokHistoryHash(body.messages),
      system: undefined,
    };
  }

  protected providerError(error: unknown) {
    return new GrokProviderError(error);
  }

  /**
   * Everything a turn needs before grok is asked: the forwarded messages, the checked
   * policy, and a response primed with its opening notices.
   */
  private async openTurn(
    turn: CliTurn<GrokSelection>,
    session: GrokSession,
    wasInterrupted: boolean,
    emit: Emit,
  ): Promise<{
    prepared: ReturnType<typeof prepareGrokRequest>;
    policy: GrokPolicy;
    response: HarnessResponse;
  }> {
    const { body, context, selection, cwd } = turn;
    const messages = session.saved.sessionId ? continuation(body, PROVIDER) : (body.messages ?? []);
    const rewound = historyRewound(session.saved, body.messages ?? [], grokHistoryHash);
    const prepared = prepareGrokRequest({ ...body, messages }, selection.model.id);
    const checked = await this.checkPermissions(cwd, context);
    const policy = context.compaction === undefined ? checked : grokCompactionPolicy();
    const response = new HarnessResponse(
      body.model ?? selection.model.model,
      prepared.inputTokens,
      emit,
    );
    const policyIdentity = digest(policy);
    writeNotices(response, {
      tag: PROVIDER,
      interrupted: wasInterrupted,
      rewound,
      notice: policy.notice,
      noticeChanged: !session.saved.response || session.saved.policyIdentity !== policyIdentity,
    });
    session.saved.policyIdentity = policyIdentity;
    return { prepared, policy, response };
  }

  protected async execute(
    turn: CliTurn<GrokSelection>,
    session: GrokSession,
    exchange: HarnessExchange,
    emit: Emit,
  ): Promise<MessagesResponse> {
    const { selection, cwd, key, observe } = turn;
    const signal = exchange.controller.signal;
    const wasInterrupted = session.saved.interrupted;
    let agent: GrokAgent | undefined;
    let failed = true;
    try {
      const { prepared, policy, response } = await this.openTurn(
        turn,
        session,
        wasInterrupted,
        emit,
      );
      signal.throwIfAborted();
      agent = await this.agents.acquire(
        turn.identity,
        { cwd, model: selection.model.id, session: session.saved.sessionId },
        signal,
      );
      if (session.saved.sessionId !== agent.sessionId) {
        // grok's session exists now. Recorded before the turn so a crash resumes it.
        session.saved.sessionId = agent.sessionId;
        session.saved.interrupted = true;
        await this.store.save(session);
      }
      await agent.configure({
        model: selection.model.id,
        effort: selection.effort,
        mode: policy.mode,
      });
      // Each finished tool call becomes a display row, named after grok's own tool.
      const actions = new NativeActionTracker(PROVIDER, observe, (block) =>
        response.displayRow(block),
      );
      const outcome = await settleOrAbort(
        agent.run({
          text: wasInterrupted
            ? `${interruptedNotice(PROVIDER)}\n\n${prepared.prompt}`
            : prepared.prompt,
          check: grokToolCheck(policy),
          signal,
          onEvent: (event) => eventText(event, response, actions),
        }),
        signal,
        'Grok native run',
      );
      const reply = await this.settle({
        session,
        response,
        outcome,
        selection,
        key,
        exchange,
        actions,
      });
      failed = false;
      return reply;
    } catch (error) {
      if (error instanceof GrokProviderError) {
        throw error;
      }
      // The turn ended without a terminal result. If grok's session exists, its turn may
      // have run steps, so the next request resumes it and says so.
      if (session.saved.sessionId) {
        session.saved.interrupted = true;
        await this.store.save(session).catch(() => {
          // The run failure below is the more useful error to surface.
        });
      }
      throw new GrokProviderError(error);
    } finally {
      if (agent) {
        this.agents.release(agent, { failed });
      }
    }
  }

  private async settle(run: {
    session: GrokSession;
    response: HarnessResponse;
    outcome: GrokRunResult;
    selection: GrokSelection;
    key: string;
    exchange: HarnessExchange;
    actions: NativeActionTracker;
  }): Promise<MessagesResponse> {
    const { session, response, outcome, selection, key, exchange, actions } = run;
    const result = outcome.result;
    if (result.stopReason !== 'end_turn') {
      // Only end_turn is a finished answer. A cancelled or refused turn may have run
      // steps, so the next request resumes the session with the interruption notice.
      session.saved.interrupted = true;
      await this.store.save(session);
      throw new GrokProviderError(`Grok stopped before finishing its turn (${result.stopReason})`);
    }
    response.text(actions.text(result.turns));
    const diagnostics = stderrDiagnostics(outcome.stderr);
    if (diagnostics) {
      response.text(`[Grok] ${diagnostics}\n`);
    }
    const finished = response.finish(toHarnessUsage(result), selection.model.id, selection.effort);
    return commitHarnessResponse({
      session,
      store: this.store,
      finished,
      exchange,
      key,
      update: (saved) => {
        saved.interrupted = false;
      },
    });
  }

  async close() {
    await super.close();
    await this.agents.closeAll();
  }
}

/** Assistant text streams; native tool calls become display rows. */
function eventText(
  event: GrokStreamEvent,
  response: HarnessResponse,
  actions: NativeActionTracker,
) {
  if (event.event === 'text') {
    response.text(event.text);
    return;
  }
  observeGrokEvent(event, actions);
}

/** grok reports the turn's sums and its last call's context; a cancelled turn reports none. */
function toHarnessUsage(result: GrokResult): HarnessUsageFields | undefined {
  const usage = result.usage;
  if (usage === undefined) {
    return undefined;
  }
  return {
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.cache_read_input_tokens,
    cacheCreate: usage.cache_creation_input_tokens,
    reasoning: usage.reasoning_tokens,
    total: usage.total_tokens,
    ...(result.context === undefined ? {} : { context: { input: result.context } }),
    ...(result.turns === undefined ? {} : { calls: result.turns }),
  };
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value);
}

const missingPermissions: CheckGrokPermissions = async () => {
  throw new Error('Grok native permission policy is not configured');
};

class GrokProviderError extends Error {
  readonly failure: { status: number; message: string };
  constructor(error: unknown) {
    // Deterministic failures are request errors; retrying them repeats a paid run.
    const failure = harnessFailure(error, 'unknown Grok failure', grokFailureAdvice);
    super(failure.message, { cause: error });
    this.name = 'GrokProviderError';
    this.failure = failure;
  }
}
