import { type ChildProcess, spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import {
  executableInvocation,
  isRecord,
  resolveExecutable,
  terminateProcessTree,
} from '../../multi-core/src/kit/util.ts';
import {
  GrokCliError,
  type GrokMode,
  type GrokResult,
  type GrokRunResult,
  type GrokStreamEvent,
  type GrokToolCall,
  type GrokUsage,
  grokEnvironment,
} from './cli.ts';
import { ClaudeSubagents, type ClaudeSubagentTurn, GrokHookServer } from './subagents.ts';

// ---------------------------------------------------------------------------
// One `grok agent --no-leader stdio` per conversation, driven over ACP: grok's own
// interface for apps that drive it (newline-delimited JSON-RPC 2.0, grok 2.0.15).
//
// - `session/new` (or `session/resume` after a restart, which replays nothing) opens the
//   conversation once; each turn is one `session/prompt`, and Esc is `session/cancel`.
// - Model, effort and mode change between turns without a restart.
// - grok runs in its always-approve mode (`yoloMode`), so it asks nothing. Claude's tool
//   rules reach it through grok's own client-side `pre_tool_use` hook, read per call.
// - `--no-leader`: a person's `use_leader` setting would otherwise attach a shared process.
// ---------------------------------------------------------------------------

/** Per-line and retained-stderr bound. */
const maxLineBytes = 8 * 1024 * 1024;
/** How long a closed grok gets to exit before it is killed. */
const closeGraceMs = 3000;
/** A grok nobody has typed into for this long is closed; the next turn resumes it. */
const grokIdleMs = 10 * 60 * 1000;
const POLICY_HOOK = 'multi-policy';

/**
 * grok's native tools (2.0.15's announced set), each one hooked so Claude's rules reach it.
 * MCP tools are named per server and are not hooked.
 */
export const GROK_TOOLS = [
  'run_terminal_command',
  'read_file',
  'search_replace',
  'list_dir',
  'grep',
  'glob',
  'Delete',
  'todo_write',
  'spawn_subagent',
  'search_tool',
  'use_tool',
  'send_feedback',
  'write',
  'exit_plan_mode',
  'ask_user_question',
  'web_search',
  'web_fetch',
  'image_gen',
  'image_edit',
  'image_to_video',
  'reference_to_video',
] as const;

/** What grok is started with. A change starts a new grok on the same session. */
export interface GrokAgentSpec {
  cwd: string;
  /** The model grok starts on; without one, the account's default. */
  model?: string;
  /** A custom Claude agent's instructions, which replace grok's own system prompt. */
  systemPrompt?: string;
  /** Resume this grok session; without it a new one is opened. */
  session?: string;
  /** The set of Claude agent types written as grok agents, which grok reads as it opens. */
  agents?: string;
}

/** Claude's rules for the running turn: a reason when a native call is refused. */
export type GrokToolCheck = (tool: string, input: unknown) => string | undefined;

type Pending = { resolve: (value: unknown) => void; reject: (error: unknown) => void };

type ActiveTurn = {
  onEvent?: (event: GrokStreamEvent) => void;
  check: GrokToolCheck;
  usage?: Record<string, unknown>;
  /** The plan grok proposed in Plan mode, for Claude's own approval menu. */
  plan?: string;
  /** Claude subagents grok starts this turn through its own `spawn_subagent`. */
  subagents?: ClaudeSubagents;
};

export class GrokAgent {
  readonly spec: GrokAgentSpec;
  readonly identity: string;
  sessionId: string | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly child: ChildProcess;
  private readonly decoder = new StringDecoder('utf8');
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private buffer = '';
  private stderr = '';
  private turn: ActiveTurn | undefined;
  private ended = false;
  private failure: GrokCliError | undefined;
  private closing = false;
  private opened: Promise<void> | undefined;
  private model: string | undefined;
  private effort: string | undefined;
  private mode: GrokMode = 'default';
  readonly exited: Promise<void>;

  constructor(
    spec: GrokAgentSpec,
    options: {
      identity: string;
      env: NodeJS.ProcessEnv;
      platform?: NodeJS.Platform;
      executable?: string;
    },
  ) {
    this.spec = spec;
    this.identity = options.identity;
    this.sessionId = spec.session;
    this.model = spec.model;
    this.platform = options.platform ?? process.platform;
    const env = grokEnvironment(options.env);
    const invocation = executableInvocation(
      resolveExecutable('grok', {
        platform: this.platform,
        env,
        configuredPath: options.executable,
      }),
      ['agent', ...(spec.model ? ['--model', spec.model] : []), '--no-leader', 'stdio'],
      this.platform,
      env,
    );
    this.child = spawn(invocation.command, invocation.args, {
      cwd: spec.cwd,
      env,
      detached: this.platform !== 'win32',
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...invocation.options,
    });
    this.exited = new Promise((resolve) => {
      this.child.once('error', (error) => {
        this.fail(
          new GrokCliError(`grok failed to start: ${error.message}`, 'spawn', {
            systemCode: systemCode(error),
          }),
        );
        if (this.child.pid === undefined) {
          this.ended = true;
          resolve();
        }
      });
      this.child.once('close', (exitCode, signal) => {
        this.ended = true;
        this.fail(
          new GrokCliError('Grok exited without a terminal result', 'no_terminal_result', {
            exitCode,
            signal,
            stderr: this.stderr,
          }),
        );
        resolve();
      });
    });
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      stream?.on('error', (error: Error) => {
        if (!this.closing) {
          this.fail(new GrokCliError(`grok pipe failed: ${error.message}`, 'no_terminal_result'));
        }
      });
    }
    this.child.stdout?.on('data', (chunk: Buffer) => this.consume(chunk));
    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.stderr = `${this.stderr}${chunk.toString('utf8')}`.slice(-maxLineBytes);
    });
  }

  get alive() {
    return !this.ended && !this.failure;
  }

  get busy() {
    return this.turn !== undefined;
  }

  /** The running turn's Claude subagents, for grok's hooks. */
  get subagents(): ClaudeSubagents | undefined {
    return this.turn?.subagents;
  }

  /** Opens grok's session once: a new one, or the spec's earlier one resumed. */
  open(): Promise<void> {
    this.opened ??= this.openSession();
    return this.opened;
  }

  /** ACP's handshake; its answer lists the account's models (`models.ts`). */
  initialize(): Promise<unknown> {
    return this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
  }

  private async openSession() {
    await this.initialize();
    const meta = {
      yoloMode: true,
      ...(this.spec.systemPrompt ? { systemPromptOverride: this.spec.systemPrompt } : {}),
      'x.ai/hooks': {
        pre_tool_use: GROK_TOOLS.map((tool) => ({ matcher: tool, hookCallbackIds: [POLICY_HOOK] })),
      },
    };
    const params = { cwd: this.spec.cwd, mcpServers: [], _meta: meta };
    if (this.spec.session) {
      await this.request('session/resume', { ...params, sessionId: this.spec.session });
      this.sessionId = this.spec.session;
      return;
    }
    const opened = await this.request('session/new', params);
    const id = isRecord(opened) ? opened.sessionId : undefined;
    if (typeof id !== 'string' || !id) {
      throw new GrokCliError('grok opened no session', 'parse');
    }
    this.sessionId = id;
  }

  /** Model, effort and mode for the next turn; only what changed is sent. */
  async configure(options: { model: string; effort?: string; mode: GrokMode }) {
    const sessionId = this.sessionId;
    if (options.model !== this.model) {
      await this.request('session/set_config_option', {
        sessionId,
        configId: 'model',
        value: options.model,
      });
      this.model = options.model;
      this.effort = undefined;
    }
    if (options.effort !== undefined && options.effort !== this.effort) {
      await this.request('session/set_config_option', {
        sessionId,
        configId: 'reasoning_effort',
        value: options.effort,
      });
      this.effort = options.effort;
    }
    if (options.mode !== this.mode) {
      await this.request('session/set_mode', { sessionId, modeId: options.mode });
      this.mode = options.mode;
    }
  }

  /** One turn: `text` reaches grok as typed, so `/compact` works as it does in grok. */
  async run(options: {
    text: string;
    check: GrokToolCheck;
    signal: AbortSignal;
    onEvent?: (event: GrokStreamEvent) => void;
    /** Claude Code's Agent, when this turn may start Claude subagents. */
    claude?: ClaudeSubagentTurn;
  }): Promise<GrokRunResult> {
    if (this.busy) {
      throw new GrokCliError('Grok is already running a turn', 'parse');
    }
    options.signal.throwIfAborted();
    const turn: ActiveTurn = {
      onEvent: options.onEvent,
      check: options.check,
      ...(options.claude ? { subagents: new ClaudeSubagents(options.claude) } : {}),
    };
    this.turn = turn;
    this.stderr = '';
    const cancel = () => this.notify('session/cancel', { sessionId: this.sessionId });
    options.signal.addEventListener('abort', cancel, { once: true });
    try {
      const answer = await this.request('session/prompt', {
        sessionId: this.sessionId,
        prompt: [{ type: 'text', text: options.text }],
      });
      const result = grokResult(answer, this.sessionId ?? '', turn.usage);
      return {
        result: turn.plan === undefined ? result : { ...result, plan: turn.plan },
        stderr: this.stderr,
      };
    } finally {
      options.signal.removeEventListener('abort', cancel);
      turn.subagents?.close();
      this.turn = undefined;
    }
  }

  /** Ends grok's input so it exits; a stuck grok is killed after a grace period. */
  async close() {
    this.closing = true;
    if (!this.ended) {
      this.child.stdin?.end();
      const timer = setTimeout(() => this.kill(), closeGraceMs);
      await this.exited;
      clearTimeout(timer);
    }
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  private notify(method: string, params: unknown) {
    this.write({ jsonrpc: '2.0', method, params });
  }

  private write(message: unknown) {
    if (!this.ended) {
      this.child.stdin?.write(`${JSON.stringify(message)}\n`);
    }
  }

  private fail(error: GrokCliError) {
    if (this.failure) {
      return;
    }
    this.failure = error;
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
    if (!this.ended) {
      this.kill();
    }
  }

  private kill() {
    const { pid } = this.child;
    if (!pid || this.ended) {
      return;
    }
    terminateProcessTree(pid, { platform: this.platform, signal: 'SIGKILL' });
    if (this.platform === 'win32') {
      this.child.kill('SIGKILL');
    }
  }

  private consume(chunk: Buffer) {
    this.buffer += this.decoder.write(chunk);
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0 && !this.failure) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) {
        this.line(line);
      }
      newline = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > maxLineBytes) {
      this.fail(new GrokCliError('Grok output line exceeded its safety limit', 'output_limit'));
    }
  }

  private line(line: string) {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // grok writes only JSON-RPC to stdout; anything else is not ours to read.
      return;
    }
    if (!isRecord(message)) {
      return;
    }
    if (typeof message.method === 'string') {
      if (message.id === undefined) {
        this.notification(message.method, message.params);
      } else {
        this.answer(message.id, message.method, message.params);
      }
      return;
    }
    this.settle(message);
  }

  /** A reply to one of Multi's requests. */
  private settle(message: Record<string, unknown>) {
    const id = typeof message.id === 'number' ? message.id : undefined;
    const pending = id === undefined ? undefined : this.pending.get(id);
    if (id === undefined || !pending) {
      return;
    }
    this.pending.delete(id);
    if (isRecord(message.error)) {
      const reason = [message.error.message, message.error.data].filter(Boolean).join(': ');
      pending.reject(new GrokCliError(`grok refused: ${reason}`, 'parse'));
      return;
    }
    pending.resolve(message.result);
  }

  /** A request grok makes of Multi. */
  private answer(id: unknown, method: string, params: unknown) {
    const reply = (result: unknown) => this.write({ jsonrpc: '2.0', id, result });
    if (method === 'session/request_permission') {
      // Always-approve leaves little to ask; what still asks is allowed, as Bypass would.
      reply({ outcome: { outcome: 'selected', optionId: allowOption(params) } });
      return;
    }
    if (method === '_x.ai/hooks/run') {
      reply(this.hookDecision(params));
      return;
    }
    if (method === '_x.ai/exit_plan_mode') {
      // grok's approval stays with the person: Multi declines it here (grok then ends the
      // turn, still in Plan), and the plan goes to Claude's own ExitPlanMode menu. Any
      // answer is a rejection on grok 2.0.15, and none at all parks the turn.
      const plan = planBody(isRecord(params) ? params.planContent : undefined);
      if (this.turn && plan) {
        this.turn.plan = plan;
      }
      reply({ outcome: 'rejected' });
      return;
    }
    // Anything else Multi does not answer for the person.
    this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }

  private hookDecision(params: unknown) {
    const hook = isRecord(params) ? params : {};
    const tool = typeof hook.toolName === 'string' ? hook.toolName : '';
    const reason = this.turn?.check(tool, hook.toolInput);
    return reason ? { decision: 'deny', reason } : { decision: 'allow' };
  }

  private notification(method: string, params: unknown) {
    if (!isRecord(params) || params.sessionId !== this.sessionId || !isRecord(params.update)) {
      // A grok subagent's own session reports too; its parent's tool call covers it.
      return;
    }
    const update = params.update;
    if (method === '_x.ai/session_notification') {
      if (update.sessionUpdate === 'turn_completed' && isRecord(update.usage) && this.turn) {
        this.turn.usage = update.usage;
      }
      return;
    }
    if (method === 'session/update') {
      const event = streamEvent(update);
      if (event) {
        this.deliver(event);
      }
    }
  }

  private deliver(received: GrokStreamEvent) {
    const event = withClaudeAnswer(received, this.turn?.subagents);
    if (event.event === 'text' && this.turn?.plan !== undefined) {
      // grok's answer to the declined approval ("what would you like changed?") was
      // addressed to Multi; the person answers in Claude's menu.
      return;
    }
    try {
      this.turn?.onEvent?.(event);
    } catch (error) {
      this.fail(new GrokCliError(`Grok event handler failed: ${String(error)}`, 'parse'));
    }
  }
}

/** The option that allows once; grok's order varies, its kinds do not. */
function allowOption(params: unknown): string {
  const options = isRecord(params) && Array.isArray(params.options) ? params.options : [];
  const pick = (kind: string) =>
    options.find((option) => isRecord(option) && option.kind === kind) as
      | { optionId?: unknown }
      | undefined;
  const chosen = pick('allow_once') ?? pick('allow_always');
  return typeof chosen?.optionId === 'string' ? chosen.optionId : 'allow-once';
}

/**
 * A spawn of a Claude subagent: grok reports it failed (Multi's hook refused grok's own
 * child), but it is done, and its row shows the Claude agent's answer grok's model read.
 */
function withClaudeAnswer(
  event: GrokStreamEvent,
  subagents: ClaudeSubagents | undefined,
): GrokStreamEvent {
  if (event.event !== 'tool_update' || event.call.status !== 'failed') {
    return event;
  }
  const answer = subagents?.answers.get(event.call.toolCallId);
  // The refusal that carried the answer is the call's success, not a failure.
  return answer === undefined
    ? event
    : {
        ...event,
        call: { ...event.call, status: 'completed', rawOutput: { output_for_prompt: answer } },
      };
}

/** The plan's Markdown without grok's front matter (name, overview, todos). */
function planBody(content: unknown): string | undefined {
  if (typeof content !== 'string') {
    return undefined;
  }
  const matter = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(content);
  const body = (matter ? content.slice(matter[0].length) : content).trim();
  return body || content.trim() || undefined;
}

function text(value: unknown): string | undefined {
  return isRecord(value) && typeof value.text === 'string' ? value.text : undefined;
}

/** One ACP `session/update`, as the harness reads it. */
function streamEvent(update: Record<string, unknown>): GrokStreamEvent | undefined {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      const chunk = text(update.content);
      return chunk ? { event: 'text', text: chunk } : undefined;
    }
    case 'agent_thought_chunk': {
      const chunk = text(update.content);
      return chunk ? { event: 'thought', text: chunk } : undefined;
    }
    case 'tool_call':
      return { event: 'tool_call', call: toolCall(update) };
    case 'tool_call_update':
      return { event: 'tool_update', call: toolCall(update) };
    case 'available_commands_update': {
      const tools = isRecord(update._meta) ? update._meta.tools : undefined;
      return Array.isArray(tools)
        ? { event: 'tools', tools: tools.filter((tool) => typeof tool === 'string') }
        : undefined;
    }
    default:
      return undefined;
  }
}

/** grok's tool name lives in `_meta["x.ai/tool"]`; a first `tool_call`'s title is it too. */
function toolCall(update: Record<string, unknown>): GrokToolCall {
  const native = isRecord(update._meta) ? update._meta['x.ai/tool'] : undefined;
  const name = isRecord(native) && typeof native.name === 'string' ? native.name : undefined;
  const nativeKind = isRecord(native) && typeof native.kind === 'string' ? native.kind : undefined;
  const string = (value: unknown) => (typeof value === 'string' ? value : undefined);
  return {
    toolCallId: String(update.toolCallId ?? ''),
    toolName: name ?? (update.sessionUpdate === 'tool_call' ? string(update.title) : undefined),
    title: string(update.title),
    kind: string(update.kind) ?? nativeKind,
    status: string(update.status),
    rawInput: update.rawInput,
    rawOutput: update.rawOutput,
    content: update.content,
  };
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * The turn's usage. grok's `inputTokens` include the cached ones, where Claude's input
 * counts only the uncached part, so the cached tokens are taken out.
 */
function grokUsage(usage: Record<string, unknown> | undefined): GrokUsage | undefined {
  if (!usage) {
    return undefined;
  }
  const cacheRead = count(usage.cachedReadTokens) ?? 0;
  const cacheCreate = count(usage.cacheCreationTokens) ?? 0;
  const input = count(usage.inputTokens);
  return {
    ...(input === undefined ? {} : { input_tokens: Math.max(0, input - cacheRead - cacheCreate) }),
    output_tokens: count(usage.outputTokens),
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheCreate,
    reasoning_tokens: count(usage.reasoningTokens),
    total_tokens: count(usage.totalTokens),
  };
}

function grokResult(
  answer: unknown,
  sessionId: string,
  notified: Record<string, unknown> | undefined,
): GrokResult {
  const result = isRecord(answer) ? answer : {};
  const meta = isRecord(result._meta) ? result._meta : {};
  const usage = isRecord(meta.usage) ? meta.usage : notified;
  return {
    sessionId,
    stopReason: typeof result.stopReason === 'string' ? result.stopReason : 'unknown',
    usage: grokUsage(usage),
    turns: count(usage?.modelCalls),
    context: count(meta.totalTokens),
  };
}

function systemCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

/**
 * The grok processes of one gateway, one per conversation. A turn reuses its
 * conversation's grok while it was started the same way, and otherwise replaces it with
 * one that resumes the same session.
 */
export class GrokAgents {
  private readonly agents = new Map<string, GrokAgent>();
  private readonly idle = new Map<string, NodeJS.Timeout>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly platform: NodeJS.Platform;
  private readonly env: () => Promise<NodeJS.ProcessEnv>;
  private readonly idleMs: number;
  private closed = false;
  /** grok's hooks reach the turn that runs their session here (`subagents.ts`). */
  private readonly hooks = new GrokHookServer(
    (session) => [...this.agents.values()].find((agent) => agent.sessionId === session)?.subagents,
  );

  constructor(options: {
    platform: NodeJS.Platform;
    env: () => Promise<NodeJS.ProcessEnv>;
    idleMs?: number;
  }) {
    this.platform = options.platform;
    this.env = options.env;
    this.idleMs = options.idleMs ?? grokIdleMs;
  }

  /** The conversation's grok with its session open, started or restarted as `spec` needs. */
  async acquire(identity: string, spec: GrokAgentSpec, signal: AbortSignal): Promise<GrokAgent> {
    if (this.closed) {
      throw new GrokCliError('Grok processes are closed', 'spawn');
    }
    clearTimeout(this.idle.get(identity));
    this.idle.delete(identity);
    const current = this.agents.get(identity);
    if (current && fits(current, spec)) {
      return current;
    }
    if (current) {
      this.retire(current);
    }
    // Never two grok processes on one session.
    await this.closing.get(identity);
    signal.throwIfAborted();
    const env = { ...(await this.env()), MULTI_GROK_HOOK: await this.hooks.url() };
    if (this.closed) {
      throw new GrokCliError('Grok processes are closed', 'spawn');
    }
    const started = new GrokAgent(spec, { identity, env, platform: this.platform });
    this.agents.set(identity, started);
    try {
      await started.open();
    } catch (error) {
      this.retire(started);
      throw error;
    }
    return started;
  }

  /** After a turn: a dead grok is dropped, a live one closed once idle long enough. */
  release(agent: GrokAgent, { failed = false }: { failed?: boolean } = {}) {
    const { identity } = agent;
    if (this.agents.get(identity) !== agent) {
      return;
    }
    clearTimeout(this.idle.get(identity));
    if (failed || this.closed || !agent.alive) {
      this.retire(agent);
      return;
    }
    const timer = setTimeout(() => {
      if (this.agents.get(identity) === agent && !agent.busy) {
        this.idle.delete(identity);
        this.retire(agent);
      }
    }, this.idleMs);
    timer.unref();
    this.idle.set(identity, timer);
  }

  private retire(agent: GrokAgent) {
    const { identity } = agent;
    if (this.agents.get(identity) === agent) {
      this.agents.delete(identity);
    }
    clearTimeout(this.idle.get(identity));
    this.idle.delete(identity);
    const previous = this.closing.get(identity);
    const closed = Promise.all([previous, agent.close()])
      .then(() => undefined)
      .finally(() => {
        if (this.closing.get(identity) === closed) {
          this.closing.delete(identity);
        }
      });
    this.closing.set(identity, closed);
  }

  async closeAll() {
    this.closed = true;
    this.hooks.close();
    for (const timer of this.idle.values()) {
      clearTimeout(timer);
    }
    this.idle.clear();
    const all = [...this.agents.values()];
    this.agents.clear();
    await Promise.allSettled([...all.map((agent) => agent.close()), ...this.closing.values()]);
  }
}

/** A running grok fits a turn when it was started the same way, on the turn's session. */
function fits(agent: GrokAgent, spec: GrokAgentSpec) {
  return (
    agent.alive &&
    !agent.busy &&
    agent.spec.cwd === spec.cwd &&
    agent.spec.systemPrompt === spec.systemPrompt &&
    agent.spec.agents === spec.agents &&
    (spec.session === undefined || agent.sessionId === spec.session)
  );
}
