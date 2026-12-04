// ---------------------------------------------------------------------------
// Claude Code subagents as agy's own subagents ("stand-ins").
//
// When Gemini is the main agent, each Claude Code agent type is an agy agent named
// `claude-<type>`. Gemini starts one with agy's own `invoke_subagent`, messages it with
// `send_message`, stops it with `manage_subagents kill`, and hears back through agy's own
// "has gone idle" notice. agy runs behind the provider door (Multi as its HTTPS proxy):
// Gemini's own calls pass through to Google untouched, and a stand-in's model calls are
// answered here, never leaving the machine:
//
// - Its first call starts a real Claude Code subagent (Agent, in the background) and is
//   held open, with an SSE comment every 15 s so agy's 10-minute idle limit never fires.
// - Claude Code's `<task-notification>` for that agent answers the held call with the
//   agent's result, so agy marks the stand-in idle and tells Gemini.
// - Gemini's `send_message` to a stand-in ends its held call at once (agy delivers a message
//   only between model calls); the message arrives as the stand-in's next call and goes to
//   the Claude agent with SendMessage. Gemini's kill closes the held call: TaskStop.
//
// While agy waits only on stand-ins, Claude Code's reply ends as a Claude main agent's
// turn ends while its background agents work (`RunMailbox.park`).
// ---------------------------------------------------------------------------

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import type http from 'node:http';
import path from 'node:path';
import type {
  AgentType,
  DoorRequest,
  DoorTap,
  OfferedTools,
  RunMailbox,
  TaskNotice,
  ToolAnswer,
} from '../../multi-core/src/kit/harness.ts';
import { atomicWriteFile, isRecord } from '../../multi-core/src/kit/util.ts';

/** The hosts agy's model calls go to. */
export const ANTIGRAVITY_DOOR_HOSTS = [
  'cloudcode-pa.googleapis.com',
  'daily-cloudcode-pa.googleapis.com',
] as const;

const PREFIX = 'claude-';
/** Marks the files Multi writes, which `/multi-core:uninstall` removes. */
const MANAGED = 'Managed by Multi; do not edit.';
/** agy drops a model call silent for 10 minutes; a comment keeps a held one alive. */
const pingMs = 15_000;
/** agy's state settles between its calls; parking waits this long for it to stay put. */
const parkDebounceMs = 750;

/** agy's tier names, as the Claude model each stands for when Gemini picks one. */
const TIER_MODELS: Record<string, string> = { pro: 'opus', flash: 'sonnet', flash_lite: 'haiku' };
/** A stand-in Gemini started without a tier runs on this Claude model. */
const defaultModel = 'sonnet';

/** The agy agent name of a Claude Code agent type. */
function standInName(type: string): string {
  return `${PREFIX}${type.replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

function standInFile(type: AgentType): string {
  const name = standInName(type.name);
  return [
    '---',
    `name: ${name}`,
    `description: ${JSON.stringify(`Claude Code subagent (${type.name}): ${type.description}`)}`,
    'mainAgent: false',
    'subagent: true',
    // agy accepts only its tier names here; Multi answers the agent's calls itself.
    'model: flash',
    'tools: [send_message]',
    '---',
    '',
    'This agent is a Claude Code subagent that Multi runs, and works only in an Antigravity',
    'session Multi started. If you are reading this, Multi is not running it: reply only',
    '"This agent works only inside Multi." and stop.',
    '',
    `<!-- ${MANAGED} -->`,
    '',
  ].join('\n');
}

/**
 * Writes one agy agent per Claude Code agent type into agy's global agents folder (agy
 * finds no workspace agent in an untrusted folder). Returns the stand-ins by agy name, and
 * a digest of the set: agy reads agents as it starts, so a new set starts a new agy.
 */
export async function ensureStandIns(
  types: readonly AgentType[],
  directory: string,
): Promise<{ names: Map<string, string>; digest: string }> {
  const names = new Map<string, string>();
  for (const type of types) {
    const name = standInName(type.name);
    if (names.has(name)) {
      continue;
    }
    names.set(name, type.name);
    const file = path.join(directory, name, 'agent.md');
    const content = standInFile(type);
    const current = await readFile(file, 'utf8').catch(() => undefined);
    if (current !== content) {
      await mkdir(path.dirname(file), { recursive: true });
      await atomicWriteFile(file, content);
    }
  }
  const digest = createHash('sha256')
    .update(JSON.stringify([...names.keys()].sort()))
    .digest('hex')
    .slice(0, 16);
  return { names, digest };
}

/** What the running agy turn lends its stand-ins: Claude Code's tools and its mailbox. */
export interface StandInTurn {
  call: NonNullable<OfferedTools['call']>;
  mailbox: RunMailbox;
  /** Stand-in agy name → Claude Code agent type. */
  types: ReadonlyMap<string, string>;
}

type Held = { res: http.ServerResponse; ping: NodeJS.Timeout; model: string };

type StandIn = {
  cascade: string;
  /** The agy conversation that started it. */
  parent: string;
  type: string;
  agentId?: string;
  held?: Held;
  /** The request's turn count when it was held: a retry of that call has the same. */
  turns: number;
  /** Answers no held call took yet, given to the next one. */
  unread: string[];
  /** Messages that came before the agent's id. */
  waiting: string[];
  killing: boolean;
  killed: boolean;
};

type Invocation = { prompt: string; role?: string; tier?: string; branch: boolean };

/** What agy's model call carries that tells whose call it is. */
type Call = {
  labels: Record<string, unknown>;
  contents: unknown[];
  model: string;
};

function parseCall(body: Buffer): Call | undefined {
  try {
    const value: unknown = JSON.parse(body.toString('utf8'));
    if (!isRecord(value) || !isRecord(value.request)) {
      return undefined;
    }
    const { request } = value;
    return {
      labels: isRecord(request.labels) ? request.labels : {},
      contents: Array.isArray(request.contents) ? request.contents : [],
      model: typeof value.model === 'string' ? value.model : '',
    };
  } catch {
    return undefined;
  }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * The messages in a call's last user turn, as agy writes them:
 * `<SYSTEM_MESSAGE>[Message] timestamp=… sender=… priority=… content=<text></SYSTEM_MESSAGE>`.
 */
function lastMessages(contents: readonly unknown[]): string[] {
  const last = contents.at(-1);
  if (!isRecord(last) || last.role !== 'user' || !Array.isArray(last.parts)) {
    return [];
  }
  const body = last.parts.map((part) => (isRecord(part) ? text(part.text) : '')).join('\n');
  return [
    ...body.matchAll(/\[Message\][^\n]*? content=([\s\S]*?)\s*(?:<\/SYSTEM_MESSAGE>|$)/g),
  ].map((match) => match[1].trim());
}

/** One SSE answer agy reads as a whole model reply. */
function answerChunk(answer: string, model: string): string {
  const response = {
    response: {
      candidates: [{ content: { role: 'model', parts: [{ text: answer }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 },
      modelVersion: model,
      responseId: randomUUID(),
    },
    traceId: randomUUID(),
    metadata: {},
  };
  return `data: ${JSON.stringify(response)}\r\n\r\n`;
}

/** The function calls in one passed-on SSE stream, as they arrive. */
class CallReader {
  private buffer = '';
  private readonly onCall: (name: string, args: Record<string, unknown>) => void;
  count = 0;

  constructor(onCall: (name: string, args: Record<string, unknown>) => void) {
    this.onCall = onCall;
  }

  chunk(data: Buffer) {
    this.buffer += data.toString('utf8');
    let end = this.buffer.indexOf('\n');
    while (end >= 0) {
      this.line(this.buffer.slice(0, end).trim());
      this.buffer = this.buffer.slice(end + 1);
      end = this.buffer.indexOf('\n');
    }
  }

  end() {
    this.line(this.buffer.trim());
    this.buffer = '';
  }

  private line(line: string) {
    if (!line.startsWith('data:')) {
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(line.slice(5));
    } catch {
      return;
    }
    for (const call of functionCalls(value)) {
      this.count += 1;
      this.onCall(call.name, call.args);
    }
  }
}

/** The function calls in one SSE chunk of a `v1internal` reply. */
function functionCalls(value: unknown): { name: string; args: Record<string, unknown> }[] {
  const response = isRecord(value) && isRecord(value.response) ? value.response : undefined;
  const candidates = Array.isArray(response?.candidates) ? response.candidates : [];
  return candidates.flatMap((candidate) => {
    const content = isRecord(candidate) && isRecord(candidate.content) ? candidate.content : {};
    const parts = Array.isArray(content.parts) ? content.parts : [];
    return parts.flatMap((part) => {
      const call = isRecord(part) && isRecord(part.functionCall) ? part.functionCall : undefined;
      return call && typeof call.name === 'string'
        ? [{ name: call.name, args: isRecord(call.args) ? call.args : {} }]
        : [];
    });
  });
}

function argument(args: Record<string, unknown>, ...names: string[]): unknown {
  for (const name of names) {
    if (args[name] !== undefined) {
      return args[name];
    }
  }
  return undefined;
}

function idsOf(value: unknown): string[] {
  if (typeof value === 'string') {
    return value.split(/[\s,]+/).filter(Boolean);
  }
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

/** The agents a `manage_subagents` call kills. */
function killed(args: Record<string, unknown>): unknown {
  const action = text(argument(args, 'Action', 'action'));
  if (action === 'kill_all') {
    return '@children';
  }
  return action === 'kill' ? argument(args, 'ConversationIds', 'conversation_ids') : undefined;
}

function noticeText(notice: TaskNotice): string {
  const status = notice.status === 'completed' ? '' : `[${notice.status}] `;
  const transcript = notice.outputFile
    ? `\n\n(The full transcript of this Claude Code subagent: ${notice.outputFile})`
    : '';
  return `${status}${notice.result || notice.summary || 'The agent finished.'}${transcript}`;
}

/**
 * The stand-ins of one agy process, and what Multi has seen of its other agents (the main
 * agent and any Gemini subagents), by agy conversation (`cascade_id`).
 */
export class StandIns {
  private turn: StandInTurn | undefined;
  private readonly standIns = new Map<string, StandIn>();
  /** Every other agent's state: calling the model, running tools, or idle. */
  private readonly agents = new Map<string, 'calling' | 'tools' | 'idle'>();
  /** `invoke_subagent` calls Gemini made for a stand-in, by agy name, not yet started. */
  private readonly invoked = new Map<string, Invocation[]>();
  private parkTimer: NodeJS.Timeout | undefined;

  /** The agy turn now running lends its tools; none between turns. */
  bind(turn: StandInTurn | undefined) {
    this.turn = turn;
    this.agents.clear();
    turn?.mailbox.openNotices((notice) => this.notice(notice));
    turn?.mailbox.onResume(() => this.checkPark());
  }

  /** agy is gone: held calls are already closed with it, and nothing more is answered. */
  close() {
    clearTimeout(this.parkTimer);
    this.turn = undefined;
    for (const standIn of this.standIns.values()) {
      this.release(standIn);
    }
    this.standIns.clear();
  }

  /** One decrypted request from this agy. */
  async handle(request: DoorRequest): Promise<'answered' | DoorTap | undefined> {
    if (request.method !== 'POST' || !request.path.includes(':streamGenerateContent')) {
      return undefined;
    }
    const call = parseCall(request.body);
    if (!call) {
      return undefined;
    }
    const subagent = text(call.labels.subagent_type);
    if (subagent.startsWith(PREFIX)) {
      this.standInCall(request.res, subagent, call);
      return 'answered';
    }
    const cascade = text(call.labels.cascade_id) || 'main';
    this.agents.set(cascade, 'calling');
    const reader = new CallReader((name, args) => this.observe(cascade, name, args));
    return {
      chunk: (data) => reader.chunk(data),
      end: () => {
        reader.end();
        this.agents.set(cascade, reader.count > 0 ? 'tools' : 'idle');
        this.checkPark();
      },
    };
  }

  /** Gemini's own calls that concern a stand-in, seen as they pass through. */
  private observe(cascade: string, name: string, args: Record<string, unknown>) {
    if (name === 'invoke_subagent') {
      this.invoke(args);
    } else if (name === 'send_message') {
      // agy hands a message over only between a subagent's model calls: the held one ends.
      for (const standIn of this.targets(cascade, argument(args, 'Recipient', 'recipient'))) {
        this.answer(standIn, 'Message received.');
      }
    } else if (name === 'manage_subagents') {
      // Only a kill followed by agy closing the held call stops the Claude agent.
      for (const standIn of this.targets(cascade, killed(args))) {
        standIn.killing = true;
      }
    }
  }

  private invoke(args: Record<string, unknown>) {
    const type = text(argument(args, 'TypeName', 'type_name'));
    if (!type.startsWith(PREFIX)) {
      return;
    }
    const queue = this.invoked.get(type) ?? [];
    queue.push({
      prompt: text(argument(args, 'Prompt', 'prompt')),
      role: text(argument(args, 'Role', 'role')) || undefined,
      tier: text(argument(args, 'Model', 'model')) || undefined,
      branch: text(argument(args, 'Workspace', 'workspace')) === 'branch',
    });
    this.invoked.set(type, queue);
  }

  private targets(cascade: string, recipients: unknown): StandIn[] {
    const ids = idsOf(recipients);
    // `@children` (or another `@` group) names every subagent of the sender.
    const group = ids.some((id) => id.startsWith('@'));
    return [...this.standIns.values()].filter(
      (standIn) => ids.includes(standIn.cascade) || (group && standIn.parent === cascade),
    );
  }

  private standInCall(res: http.ServerResponse, name: string, call: Call) {
    const cascade = text(call.labels.cascade_id);
    const turns = call.contents.length;
    let standIn = cascade ? this.standIns.get(cascade) : undefined;
    const held = this.hold(res, call.model);
    if (!standIn) {
      const type = this.turn?.types.get(name);
      const messages = lastMessages(call.contents);
      const invocation = this.invocation(name, messages.join('\n\n'));
      if (!(cascade && type && invocation && this.turn)) {
        // A stand-in Gemini did not start in this session (or one Multi cannot run now).
        this.write(held, 'This Claude Code agent can run only when Multi started it.');
        return;
      }
      standIn = {
        cascade,
        parent: text(call.labels.parent_cascade_id),
        type,
        held,
        turns,
        unread: [],
        waiting: [],
        killing: false,
        killed: false,
      };
      this.standIns.set(cascade, standIn);
      this.watchClose(standIn, held);
      this.start(standIn, invocation, messages.join('\n\n') || invocation.prompt);
      return;
    }
    const retry = turns === standIn.turns;
    if (standIn.held) {
      this.release(standIn);
    }
    standIn.held = held;
    standIn.turns = turns;
    this.watchClose(standIn, held);
    if (standIn.unread.length) {
      this.answer(standIn, standIn.unread.splice(0).join('\n\n'));
      return;
    }
    if (!retry) {
      for (const message of lastMessages(call.contents)) {
        this.message(standIn, message);
      }
    }
    this.checkPark();
  }

  /** The `invoke_subagent` this first call answers to: its prompt's, or the oldest. */
  private invocation(name: string, prompt: string): Invocation | undefined {
    const queue = this.invoked.get(name);
    if (!queue?.length) {
      return undefined;
    }
    const index = Math.max(
      0,
      queue.findIndex((item) => item.prompt.trim() === prompt.trim()),
    );
    const [found] = queue.splice(index, 1);
    return found;
  }

  private start(standIn: StandIn, invocation: Invocation, prompt: string) {
    const input: Record<string, unknown> = {
      description: (invocation.role ?? standIn.type).slice(0, 80),
      prompt,
      subagent_type: standIn.type,
      run_in_background: true,
      model: (invocation.tier && TIER_MODELS[invocation.tier]) ?? defaultModel,
      ...(invocation.branch ? { isolation: 'worktree' } : {}),
    };
    this.claude('Agent', input, (answer) => {
      const id = /agentId:\s*([\w-]+)/.exec(answer.text)?.[1];
      if (answer.isError || !id) {
        this.finish(standIn, `Claude Code could not start the agent: ${answer.text}`);
        return;
      }
      standIn.agentId = id;
      for (const message of standIn.waiting.splice(0)) {
        this.message(standIn, message);
      }
      this.checkPark();
    });
  }

  private message(standIn: StandIn, message: string) {
    if (!standIn.agentId) {
      standIn.waiting.push(message);
      return;
    }
    const summary = message.replace(/\s+/g, ' ').slice(0, 60);
    this.claude('SendMessage', { to: standIn.agentId, summary, message }, (answer) => {
      if (answer.isError) {
        this.finish(standIn, `Claude Code could not deliver the message: ${answer.text}`);
      }
    });
  }

  /** Calls a Claude Code tool for a stand-in; a failure is the stand-in's answer. */
  private claude(name: string, input: Record<string, unknown>, then: (answer: ToolAnswer) => void) {
    const turn = this.turn;
    if (!turn) {
      then({ text: 'The native run that started it has ended.', isError: true });
      return;
    }
    turn
      .call(name, input)
      .then(then, (error: unknown) =>
        then({ text: error instanceof Error ? error.message : String(error), isError: true }),
      );
  }

  /** Claude Code's report of a background agent; true when it was a stand-in's. */
  notice(notice: TaskNotice): boolean {
    const standIn = [...this.standIns.values()].find((item) => item.agentId === notice.taskId);
    if (!standIn) {
      return false;
    }
    if (!standIn.killed) {
      this.finish(standIn, noticeText(notice));
    }
    return true;
  }

  /** The stand-in's answer: now to its held call, or to its next one. */
  private finish(standIn: StandIn, answer: string) {
    if (standIn.held) {
      this.answer(standIn, answer);
    } else {
      standIn.unread.push(answer);
    }
  }

  private hold(res: http.ServerResponse, model: string): Held {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.flushHeaders();
    const ping = setInterval(() => res.write(': ping\n\n'), pingMs);
    ping.unref();
    return { res, ping, model };
  }

  private write(held: Held, answer: string) {
    clearInterval(held.ping);
    held.res.end(answerChunk(answer, held.model));
  }

  private answer(standIn: StandIn, answer: string) {
    const { held } = standIn;
    if (!held) {
      return;
    }
    standIn.held = undefined;
    this.write(held, answer);
  }

  /** Ends a held call no one answered, as when agy itself is gone. */
  private release(standIn: StandIn) {
    const { held } = standIn;
    if (held) {
      standIn.held = undefined;
      clearInterval(held.ping);
      held.res.destroy();
    }
  }

  /** agy closed a held call: after Gemini's kill, the Claude agent stops too. */
  private watchClose(standIn: StandIn, held: Held) {
    held.res.on('close', () => {
      clearInterval(held.ping);
      if (standIn.held !== held) {
        return;
      }
      standIn.held = undefined;
      if (standIn.killing && !standIn.killed) {
        standIn.killed = true;
        if (standIn.agentId) {
          this.claude('TaskStop', { task_id: standIn.agentId }, () => {
            // A stop Claude Code refuses leaves an agent that ends on its own.
          });
        }
      }
    });
  }

  /**
   * agy now waits only on Claude agents: every stand-in that runs is held with its agent
   * started, and every other agent of agy is idle. Claude Code's reply then ends, as a
   * Claude main agent's does while its background agents work.
   */
  private checkPark() {
    clearTimeout(this.parkTimer);
    if (!this.waitsOnlyOnStandIns()) {
      return;
    }
    this.parkTimer = setTimeout(() => {
      if (this.waitsOnlyOnStandIns()) {
        this.turn?.mailbox.park();
      }
    }, parkDebounceMs);
    this.parkTimer.unref();
  }

  private waitsOnlyOnStandIns(): boolean {
    if (!this.turn || this.agents.size === 0) {
      return false;
    }
    if ([...this.agents.values()].some((state) => state !== 'idle')) {
      return false;
    }
    const running = [...this.standIns.values()].filter((standIn) => standIn.held);
    return running.length > 0 && running.every((standIn) => standIn.agentId !== undefined);
  }
}
