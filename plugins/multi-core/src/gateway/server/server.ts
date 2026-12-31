import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import http from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promptBesideNotices, requestNotices, type TaskNotice } from '../claude-tools/notices.ts';
import {
  agentTypes,
  HARNESS_TOOLS,
  newToolCallId,
  offeredToolNames,
} from '../claude-tools/offer.ts';
import type { PreparedRequest } from '../direct/request.ts';
import { UpstreamFailure } from '../direct/request.ts';
import { forAnthropic } from '../direct/responses.ts';
import {
  emitHandback,
  handbackOffered,
  type handbackRequestKind,
  recordedReport,
  withHandback,
} from '../harness/handback.ts';
import type { NativeHarness } from '../harness/native-harness.ts';
import { harnessHistoryHash } from '../harness/notices.ts';
import {
  emitPlanApproval,
  planApprovalOffered,
  withPlanApproval,
} from '../harness/plan-approval.ts';
import type { NativeObservation } from '../harness/progress.ts';
import { ModBridge } from '../mod/bridge.ts';
import {
  DisplayRows,
  FollowUpUnavailable,
  RunRows,
  recordedRest,
  unavailableFollowUp,
} from '../mod/display-rows.ts';
import { ModSessionKeys } from '../mod/keys.ts';
import { ProviderUsageDashboard } from '../mod/provider-usage.ts';
import { ReceiptLedger } from '../mod/receipts.ts';
import { handleModRoute } from '../mod/routes.ts';
import type { ConnectedProvider } from '../providers/adapter.ts';
import type { PermissionContext, PermissionModes } from '../providers/mode-hook.ts';
import {
  harnessProvider,
  isHarnessProvider,
  providerManifest,
  providerOf,
} from '../providers/provider.ts';
import { nativeSpelling } from '../providers/spelling.ts';
import {
  stripWorkerJson,
  stripWorkerModel,
  stripWorkerSse,
  WorkerModels,
} from '../providers/worker-models.ts';
import type { GatewayFetch } from '../util/fetch.ts';
import { isRecord } from '../util/record.ts';
import {
  anthropicHeaders,
  DEFAULT_ANTHROPIC_URL,
  isRawAnthropicPath,
  parseAnthropicBase,
  STRIPPED_RESPONSE_HEADERS,
} from './anthropic.ts';
import { viaFrontDoor } from './front-door.ts';
import type {
  ContentBlock,
  MessagesRequest,
  MessagesResponse,
  RequestMessage,
  ServedReply,
  StopReason,
  TerminalEmit,
} from './messages.ts';
import { ProviderDoors } from './provider-door.ts';
import {
  displayRowsRemoved,
  emitTerminal,
  explainUpstreamFailure,
  failResponse,
  failureMessage,
  ReplyKeepAlive,
  sendResult,
} from './reply.ts';
import {
  admitModRequest,
  assertLoopbackHost,
  assertProviderEnabled,
  assertStatelessRequest,
  authorizeRequest,
  BadRequest,
  carriesGatewayToken,
  externalModel,
  header,
  isClaudeSideRequest,
  type ProviderRequest,
  providerSignal,
  readRequest,
  reason,
  requestHasBody,
  requestIdentity,
  routeOf,
  unavailable,
  validateHarness,
} from './request.ts';
import { isSideQuestion } from './side-question.ts';
import { type StepRun, StepRuns } from './steps.ts';
import { verdictsFor } from './verdicts.ts';

/** What the gateway reports to `onEvent`; routing only, never credentials or bodies. */
export interface GatewayEvent {
  /** `anthropic`, a provider's name, or a provider's own request route. */
  route: string;
  model?: string;
  agentId?: string | null;
  path?: string;
  effort?: string;
  status?: number;
  stopReason?: StopReason | null;
  tools?: string[];
  tool?: string;
  outcome?: 'allow' | 'deny';
  permissionContext?: PermissionContext;
  usage?: MessagesResponse['usage'];
  usageMetadata?: MessagesResponse['multi_usage'];
  requestId?: string;
  /** Upstream API the request was billed through, present on completion events. */
  endpoint?: string;
  /** Claude session that owns the request, when the client identified one. */
  session?: string;
  /** Why a request failed inside the gateway; never a credential or a body. */
  diagnostic?: string;
}

export interface GatewayOptions {
  receipts?: ReceiptLedger;
  usageDashboard?: ProviderUsageDashboard;
  token: string;
  /** How long a non-streamed provider reply may stay silent before its headers go out. */
  jsonKeepAliveMs?: number;
  /** Where Claude's own traffic goes: Anthropic by default, or the caller's own base URL. */
  anthropicBaseUrl?: string;
  /** The environment whose proxy settings the provider door's tunnels honor. */
  doorEnv?: NodeJS.ProcessEnv;
  enabledProviders?: readonly string[];
  fetchImpl?: GatewayFetch;
  onEvent?: (event: GatewayEvent) => void;
  timeoutMs?: number;
  /** The providers connected in this session, by name: what runs and meters each. */
  providers?: Readonly<Record<string, GatewayProvider>>;
  /** Reasoning-signature prefixes providers write; they mean nothing to Anthropic and are stripped. */
  signaturePrefixes?: readonly string[];
  /** Block Anthropic passthrough (live checks that must never reach Claude). */
  blockAnthropic?: boolean;
  permissionModes?: PermissionModes;
  modBridge?: ModBridge;
  /** Display rows for native harness actions. */
  displayRows?: DisplayRows;
  /** A gateway its mod started (serve.ts) ends when the mod asks: `/multi/mod/stop`. */
  onStop?: () => void;
}

/** What the gateway uses of a connected provider. */
type GatewayProvider = Pick<
  ConnectedProvider,
  'harness' | 'displayTools' | 'claudeTools' | 'prepare' | 'usage' | 'door'
> & { harness?: NativeHarness };

export function createNativeGateway({
  token,
  anthropicBaseUrl = DEFAULT_ANTHROPIC_URL,
  jsonKeepAliveMs = 30000,
  enabledProviders,
  fetchImpl = fetch,
  onEvent: observer = () => {},
  timeoutMs,
  providers = {},
  signaturePrefixes = [],
  blockAnthropic,
  permissionModes,
  modBridge = new ModBridge(),
  displayRows = new DisplayRows(),
  receipts = new ReceiptLedger(),
  usageDashboard,
  onStop,
  doorEnv,
}: GatewayOptions): Server {
  const dashboard =
    usageDashboard ??
    new ProviderUsageDashboard({
      enabled: Object.keys(providers).filter(
        (provider) => !enabledProviders || enabledProviders.includes(provider),
      ),
      readers: Object.fromEntries(
        Object.entries(providers).map(([provider, { usage }]) => [provider, usage]),
      ),
    });
  const onEvent = (event: GatewayEvent) => {
    receipts.observe(event);
    observer(event);
  };
  if (!token) {
    throw new Error('Gateway token required');
  }
  const anthropicOrigin = parseAnthropicBase(anthropicBaseUrl);
  const anthropicUrl = (url: URL) => anthropicOrigin + url.pathname + url.search;
  const modKeys = new ModSessionKeys();
  const workerModels = new WorkerModels();
  const steps = new StepRuns();
  // The provider door: Multi as the HTTPS proxy of a CLI it starts (provider-door.ts).
  const doors = new ProviderDoors(doorEnv ?? process.env);
  for (const [name, provider] of Object.entries(providers)) {
    if (provider.door) {
      doors.register(name, provider.door);
    }
  }
  const fallbackSession = randomUUID();
  const harnessFor = (provider: string | undefined) =>
    provider !== undefined && isHarnessProvider(provider)
      ? providers[provider]?.harness
      : undefined;
  // Offer the mod rows only for the harnesses this gateway runs.
  for (const { harness, displayTools } of Object.values(providers)) {
    if (harness && displayTools) {
      displayRows.announce(displayTools);
    }
  }

  async function serveReply(exchange: ProviderRequest, reply: MessagesResponse) {
    for (const block of reply.content) {
      stripWorkerModel(block, workerModels.remember(exchange.identity.session));
    }
    const provider = providerOf(exchange.body.model);
    if (provider === undefined) {
      throw new Error('Cannot finalise an upstream reply');
    }
    const safeguard_results = verdictsFor(exchange.body, reply);
    const served = {
      ...reply,
      ...(safeguard_results === undefined ? {} : { safeguard_results }),
    } as ServedReply;
    if (exchange.body.stream) {
      emitTerminal(exchange.emit, served);
    }
    sendResult(exchange, served);
  }
  function harnessScope({ identity, agentId }: ProviderRequest) {
    return identity.scope ?? JSON.stringify([fallbackSession, agentId ?? 'main']);
  }
  /**
   * A harness request refused before its native run starts still reaches the
   * status line with its reason; a failure alone tells the user nothing.
   */
  function refuseHarness(exchange: ProviderRequest, provider: string, error: unknown) {
    if (exchange.url.pathname === '/v1/messages') {
      modBridge.refuse(harnessScope(exchange), exchange.body.model ?? provider, reason(error));
    }
    return error;
  }
  async function handleHarness(exchange: ProviderRequest, provider: string) {
    const { res, body, url, agentId, identity } = exchange;
    const bridge = harnessFor(provider);
    if (!bridge) {
      throw refuseHarness(exchange, provider, new BadRequest(unavailable(provider)));
    }
    const scope = harnessScope(exchange);
    let inputTokens: number;
    try {
      inputTokens = validateHarness(exchange, provider, bridge);
    } catch (error) {
      throw refuseHarness(exchange, provider, error);
    }
    if (url.pathname === '/v1/messages/count_tokens') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-multi-token-count': 'estimate',
      });
      return res.end(JSON.stringify({ input_tokens: inputTokens }));
    }
    const aside = answerAside(exchange, provider, bridge);
    if (aside) {
      return aside;
    }
    const deliverHandback = handbackOffered(exchange.parsed as MessagesRequest);
    // A retry that differs only by a fresh system reminder is the same request.
    const request = `${nativeSpelling(body.model)}\0${harnessHistoryHash(body.messages, { stripReminders: true })}`;
    const held = steps.current(scope);
    const step = held?.provider === provider ? heldStep(exchange, held, request) : undefined;
    if (held && step !== undefined) {
      return serveStep(exchange, held, step, deliverHandback);
    }
    const run = steps.start(scope, provider, request);
    const offer = offerTools(exchange, provider, run);
    // Each finished native action becomes a display row in the run's reply, so it
    // anchors in this session's (or this worker's) own transcript.
    const lifecycle = modBridge.begin(scope, body.model ?? provider);
    // A harness that reports an action's whole input at its start opens the row then,
    // and Claude Code shows it running until the action ends.
    const rows = new RunRows(displayRows, scope, {
      opened: (id) => run.rowOpened(id),
      settled: (id) => run.rowSettled(id),
    });
    run.onOverrun = (ids) => rows.background(ids);
    run.done.then(() => rows.end());
    const observe = (observation: NativeObservation) => {
      if (observation.type === 'toolset') {
        displayRows.announce(observation.tools);
        return undefined;
      }
      modBridge.observe(scope, lifecycle, observation);
      return observation.type === 'completed'
        ? rows.completed(observation.id, observation.row)
        : rows.started(observation.id, observation.row);
    };
    // A failed compaction turn must not leave its scope tool-free.
    const finishCompaction = () =>
      permissionModes?.finishModCompaction(
        identity.session,
        agentId,
        exchange.permissionContext?.compaction,
      );
    run.track(
      bridge
        .handle(
          body,
          scope,
          run.signal,
          run.emit,
          exchange.permissionContext,
          observe,
          offer,
          run.mailbox,
          doors.access(provider),
        )
        .then(
          (result) => {
            finishCompaction();
            onEvent(
              completionEvent(
                exchange,
                result,
                provider,
                providerManifest(provider)?.endpoint ?? provider,
              ),
            );
            modBridge.complete(scope, 'completed', lifecycle);
            return result;
          },
          (error: unknown) => {
            modBridge.complete(
              scope,
              run.signal.aborted ? 'cancelled' : 'failed',
              lifecycle,
              reason(error),
            );
            finishCompaction();
            throw error;
          },
        ),
    );
    await serveStep(exchange, run, 0, deliverHandback);
  }
  /**
   * The Claude Code tools a native run's harness may call (`HARNESS_TOOLS`), when Claude
   * Code sent its Agent tool with the request. A call becomes a real tool use in the run's
   * reply, which Claude Code runs; the gateway runs nothing itself. A worker or a
   * compaction turn is sent no Agent tool, so it is offered none.
   */
  function offerTools(exchange: ProviderRequest, provider: string, run: StepRun) {
    const { tools } = exchange.body;
    const agent =
      Array.isArray(tools) && tools.some((tool) => isRecord(tool) && tool.name === 'Agent');
    if (!(providers[provider]?.claudeTools && agent) || exchange.permissionContext?.compaction) {
      return undefined;
    }
    const remember = workerModels.remember(exchange.identity.session);
    const offered = offeredToolNames(exchange.body);
    return {
      call: (name: string, input: Record<string, unknown>) => {
        if (!HARNESS_TOOLS.includes(name)) {
          return Promise.reject(new Error(`Claude Code offers no tool named ${name} here.`));
        }
        const block = { type: 'tool_use' as const, id: newToolCallId(), name, input: { ...input } };
        // An Agent call naming a provider's model routes as one from any other model does.
        stripWorkerModel(block, remember);
        return run.call(block);
      },
      agentTypes: agentTypes(exchange.body),
      offers: (name: string) => HARNESS_TOOLS.includes(name) && offered.has(name),
    };
  }

  /**
   * One step of a native run on one request: streamed as the run writes it, and
   * finished with the step's reply. A worker's last step hands its text back.
   */
  async function serveStep(
    exchange: ProviderRequest,
    run: StepRun,
    index: number,
    deliverHandback: boolean,
  ) {
    const { body, emit, signal } = exchange;
    exchange.startStream();
    await run.attach(index, {
      ...(body.stream ? { emit } : {}),
      signal,
      model: body.model ?? run.provider,
      deliver: async (reply, final) => {
        const result = final ? await closingReply(reply, body, deliverHandback) : reply;
        if (result !== reply && body.stream) {
          emitHandback(emit, result);
          emitPlanApproval(emit, result);
        }
        await serveReply(exchange, result);
      },
    });
  }
  /** A request that continues a live run: the run's next step, with what it carried. */
  async function continueRun(
    exchange: ProviderRequest,
    live: { run: StepRun; step: number },
    provider: string,
    deliverHandback: boolean,
  ) {
    // What Claude Code answered the tools the run called goes back to the waiting run.
    live.run.answer(exchange.toolAnswers);
    // Notices of background agents the run started, delivered at this tool round.
    for (const notice of requestNotices(exchange.body)) {
      if (!live.run.mailbox.notify(notice)) {
        live.run.post(otherNotice(notice));
      }
    }
    // What the main agent sent the run while it worked goes to the running CLI.
    const late = (exchange.runMessages ?? []).filter((text) => !live.run.post(text));
    if (late.length && live.run.mailbox.supported) {
      // The run's outcome was fixed before they arrived: once it ends, they reach the
      // CLI as a turn of their own, as Claude Code resumes a finished agent.
      await live.run.done;
      // A run that failed reports its failure on this request instead.
      if (live.run.succeeded) {
        return handleHarness(withMessages(exchange, late), provider);
      }
    }
    return serveStep(exchange, live.run, live.step, deliverHandback);
  }
  /**
   * The engine ran a step's display rows and asks for the run's next step: the
   * run streams on from there. No provider is called for it, so the rows' results
   * never reach a model. After a gateway restart the run is gone; its record then
   * answers with the rest of its text.
   */
  async function answerFollowUp(
    exchange: ProviderRequest,
    ids: readonly string[],
    external: string | null,
    deliverHandback: boolean,
  ) {
    const { body, emit } = exchange;
    const provider = routeOf(external);
    const live = steps.continuation(harnessScope(exchange), provider, ids);
    if (live) {
      return continueRun(exchange, live, provider, deliverHandback);
    }
    const recorded = await harnessFor(provider)
      ?.recordedResponse?.(harnessScope(exchange), followUpContext(exchange))
      .catch(() => undefined);
    const rest = recordedRest(recorded, ids);
    if (!rest) {
      throw new FollowUpUnavailable(unavailableFollowUp);
    }
    const { text } = rest;
    const plain: MessagesResponse = {
      id: `msg_${randomUUID()}`,
      type: 'message',
      role: 'assistant',
      model: body.model ?? '',
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: rest.usage,
    };
    const result = deliverHandback ? withHandback(plain, text) : plain;
    if (body.stream) {
      exchange.startStream();
      emit('message_start', { message: { ...result, content: [], stop_reason: null } });
      emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
      emit('content_block_stop', { index: 0 });
      if (deliverHandback) {
        emitHandback(emit, result);
      }
    }
    await serveReply(exchange, result);
  }
  /** Claude Code's requests beside the conversation, which never become its next turn. */
  function answerAside(exchange: ProviderRequest, provider: string, bridge: NativeHarness) {
    if (isClaudeSideRequest(exchange.req, exchange.body)) {
      return answerSideRequest(exchange);
    }
    if (isSideQuestion(exchange.body)) {
      return answerSideQuestion(exchange, provider, bridge);
    }
    return undefined;
  }
  /**
   * Claude Code's `/btw` on a native model: the harness answers it outside the native
   * conversation, with no tools, as Claude answers it in a fork; a harness that cannot says
   * so in the answer. It never becomes the conversation's next turn.
   */
  async function answerSideQuestion(
    exchange: ProviderRequest,
    provider: string,
    bridge: NativeHarness,
  ) {
    const label = providerManifest(provider)?.label ?? provider;
    let text: string;
    try {
      text = bridge.sideQuestion
        ? await bridge.sideQuestion(exchange.body, exchange.signal, exchange.permissionContext?.cwd)
        : `Side questions are not present in ${label}.`;
    } catch (error) {
      text = `${label} could not answer the side question: ${reason(error)}`;
    }
    const result: MessagesResponse = {
      id: `msg_${randomUUID()}`,
      type: 'message',
      role: 'assistant',
      model: exchange.body.model ?? '',
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    };
    if (exchange.body.stream) {
      exchange.startStream();
      exchange.emit('message_start', { message: { ...result, content: [], stop_reason: null } });
      exchange.emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      exchange.emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
      exchange.emit('content_block_stop', { index: 0 });
    }
    await serveReply(exchange, result);
  }
  /**
   * Claude Code's next-prompt suggestion or summary on a native model gets an empty
   * answer, as when Claude has nothing to suggest: run in the native conversation it
   * would become that conversation's next turn (and spend the CLI's quota), and the
   * real next turn would then find its own last answer missing from the history.
   */
  async function answerSideRequest(exchange: ProviderRequest) {
    const result: MessagesResponse = {
      id: `msg_${randomUUID()}`,
      type: 'message',
      role: 'assistant',
      model: exchange.body.model ?? '',
      content: [],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    };
    if (exchange.body.stream) {
      exchange.startStream();
      exchange.emit('message_start', { message: { ...result, stop_reason: null } });
    }
    await serveReply(exchange, result);
  }
  async function answerHandbackOnly(exchange: ProviderRequest, external: string | null) {
    const harness = harnessFor(providerOf(external));
    const recorded = await harness?.recordedResponse?.(
      harnessScope(exchange),
      followUpContext(exchange),
    );
    const report = recordedReport(recorded);
    if (report === undefined) {
      throw new BadRequest('No recorded harness report is available for SubagentHandback');
    }
    const plain: MessagesResponse = {
      id: `msg_${randomUUID()}`,
      type: 'message',
      role: 'assistant',
      model: exchange.body.model ?? '',
      content: [{ type: 'text', text: report }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: recorded?.usage ?? { input_tokens: 0, output_tokens: 0 },
    };
    const result = withHandback(plain, report);
    if (exchange.body.stream) {
      exchange.startStream();
      exchange.emit('message_start', { message: { ...result, content: [], stop_reason: null } });
      exchange.emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      exchange.emit('content_block_delta', {
        index: 0,
        delta: { type: 'text_delta', text: report },
      });
      exchange.emit('content_block_stop', { index: 0 });
      emitHandback(exchange.emit, result);
    }
    await serveReply(exchange, result);
  }
  async function answerHandbackRequest(
    exchange: ProviderRequest,
    kind: ReturnType<typeof handbackRequestKind>,
    deliverHandback: boolean,
    external: string | null,
  ): Promise<boolean> {
    if (!kind || !harnessProvider(external)) {
      return false;
    }
    if (!deliverHandback) {
      throw new BadRequest('SubagentHandback is required for this harness continuation');
    }
    await answerHandbackOnly(exchange, external);
    return true;
  }
  async function dispatchGatewayMessage(
    exchange: ProviderRequest,
    followUp: string[] | undefined,
    external: string | null,
    deliverHandback: boolean,
    handbackKind: ReturnType<typeof handbackRequestKind>,
  ): Promise<void> {
    if (await answerHandbackRequest(exchange, handbackKind, deliverHandback, external)) {
      return;
    }
    if (followUp) {
      await answerFollowUp(exchange, followUp, external, deliverHandback);
      return;
    }
    await dispatch(exchange, external);
  }
  /** The admitted context that locates a harness record; its default cwd without one. */
  function followUpContext({ identity, agentId, body }: ProviderRequest) {
    try {
      return permissionModes?.resolveHarness(identity.session, agentId, body.model);
    } catch {
      return undefined;
    }
  }
  /**
   * A hosted-API provider: the provider's adapter prepares the request,
   * this owns keepalive, events, failure mapping and the reply.
   */
  async function handleHosted(exchange: ProviderRequest, route: string) {
    const { res, body, url, signal, agentId, emit } = exchange;
    const prepared = prepareHosted(exchange, route);
    if (url.pathname === '/v1/messages/count_tokens') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-multi-token-count': 'estimate',
      });
      return res.end(JSON.stringify({ input_tokens: prepared.inputTokens() }));
    }
    onEvent(prepared.requestEvent(agentId));
    exchange.keepAlive();
    const upstreamAbort = new AbortController();
    const upstream = await prepared.send(
      AbortSignal.any([signal, upstreamAbort.signal]),
      fetchImpl,
    );
    if (!upstream.ok) {
      // Do not print upstream bodies or credentials in gateway diagnostics.
      onEvent(prepared.failureEvent(upstream.status, agentId));
      throw new UpstreamFailure(
        upstream.status,
        upstream.headers.get('retry-after'),
        prepared.label,
        prepared.authHelp,
        await explainUpstreamFailure(prepared, upstream),
      );
    }
    if (!upstream.body) {
      throw new Error(`${prepared.label} returned no response stream.`);
    }
    exchange.startStream();
    const result = await prepared.translate(
      upstream.body,
      body.stream ? emit : undefined,
      workerModels.remember(exchange.identity.session),
    );
    if (result.stop_reason === 'stop_sequence') {
      upstreamAbort.abort();
    }
    onEvent({
      ...completionEvent(exchange, result, prepared.route, prepared.endpoint),
      ...prepared.completion,
    });
    await serveReply(exchange, result);
  }
  function prepareHosted(exchange: ProviderRequest, route: string): PreparedRequest {
    const { req, url, body, identity, agentId } = exchange;
    const prepare = providers[route]?.prepare;
    if (!prepare) {
      throw new BadRequest(unavailable(route));
    }
    try {
      return prepare(
        {
          method: req.method,
          pathname: url.pathname,
          body,
          session: identity.session,
          fallbackSession,
          clientSession: header(req.headers['x-claude-code-session-id']),
          agentId,
        },
        String(body.model),
      );
    } catch (error) {
      throw new BadRequest(reason(error));
    }
  }
  async function handleAnthropic(exchange: ProviderRequest) {
    const { req, res, body, url, raw, signal } = exchange;
    const headers = anthropicHeaders(req);
    const cleaned = forAnthropic(body, signaturePrefixes);
    let forwarded: Buffer | undefined;
    if (req.method === 'POST') {
      forwarded = cleaned === body ? raw : Buffer.from(JSON.stringify(cleaned));
    }
    try {
      const upstream = await fetchImpl(anthropicUrl(url), {
        method: req.method ?? 'GET',
        headers,
        body: forwarded,
        signal,
        redirect: 'error',
      });
      onEvent({ route: 'anthropic', status: upstream.status, model: body.model });
      await relayAnthropic(upstream, res, exchange);
    } catch (error) {
      // Anthropic failures are not rebranded: Claude Code sees a dropped connection. The
      // reason still reaches the event stream, so a gateway bug is not silent.
      onEvent({ route: 'anthropic', model: body.model, diagnostic: reason(error) });
      res.destroy();
    }
  }
  async function relayAnthropic(
    upstream: Response,
    res: http.ServerResponse,
    exchange?: ProviderRequest,
  ) {
    const responseHeaders = Object.fromEntries(upstream.headers);
    for (const name of STRIPPED_RESPONSE_HEADERS) {
      delete responseHeaders[name];
    }
    const normalize = upstream.status === 200 && exchange?.url.pathname === '/v1/messages';
    const contentType = upstream.headers.get('content-type') ?? '';
    const remember = workerModels.remember(exchange?.identity.session ?? '');
    if (normalize && contentType.includes('application/json')) {
      const raw = Buffer.from(await upstream.arrayBuffer());
      const body = stripWorkerJson(raw, remember);
      responseHeaders['content-length'] = String(body.length);
      res.writeHead(upstream.status, responseHeaders);
      res.end(body);
      return;
    }
    res.writeHead(upstream.status, responseHeaders);
    if (!upstream.body) {
      res.end();
      return;
    }
    const source = Readable.fromWeb(upstream.body);
    if (normalize && contentType.includes('text/event-stream')) {
      await pipeline(Readable.from(stripWorkerSse(source, remember)), res);
    } else {
      await pipeline(source, res);
    }
  }
  /** Any /v1 request the gateway does not route itself goes to Anthropic as raw bytes. */
  async function handleRawAnthropic(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    abort: AbortController,
  ) {
    if (req.headers.origin) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (blockAnthropic) {
      throw new BadRequest('Anthropic is not signed in. Select an external model.');
    }
    const method = req.method ?? 'GET';
    const hasBody = requestHasBody(req);
    const headers = anthropicHeaders(req);
    if (hasBody && req.headers['content-length'] !== undefined) {
      headers['content-length'] = String(req.headers['content-length']);
    }
    try {
      const upstream = await fetchImpl(anthropicUrl(url), {
        method,
        headers,
        body: hasBody ? (Readable.toWeb(req) as ReadableStream<Uint8Array>) : undefined,
        duplex: hasBody ? 'half' : undefined,
        signal: providerSignal(abort.signal, null, timeoutMs),
        redirect: 'error',
      });
      onEvent({ route: 'anthropic', status: upstream.status, model: undefined });
      await relayAnthropic(upstream, res);
    } catch (error) {
      onEvent({ route: 'anthropic', path: url.pathname, diagnostic: reason(error) });
      res.destroy();
    }
  }
  async function dispatch(exchange: ProviderRequest, external: string | null) {
    if (!external && blockAnthropic) {
      throw new BadRequest('Anthropic is not signed in. Select an external model.');
    }
    return forwardProvider(exchange, external);
  }
  function completionEvent(
    exchange: ProviderRequest,
    result: MessagesResponse,
    route: GatewayEvent['route'],
    endpoint: string,
  ): GatewayEvent {
    return {
      route,
      endpoint,
      session: exchange.identity.session || fallbackSession,
      agentId: exchange.agentId,
      model: result.multi_usage?.model ?? exchange.body.model,
      effort: result.multi_usage?.effort ?? exchange.body.output_config?.effort,
      stopReason: result.stop_reason,
      tools: result.content.filter((block) => block.type === 'tool_use').map((block) => block.name),
      usage: result.usage,
      usageMetadata: result.multi_usage ?? { source: 'unavailable' },
      requestId: JSON.stringify([
        route,
        exchange.identity.session || fallbackSession,
        exchange.agentId,
        result.id,
      ]),
    };
  }
  function beginUsage(exchange: ProviderRequest, external: string | null) {
    if (external && exchange.url.pathname === '/v1/messages') {
      receipts.start({
        session: exchange.identity.session || fallbackSession,
        agentId: exchange.agentId,
      });
    }
  }
  async function forwardProvider(exchange: ProviderRequest, external: string | null) {
    const { body, agentId, url } = exchange;
    const route = routeOf(external);
    beginUsage(exchange, external);
    let permissionContext: PermissionContext | undefined;
    if (permissionModes && isHarnessProvider(route) && url.pathname === '/v1/messages') {
      try {
        permissionContext = permissionModes.resolveHarness(
          exchange.identity.session,
          agentId,
          body.model,
        );
        exchange.permissionContext = permissionContext;
      } catch (error) {
        throw refuseHarness(exchange, route, new BadRequest(reason(error)));
      }
    }
    onEvent({
      route,
      model: body.model,
      agentId: agentId ?? null,
      path: url.pathname,
      permissionContext,
    });
    leaveParkedRun(exchange, route);
    if (!external) {
      return handleAnthropic(exchange);
    }
    if (isHarnessProvider(route)) {
      return handleHarness(exchange, route);
    }
    return handleHosted(exchange, route);
  }
  /**
   * A main-loop request of the scope on another model (`/model` switched away) replaces a
   * run parked there, which would otherwise wait for the whole session. Claude Code's
   * side requests send no Agent tool and leave it alone.
   */
  function leaveParkedRun(exchange: ProviderRequest, route: string) {
    const held = steps.current(harnessScope(exchange));
    const tools = exchange.body.tools;
    const main =
      Array.isArray(tools) && tools.some((tool) => isRecord(tool) && tool.name === 'Agent');
    if (held?.parked && held.provider !== route && main) {
      held.abort('Another model replaced the waiting native run');
    }
  }
  function handleMod(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    parsed: Record<string, unknown>,
  ) {
    if (!admitModRequest(req, res, parsed, modKeys)) {
      return undefined;
    }
    return handleModRoute(req, res, url, parsed, {
      bridge: modBridge,
      workerModels,
      forgetSession: (session) => {
        workerModels.forgetSession(session);
        steps.forgetSession(session);
      },
      cancelRun: (scope) => steps.cancel(scope),
      permissionModes,
      receipts,
      dashboard,
      rows: displayRows,
      keys: modKeys,
      stop: onStop,
    });
  }
  async function serveFailure(
    exchange: ProviderRequest | undefined,
    error: unknown,
    jsonStarted: boolean,
    res: http.ServerResponse,
    emit: TerminalEmit,
    model: string,
  ) {
    try {
      if (res.destroyed) {
        return;
      }
      if (jsonStarted && exchange) {
        await serveReply(exchange, failureMessage(error, model));
      } else {
        failResponse(res, emit, error);
      }
    } catch {
      // A broken failure delivery cannot be reported through the same transport.
      // Drop it without a second reply or an unhandled request-listener rejection.
      res.destroy();
    }
  }
  const server = http.createServer(async (req, res) => {
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abort.abort();
      }
    });
    let sourceModel = '';
    let exchange: ProviderRequest | undefined;
    const replies = new ReplyKeepAlive(res, (type) => emit(type, {}), jsonKeepAliveMs);
    const emit: TerminalEmit = (type, value) => {
      return res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
    };
    try {
      assertLoopbackHost(req);
      const url = new URL(req.url ?? '', 'http://localhost');
      // Through the front door, only Claude Code's own requests carry the token; anything
      // else that inherited the proxy settings goes to Anthropic untouched.
      if (
        isRawAnthropicPath(url.pathname) ||
        (viaFrontDoor(req) && !carriesGatewayToken(req, token))
      ) {
        return await handleRawAnthropic(req, res, url, abort);
      }
      if (!authorizeRequest(req, res, token)) {
        return;
      }
      const request = await readRequest(req);
      const { parsed } = request;
      if (url.pathname.startsWith('/multi/mod/')) {
        return await handleMod(req, res, url, parsed);
      }
      const { body, raw, followUp, answers, messages, deliverHandback, handbackKind } =
        displayRowsRemoved(url, request);
      const external = externalModel(body.model);
      assertProviderEnabled(external, enabledProviders);
      assertStatelessRequest(parsed, external);
      const signal = providerSignal(abort.signal, external, timeoutMs);
      const agentId = header(req.headers['x-claude-code-agent-id']);
      const metadata = requestIdentity(
        parsed,
        agentId,
        header(req.headers['x-claude-code-session-id']),
        external !== null,
      );
      sourceModel = String(body.model ?? '');
      exchange = {
        req,
        res,
        body,
        parsed,
        identity: metadata,
        raw,
        url,
        signal,
        abort,
        agentId,
        toolAnswers: answers,
        runMessages: messages,
        emit,
        startStream: () => replies.startStream(body.stream),
        keepAlive: () => replies.keepAlive(body.stream),
      };
      await dispatchGatewayMessage(exchange, followUp, external, deliverHandback, handbackKind);
    } catch (error) {
      abort.abort();
      await serveFailure(exchange, error, replies.jsonStarted, res, emit, sourceModel);
    } finally {
      replies.stop();
    }
  });
  doors.listen(server);
  server.on('close', () => doors.close());
  server.on('listening', () => {
    const address = server.address();
    if (address && typeof address === 'object') {
      doors.bind(address.port);
    }
  });
  return server;
}

/** The step of the scope's run that `request` takes up, when it takes one up. */
function heldStep(exchange: ProviderRequest, held: StepRun, request: string): number | undefined {
  const resumed = held.resumedAt(request);
  if (resumed !== undefined) {
    // Claude Code retried a request that resumed the run: the same step again.
    return resumed;
  }
  if (held.parked && resumable(exchange, held)) {
    // Claude Code woke the main agent with its background agents' notices.
    return held.resume(request);
  }
  // Claude Code retried the request that started the run: its first step again.
  return held.request === request ? 0 : undefined;
}

/**
 * Whether a request resumes a parked run: Claude Code's wake with its background agents'
 * notices, which go to the run. A person's prompt, or a wake none of whose notices the
 * run waits on, replaces the run instead, as any new turn does.
 */
function resumable(exchange: ProviderRequest, run: StepRun): boolean {
  if (promptBesideNotices(exchange.body)) {
    run.abort('A new prompt replaced the waiting native run');
    return false;
  }
  if (run.settled) {
    // A run that ended while it waited: a failure is its reply; a finished run's notices
    // start the next turn, as they would for a Claude main agent.
    return !run.succeeded;
  }
  // Another background task's notice goes to the CLI as a message; the run waits on.
  for (const notice of requestNotices(exchange.body)) {
    if (!run.mailbox.notify(notice)) {
      run.post(otherNotice(notice));
    }
  }
  return true;
}

/** A notice for a background task the run did not start, as its CLI reads it. */
function otherNotice(notice: TaskNotice): string {
  return [
    `Claude Code reports that its background task ${notice.taskId} ${notice.status}: ${notice.summary}`,
    notice.result,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * A run's last reply: a worker's hands its text back; a run that ended in Plan with a
 * plan asks for approval in Claude's own menu.
 */
async function closingReply(
  reply: MessagesResponse,
  body: MessagesRequest,
  deliverHandback: boolean,
): Promise<MessagesResponse> {
  if (deliverHandback) {
    return withHandback(reply, recordedReport(reply) ?? '');
  }
  return planApprovalOffered(body) ? await withPlanApproval(reply, body) : reply;
}

/**
 * The request as a new turn that carries `texts`: messages a native run could no longer
 * take mid-run, as the user turn Claude Code would resume a finished agent with.
 */
function withMessages(exchange: ProviderRequest, texts: readonly string[]): ProviderRequest {
  const messages = exchange.body.messages ?? [];
  const delivered: ContentBlock[] = texts.map((text) => ({ type: 'text', text }));
  const last = messages.at(-1);
  const next: RequestMessage[] =
    last?.role === 'user'
      ? [
          ...messages.slice(0, -1),
          {
            ...last,
            content: [
              ...(typeof last.content === 'string'
                ? [{ type: 'text', text: last.content }]
                : last.content),
              ...delivered,
            ],
          },
        ]
      : [...messages, { role: 'user', content: delivered }];
  return { ...exchange, body: { ...exchange.body, messages: next } };
}
