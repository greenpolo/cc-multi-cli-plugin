import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type Emit,
  type MessagesRequest,
  type MessagesResponse,
  nativeSpelling,
  type PermissionContext,
} from '../../multi-core/src/kit/adapter.ts';
import {
  CliHarness,
  type CliTurn,
  commitHarnessResponse,
  continuation,
  digest,
  type HarnessExchange,
  HarnessModelCalls,
  HarnessResponse,
  type HarnessSession,
  type HarnessSessionBase,
  type HarnessUsageFields,
  harnessFailure,
  historyRewound,
  interruptedNotice,
  NativeActionTracker,
  type ProviderDoorHandler,
  type RunMailbox,
  safeText,
  stderrDiagnostics,
  terminalSuffix,
  withClaudeSkillFiles,
  writeNotices,
} from '../../multi-core/src/kit/harness.ts';
import { isRecord, settleOrAbort } from '../../multi-core/src/kit/util.ts';
import { antigravityAgentsDirectory, ensureAntigravityAgent } from './agents.ts';
import { serveClaudeCalls } from './claude-calls.ts';
import type {
  AntigravityResult,
  AntigravityRunResult,
  AntigravityStreamEvent,
  AntigravityUsage,
} from './cli.ts';
import { antigravityBrainDirectory, antigravitySettingsFile } from './hooks.ts';
import type { AntigravityModel } from './models.ts';
import { selectAntigravityModel } from './models.ts';
import { type AntigravityPolicy, antigravityCompactionDenyList } from './permissions.ts';
import {
  observeAntigravityCall,
  observeAntigravityInit,
  observeAntigravityStep,
} from './progress.ts';
import { antigravityHistoryHash, prepareAntigravityRequest } from './request.ts';
import { ANTIGRAVITY_DOOR_HOSTS, ensureStandIns, StandIns, type StandInTurn } from './stand-ins.ts';
import {
  AntigravityProcess,
  AntigravityProcesses,
  type AntigravityProcessSpec,
  type AntigravityTurnPolicy,
} from './stream.ts';

export type CheckAntigravityPermissions = (
  cwd: string,
  context: PermissionContext,
) => Promise<AntigravityPolicy>;

export type ObserveAntigravityTurn = (
  spec: AntigravityProcessSpec,
) => ((event: AntigravityStreamEvent) => void) | undefined;

const PROVIDER = 'antigravity';
const TAG = 'Antigravity';
/** Claude Code tools that carry out agy's own question box and timers. */
const CLAUDE_CALL_TOOLS = ['AskUserQuestion', 'ScheduleWakeup', 'CronCreate'];
const SESSION_VERSION = 2;

type Saved = HarnessSessionBase & {
  version: typeof SESSION_VERSION;
  conversationId?: string;
  usage?: AntigravityUsage;
};
type Session = HarnessSession<Saved>;

function modelEffort(model: AntigravityModel): AntigravityProcessSpec['effort'] {
  if (model.effort) {
    return model.effort;
  }
  const suffix = model.id.split('-').at(-1);
  return suffix === 'low' || suffix === 'medium' || suffix === 'high' ? suffix : undefined;
}

/** What the conversation's agy must have been started with to run this turn. */
function processSpec(
  cwd: string,
  model: AntigravityModel,
  agent: string | undefined,
  conversation: string | undefined,
  standIns: string | undefined,
): AntigravityProcessSpec {
  return {
    cwd,
    model: model.id,
    effort: modelEffort(model),
    ...(agent ? { agent } : {}),
    ...(conversation ? { conversation } : {}),
    ...(standIns ? { standIns } : {}),
  };
}

function customAgent(context: PermissionContext | undefined) {
  return { customAgent: context?.instructions !== undefined };
}

function deniedForRun(policy: AntigravityPolicy, context: PermissionContext) {
  return context.compaction === undefined ? policy.denied : antigravityCompactionDenyList();
}

/** A compaction turn runs no tools, so no shell command is admitted either. */
function readShellForRun(policy: AntigravityPolicy, context: PermissionContext) {
  return context.compaction === undefined ? policy.readShell : undefined;
}

/** A compaction turn is tool-free: nothing is allowed, whatever the catalog adds. */
function allowedForRun(policy: AntigravityPolicy, context: PermissionContext) {
  if (context.compaction !== undefined) {
    return [];
  }
  return policy.allowed;
}

function noticeForRun(policy: AntigravityPolicy, context: PermissionContext) {
  return context.compaction === undefined
    ? policy.notice
    : 'Compaction summary; native tools disabled.';
}

/** What a turn passes to agy's hook, and the notice it opens with. */
function policyForRun(policy: AntigravityPolicy, context: PermissionContext) {
  return {
    nativeDenied: deniedForRun(policy, context),
    nativeAllowed: allowedForRun(policy, context) ?? null,
    nativeReadShell: readShellForRun(policy, context) ?? null,
    notice: noticeForRun(policy, context),
  };
}

export class AntigravityHarness extends CliHarness<Saved, AntigravityModel> {
  private readonly models: readonly AntigravityModel[];
  private readonly processes: AntigravityProcesses;
  private readonly observeTurn: ObserveAntigravityTurn | undefined;
  private readonly checkPermissions: CheckAntigravityPermissions;
  private readonly agentsDirectory: string;
  private readonly brainDirectory: string;
  /** Where each agy's rules file lives (`stream.ts`). */
  private readonly policyDirectory: string;
  private unindexedSteps = 0;
  /** Each agy's stand-ins, by its key through the provider door. */
  private readonly standIns = new Map<string, StandIns>();
  /** agy's model calls come through the provider door; stand-ins answer their own. */
  readonly door: ProviderDoorHandler = {
    hosts: ANTIGRAVITY_DOOR_HOSTS,
    handle: async (request) => this.standIns.get(request.key)?.handle(request),
  };

  constructor(
    models: readonly AntigravityModel[],
    {
      cwd = process.cwd(),
      stateDirectory = path.join(
        path.dirname(antigravitySettingsFile({ homedir: os.homedir() })),
        'multi-harness',
      ),
      checkPermissions,
      observeTurn,
      platform = process.platform,
      agentsDirectory = antigravityAgentsDirectory({ platform }),
      brainDirectory = antigravityBrainDirectory({ platform }),
    }: {
      cwd?: string;
      stateDirectory?: string;
      checkPermissions?: CheckAntigravityPermissions;
      /** Live tests only: sees each turn's agy spec and its events. */
      observeTurn?: ObserveAntigravityTurn;
      platform?: NodeJS.Platform;
      agentsDirectory?: string;
      brainDirectory?: string;
    } = {},
  ) {
    super({
      tag: TAG,
      storeProvider: PROVIDER,
      stateDirectory,
      defaultCwd: cwd,
      platform,
      version: SESSION_VERSION,
      fresh: (identity) => ({
        version: SESSION_VERSION,
        provider: PROVIDER,
        identity,
        interrupted: false,
      }),
      validate: (saved) => validUsage(saved.usage),
    });
    this.models = models;
    this.observeTurn = observeTurn;
    this.policyDirectory = path.join(stateDirectory, 'policy');
    this.processes = new AntigravityProcesses({
      policyDirectory: this.policyDirectory,
      platform,
    });
    this.checkPermissions = checkPermissions ?? missingPermissions;
    this.agentsDirectory = agentsDirectory;
    this.brainDirectory = brainDirectory;
  }

  protected selection(body: MessagesRequest) {
    return selectAntigravityModel(this.models, body.model, body.output_config?.effort);
  }

  validate(body: MessagesRequest, context?: PermissionContext) {
    const model = this.selection(body);
    return prepareAntigravityRequest(body, model.id, customAgent(context)).inputTokens;
  }

  protected requestKey(body: MessagesRequest) {
    return {
      ...body,
      // Both spellings of a model name the same native request. Keying on the tagged one
      // would let the plain spelling miss a completed exchange and dispatch it a second
      // time, which is exactly what happens across a MULTI_DISABLE_1M_CONTEXT change.
      model: nativeSpelling(body.model),
      stream: undefined,
      messages: antigravityHistoryHash(body.messages),
      system: undefined,
    };
  }

  protected providerError(error: unknown) {
    return new AntigravityProviderError(error);
  }

  protected async execute(
    turn: CliTurn<AntigravityModel>,
    session: Session,
    exchange: HarnessExchange,
    emit: Emit,
  ): Promise<MessagesResponse> {
    try {
      // Inside the try: a busy agent must be refused with this provider's own
      // failure, whose status is deterministic rather than retryable. The turn is
      // owned from here on, so every exit below releases it.
      const messages = session.saved.conversationId
        ? continuation(turn.body, TAG)
        : (turn.body.messages ?? []);
      const rewound = historyRewound(
        session.saved,
        turn.body.messages ?? [],
        antigravityHistoryHash,
      );
      return await this.runTurn(turn, { session, messages, rewound }, exchange, emit);
    } catch (error) {
      if (error instanceof AntigravityProviderError) {
        throw error;
      }
      throw new AntigravityProviderError(error);
    }
  }

  private async runTurn(
    turn: CliTurn<AntigravityModel>,
    acquired: { session: Session; messages: MessagesRequest['messages']; rewound: boolean },
    exchange: HarnessExchange,
    emit: Emit,
  ): Promise<MessagesResponse> {
    const { body, context, cwd, key } = turn;
    const model = turn.selection;
    const { session, messages, rewound } = acquired;
    const signal = exchange.controller.signal;
    let initConversationId: string | undefined;
    try {
      const policy = await this.checkPermissions(cwd, context);
      // agy's own plan mode, on this turn only; Multi's hook keeps it read-only. A
      // compaction summary is not a plan, whatever mode the session is in.
      const plan = policy.plan && context.compaction === undefined;
      const prepared = prepareAntigravityRequest({ ...body, messages }, model.id, {
        ...customAgent(context),
        plan,
      });
      // Claude Code's skills, as agy uses its own: by reading each one's file where it is.
      prepared.prompt = await withClaudeSkillFiles(prepared.prompt, cwd);
      const standInTurn = await this.standInTurn(turn, plan);
      // A custom Claude agent's body replaces agy's own system prompt, as it replaces Claude's.
      const agent =
        context.instructions === undefined
          ? undefined
          : await ensureAntigravityAgent(context.instructions, this.agentsDirectory);
      if (session.saved.interrupted) {
        prepared.prompt = `${interruptedNotice(TAG)}\n\n${prepared.prompt}`;
      }
      const runPolicy = policyForRun(policy, context);
      const { notice } = runPolicy;
      const response = new HarnessResponse(body.model ?? model.model, prepared.inputTokens, emit);
      const policyIdentity = digest({
        denied: runPolicy.nativeDenied,
        allowed: runPolicy.nativeAllowed,
        readShell: runPolicy.nativeReadShell,
        plan: policy.plan,
        notice,
      });
      writeNotices(response, {
        tag: TAG,
        interrupted: session.saved.interrupted,
        rewound,
        notice,
        noticeChanged: !session.saved.response || session.saved.policyIdentity !== policyIdentity,
      });
      session.saved.policyIdentity = policyIdentity;
      signal.throwIfAborted();
      let streamed = '';
      let initSave: Promise<void> | undefined;
      // Each finished tool step becomes a display row in this reply, named after
      // agy's own tool; the terse summary is written when the run commits.
      const actions = new NativeActionTracker(TAG, turn.observe, (block) =>
        response.displayRow(block),
      );
      const calls = new HarnessModelCalls();
      const spec = processSpec(
        cwd,
        model,
        agent,
        session.saved.conversationId,
        standInTurn?.digest,
      );
      const watch = this.observeTurn?.(spec);
      const agy = await this.processes.acquire(turn.identity, spec, signal, turn.door);
      const standIns = standInTurn && this.standInsOf(agy);
      const started = Date.now();
      let outcome: Awaited<ReturnType<typeof agy.run>>;
      let failed = true;
      const onEvent = (event: AntigravityStreamEvent) => {
        watch?.(event);
        this.eventText(
          event,
          response,
          { actions, calls },
          (text) => {
            streamed += text;
          },
          (conversationId) => {
            session.saved.conversationId = conversationId;
            session.saved.interrupted = true;
            initConversationId = conversationId;
            // Best-effort durability write: if the gateway crashes before a
            // terminal result arrives, the next request resumes this native
            // conversation with the interrupted notice instead of starting a
            // fresh one. Fired here, not awaited here, so it never blocks the
            // stream; awaited below before the terminal result is processed.
            initSave = this.store.save(session).catch(() => {
              // The run continues regardless of a failed durability write.
            });
          },
        );
      };
      // What the main agent sends while the turn runs reaches agy's model at its next
      // call; a compaction turn is no one's to steer.
      const mailbox = context.compaction === undefined ? turn.mailbox : undefined;
      mailbox?.open((text) => agy.post(text));
      standIns?.bind(standInTurn);
      const stopCalls = this.serveCalls(agy, turn);
      try {
        outcome = await settleOrAbort(
          agy.run({
            ...this.turnInput(prepared.prompt, runPolicy, plan),
            signal,
            onEvent,
          }),
          signal,
          'Antigravity native run',
        );
        outcome = await this.answerLateMessages(agy, mailbox, outcome, (text) =>
          settleOrAbort(
            agy.run({ ...this.turnInput(text, runPolicy, plan), signal, onEvent }),
            signal,
            'Antigravity native run',
          ),
        );
        failed = outcome.result.status !== 'SUCCESS';
        if (context.nativeCompaction) {
          outcome = await this.compactNatively(agy, runPolicy, signal, outcome, {
            instructions: compactInstructions(body),
          });
        }
      } finally {
        stopCalls();
        standIns?.bind(undefined);
        mailbox?.close();
        this.processes.release(agy, { failed });
        // The save the turn's start fired settles before any other save of this session.
        await initSave;
      }
      const result = outcome.result;
      appendDiagnostics(response, result, outcome.stderr);
      await this.offerPlan(response, plan, result, started);
      if (result.status !== 'SUCCESS') {
        await this.recordFailure(session, result, {
          started: initConversationId !== undefined || streamed.length > 0 || calls.count > 0,
        });
      }
      return await this.commit(session, response, result, exchange, key, model, {
        streamed,
        summary: actions.text(calls.count),
        calls,
      });
    } catch (error) {
      // The run ended without a terminal result (abort, kill, or a CLI/parse
      // failure). If agy ever reported a conversation id for this attempt, the
      // native turn's completion is unknown; flag it so the next request can
      // ask agy to report its own state instead of guessing.
      if (!(error instanceof AntigravityProviderError) && initConversationId !== undefined) {
        session.saved.interrupted = true;
        await this.store.save(session).catch(() => {
          // The run failure below is the more useful error to surface.
        });
      }
      throw error;
    }
  }

  /** agy reported the turn as failed: what it may have done is recorded, then it fails. */
  private async recordFailure(
    session: Session,
    result: AntigravityResult,
    { started }: { started: boolean },
  ): Promise<never> {
    session.saved.conversationId = result.conversation_id;
    // A failed run may still have executed steps. Keep the interruption flag so a retry
    // tells the native conversation what may already have happened.
    session.saved.interrupted = started;
    // agy's usage is cumulative for the conversation, so the failed turn's share is
    // recorded here rather than charged to the next turn.
    if (result.usage) {
      session.saved.usage = result.usage;
    }
    await this.store.save(session);
    throw new AntigravityProviderError(result.error ?? `Antigravity run ${result.status}`);
  }

  /** The turn is durable before its terminal events reach the caller. */
  private async commit(
    session: Session,
    response: HarnessResponse,
    result: AntigravityResult,
    exchange: HarnessExchange,
    key: string,
    model: AntigravityModel,
    text: { streamed: string; summary: string; calls: HarnessModelCalls },
  ): Promise<MessagesResponse> {
    response.text(terminalSuffix(text.streamed, result.response));
    response.text(text.summary);
    // Only the turn's consumption is cumulative across a resumed conversation;
    // the last call's context is that call's own count and never goes through the delta.
    const finished = response.finish(
      text.calls.turn(usageFields(usageDelta(result.usage, session.saved.usage))),
      model.id,
      // A pinned `-xhigh` row takes no effort flag; its ID names the effort that ran.
      modelEffort(model) ?? (model.id.endsWith('-xhigh') ? 'xhigh' : undefined),
    );
    return commitHarnessResponse({
      session,
      store: this.store,
      finished,
      exchange,
      key,
      update: (saved) => {
        saved.conversationId = result.conversation_id;
        saved.interrupted = false;
        saved.usage = result.usage;
      },
    });
  }

  /** What agy is sent for the turn: on a Plan turn, its own `/plan`. */
  /**
   * Messages the main agent sent that the turn ended before agy's model could read: each
   * batch is the conversation's next turn on the same agy, streamed into the same reply,
   * as Claude reads such a message before its turn is over. The mailbox closes once
   * nothing is left, so what comes later is the gateway's to deliver.
   */
  private async answerLateMessages(
    agy: AntigravityProcess,
    mailbox: RunMailbox | undefined,
    first: AntigravityRunResult,
    next: (text: string) => Promise<AntigravityRunResult>,
  ): Promise<AntigravityRunResult> {
    let outcome = first;
    while (mailbox && outcome.result.status === 'SUCCESS') {
      let late = await agy.takeInbox();
      if (!late.length) {
        // Closed, the mailbox takes nothing more; one last look finds what came meanwhile.
        mailbox.close();
        late = await agy.takeInbox();
        if (!late.length) {
          break;
        }
        mailbox.open((text) => agy.post(text));
      }
      // agy's own Plan stays on for the run: `/plan` keeps a steering message from
      // reading as approval of the plan.
      outcome = await next(late.join('\n\n'));
    }
    if (mailbox) {
      mailbox.close();
      // A turn that failed leaves nothing for a later turn of this agy to read.
      await agy.takeInbox();
    }
    return outcome;
  }

  private turnInput(
    prompt: string,
    runPolicy: ReturnType<typeof policyForRun>,
    plan: boolean,
  ): { text: string; policy: AntigravityTurnPolicy } {
    return {
      text: plan ? `/plan ${prompt}` : prompt,
      policy: {
        denied: runPolicy.nativeDenied,
        allowed: runPolicy.nativeAllowed,
        readShell: runPolicy.nativeReadShell,
        // agy writes its implementation plan into its own artifact folder.
        planWrites: plan ? this.brainDirectory : null,
      },
    };
  }

  /** A Plan turn that wrote agy's implementation plan offers it for Claude's approval. */
  private async offerPlan(
    response: HarnessResponse,
    plan: boolean,
    result: AntigravityResult,
    started: number,
  ) {
    if (!plan || result.status !== 'SUCCESS') {
      return;
    }
    const written = await this.planWritten(result.conversation_id, started);
    if (written) {
      response.planForApproval(written);
    }
  }

  /**
   * On a `/compact` the user typed: Claude's summary is written, then agy compacts its own
   * context with its own `/compact` and the user's instructions, so both sides shrink, each
   * its own way. Claude's automatic compaction never runs it: it fires on Claude's timing,
   * when agy's prompt cache may be cold. A failed /compact never fails Claude's.
   *
   * agy's own `/compact` on the conversation, as its own turn with no tools. Its usage is
   * the conversation's new total, so the turn reports what both calls consumed.
   */
  private async compactNatively(
    agy: AntigravityProcess,
    runPolicy: ReturnType<typeof policyForRun>,
    signal: AbortSignal,
    summary: AntigravityRunResult,
    { instructions }: { instructions: string },
  ): Promise<AntigravityRunResult> {
    if (summary.result.status !== 'SUCCESS') {
      return summary;
    }
    try {
      const compacted = await settleOrAbort(
        agy.run({
          text: instructions ? `/compact ${instructions}` : '/compact',
          policy: {
            denied: runPolicy.nativeDenied,
            allowed: runPolicy.nativeAllowed,
            readShell: runPolicy.nativeReadShell,
          },
          signal,
          onEvent: () => {
            // The checkpoint carries no text for Claude; its summary stays in agy.
          },
        }),
        signal,
        'Antigravity native compaction',
      );
      if (compacted.result.status !== 'SUCCESS') {
        return summary;
      }
      return {
        ...summary,
        result: { ...summary.result, usage: compacted.result.usage ?? summary.result.usage },
      };
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      return summary;
    }
  }

  /** agy's implementation plan for this conversation, when this turn wrote it. */
  private async planWritten(
    conversationId: string | undefined,
    since: number,
  ): Promise<string | undefined> {
    if (!conversationId || !/^[\w-]+$/.test(conversationId)) {
      return undefined;
    }
    const file = path.join(this.brainDirectory, conversationId, 'implementation_plan.md');
    try {
      // A coarse file clock can stamp a write just before the turn's own start.
      if ((await stat(file)).mtimeMs < since - 2000) {
        return undefined;
      }
      const plan = (await readFile(file, 'utf8')).trim();
      return plan || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Claude Code's agent types as agy's own subagents (stand-ins.ts), when Claude Code offers
   * this turn its Agent tool and agy can run behind the provider door. Plan and compaction
   * turns start no subagents of Claude's.
   */
  private async standInTurn(
    turn: CliTurn<AntigravityModel>,
    plan: boolean,
  ): Promise<(StandInTurn & { digest: string }) | undefined> {
    const call = turn.tools?.call;
    const types = turn.tools?.agentTypes ?? [];
    const { mailbox } = turn;
    if (
      !(call && mailbox && turn.door && types.length) ||
      plan ||
      turn.context.compaction !== undefined
    ) {
      return undefined;
    }
    const { names, digest } = await ensureStandIns(types, this.agentsDirectory);
    return { call, mailbox, types: names, digest };
  }

  /**
   * agy's own question box and timers, carried out by Claude Code's while the turn runs
   * (`claude-calls.ts`): only the tools Claude Code offers this request, and none to a
   * compaction turn. Returns what stops serving them.
   */
  private serveCalls(agy: AntigravityProcess, turn: CliTurn<AntigravityModel>): () => void {
    const tools = turn.tools;
    const offered = CLAUDE_CALL_TOOLS.filter((name) => tools?.offers(name));
    if (!tools || !offered.length || turn.context.compaction !== undefined) {
      return () => undefined;
    }
    const controller = new AbortController();
    void serveClaudeCalls(
      agy.calls,
      offered,
      (request) =>
        offered.includes(request.tool)
          ? tools.call(request.tool, request.input)
          : Promise.reject(new Error(`Claude Code offers no tool named ${request.tool} here.`)),
      controller.signal,
    ).catch(() => {
      // Calls that cannot be served leave agy's own tools to answer.
    });
    return () => controller.abort();
  }

  /**
   * Claude Code's `/btw`: a fresh agy with no tools answers it from the conversation Claude
   * Code sends, as Claude answers in a fork, so neither the question nor its answer joins
   * the native conversation. agy's own `/btw` needs its interactive screen: a background
   * agy ends with an error on it (agy 1.5.25).
   */
  async sideQuestion(body: MessagesRequest, signal: AbortSignal, cwd = process.cwd()) {
    const model = this.selection(body);
    const { prompt } = prepareAntigravityRequest(body, model.id);
    const agy = new AntigravityProcess(processSpec(cwd, model, undefined, undefined, undefined), {
      identity: `side-question-${randomUUID()}`,
      policyFile: path.join(this.policyDirectory, `${randomUUID()}.json`),
      platform: this.platform,
    });
    try {
      const outcome = await settleOrAbort(
        agy.run({
          text: prompt,
          policy: { denied: antigravityCompactionDenyList(), allowed: null, readShell: null },
          signal,
        }),
        signal,
        'Antigravity side question',
      );
      if (outcome.result.status !== 'SUCCESS') {
        throw new Error(outcome.result.error ?? 'Antigravity ended without an answer');
      }
      return outcome.result.response ?? '';
    } finally {
      await agy.close();
    }
  }

  /** The stand-ins of an agy behind the door, kept for as long as that agy runs. */
  private standInsOf(agy: AntigravityProcess): StandIns | undefined {
    const key = agy.door?.key;
    if (!key) {
      return undefined;
    }
    let standIns = this.standIns.get(key);
    if (!standIns) {
      const created = new StandIns();
      this.standIns.set(key, created);
      void agy.exited.then(() => {
        created.close();
        this.standIns.delete(key);
      });
      standIns = created;
    }
    return standIns;
  }

  async close() {
    await super.close();
    await this.processes.closeAll();
  }

  private eventText(
    event: AntigravityStreamEvent,
    response: HarnessResponse,
    observers: { actions: NativeActionTracker; calls: HarnessModelCalls },
    add: (text: string) => void,
    init: (conversationId: string) => void,
  ) {
    const { actions, calls } = observers;
    if (event.event === 'init') {
      init(event.conversation_id);
      observeAntigravityInit(event.init, actions);
      return;
    }
    if (event.event !== 'step_update') {
      return;
    }
    const update = event.step_update;
    // A call's usage arrives on the same update as its last text, so it is read first.
    observeAntigravityCall(update, calls);
    if (typeof update.text_delta === 'string') {
      add(update.text_delta);
      response.text(update.text_delta);
      return;
    }
    observeAntigravityStep(update, actions, () => `tool-${++this.unindexedSteps}`);
  }
}

/**
 * The instructions the user typed after `/compact`, which Claude Code puts at the end of its
 * summary request under "Additional Instructions:". agy's own `/compact` takes them too.
 */
function compactInstructions(body: MessagesRequest): string {
  const last = body.messages?.at(-1);
  const content = last?.role === 'user' ? last.content : undefined;
  const text =
    typeof content === 'string'
      ? content
      : (content ?? [])
          .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
          .join('\n');
  const marker = text.lastIndexOf('Additional Instructions:');
  if (marker === -1) {
    return '';
  }
  const rest = text.slice(marker + 'Additional Instructions:'.length);
  const end = rest.search(/\n\s*\n(?:For this reply only|Keep this part)/);
  return (end === -1 ? rest : rest.slice(0, end)).trim().slice(0, 4000);
}

function appendDiagnostics(response: HarnessResponse, result: AntigravityResult, stderr: string) {
  const denied = result.denied_actions;
  if (Array.isArray(denied) && denied.length) {
    const detail = denied
      .map((action) => {
        if (isRecord(action)) {
          return [action.display_name, action.action, action.reason]
            .filter((item) => typeof item === 'string')
            .join(':');
        }
        return String(action);
      })
      .join(', ');
    response.text(`[${TAG}] denied actions: ${safeText(detail)}\n`);
  }
  const diagnostics = stderrDiagnostics(stderr);
  if (diagnostics) {
    response.text(`[${TAG}] ${diagnostics}\n`);
  }
}

/** agy counts a resumed conversation cumulatively; a turn reports only its own share. */
function usageDelta(current: AntigravityUsage | undefined, previous: AntigravityUsage | undefined) {
  if (!current || !previous) {
    return current;
  }
  const delta: AntigravityUsage = {};
  for (const key of [
    'input_tokens',
    'output_tokens',
    'thinking_tokens',
    'cache_read_tokens',
    'total_tokens',
  ] as const) {
    const value = current[key];
    const old = previous[key];
    if (value !== undefined) {
      delta[key] = old !== undefined && value >= old ? value - old : value;
    }
  }
  return delta;
}

/** agy's usage vocabulary, mapped onto the shared one. */
function usageFields(usage: AntigravityUsage | undefined): HarnessUsageFields | undefined {
  if (usage === undefined) {
    return undefined;
  }
  return {
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.cache_read_tokens,
    reasoning: usage.thinking_tokens,
    total: usage.total_tokens,
  };
}

function validUsage(usage: AntigravityUsage | undefined) {
  return (
    usage === undefined ||
    (isRecord(usage) &&
      Object.values(usage).every(
        (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
      ))
  );
}

const missingPermissions: CheckAntigravityPermissions = async () => {
  throw new Error('Antigravity native permission policy is not configured');
};

class AntigravityProviderError extends Error {
  readonly failure: { status: number; message: string };
  constructor(error: unknown) {
    // Deterministic refusals are request errors: a retryable status turned one
    // into ten paid attempts.
    const failure = harnessFailure(error, 'unknown Antigravity failure');
    super(failure.message, { cause: error });
    this.name = 'AntigravityProviderError';
    this.failure = failure;
  }
}
