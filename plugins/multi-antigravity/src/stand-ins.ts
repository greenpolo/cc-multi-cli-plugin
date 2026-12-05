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
import { StringDecoder } from 'node:string_decoder';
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
/**
 * An `invoke_subagent` whose stand-in has not called yet holds parking off this long: agy
 * may still be setting up its workspace, or a permission hook refused it.
 */
const invokeGraceMs = 30_000;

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
    if (current !== undefined && !current.includes(MANAGED)) {
      // The person's own agent of that name stays, and is not a stand-in.
      names.delete(name);
      continue;
    }
    if (current !== content) {
      await mkdir(path.dirname(file), { recursive: true });
      await atomicWriteFile(file, content);
    }
  }
  const digest = createHash('sha256')
    .update(JSON.stringify(types.filter((type) => names.has(standInName(type.name)))))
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
  /** The last answer written, and its call's turn count, for a retry of that call. */
  last?: { answer: string; turns: number };
  killing: boolean;
  killed: boolean;
};

type Invocation = {
  prompt: string;
  role?: string;
  tier?: string;
  branch: boolean;
  at: number;
};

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
  private readonly decoder = new StringDecoder('utf8');
  private readonly onCall: (name: string, args: Record<string, unknown>) => void;
  count = 0;

  constructor(onCall: (name: string, args: Record<string, unknown>) => void) {
    this.onCall = onCall;
  }

  chunk(data: Buffer) {
    this.buffer += this.decoder.write(data);
    let end = this.buffer.indexOf('\n');
    while (end >= 0) {
      this.line(this.buffer.slice(0, end).trim());
      this.buffer = this.buffer.slice(end + 1);
      end = this.buffer.indexOf('\n');
    }
  }

  end() {
    this.buffer += this.decoder.end();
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
  /** Each agy conversation's parent, as its calls name it. */
  private readonly parents = new Map<string, string>();
  /** `invoke_subagent` calls Gemini made for a stand-in, by agy name, not yet started. */
  private readonly invoked = new Map<string, Invocation[]>();
  private parkTimer: NodeJS.Timeout | undefined;

  /** The agy turn now running lends its tools; none between turns. */
  bind(turn: StandInTurn | undefined) {
    clearTimeout(this.parkTimer);
    this.turn = turn;
    this.agents.clear();
    this.invoked.clear();
    if (!turn) {
      // agy's turn ends only once its subagents have: a call still held is one agy left.
      for (const standIn of this.standIns.values()) {
        this.release(standIn);
      }
      return;
    }
    turn.mailbox.openNotices((notice) => this.notice(notice));
    turn.mailbox.onResume(() => this.checkPark());
  }

  /** agy is gone: held calls are already closed with it, and nothing more is answered. */
  close() {
    this.bind(undefined);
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
    const cascade = text(call.labels.cascade_id) || 'main';
    const parent = text(call.labels.parent_cascade_id);
    if (parent) {
      this.parents.set(cascade, parent);
    }
    const subagent = text(call.labels.subagent_type);
    if (subagent.startsWith(PREFIX)) {
      this.standInCall(request.res, subagent, call);
      return 'answered';
    }
    if (!this.turn) {
      return undefined;
    }
    return this.watch(cascade);
  }

  /** Watches a Gemini call's answer for the calls that concern stand-ins. */
  private watch(cascade: string): DoorTap {
    this.agents.set(cascade, 'calling');
    // A message's answer waits until agy has the whole reply, and so has the call too.
    const after: (() => void)[] = [];
    const reader = new CallReader((name, args) => this.observe(cascade, name, args, after));
    return {
      chunk: (data) => reader.chunk(data),
      end: (complete) => {
        reader.end();
        this.agents.set(cascade, complete && reader.count > 0 ? 'tools' : 'idle');
        if (complete) {
          for (const action of after) {
            action();
          }
        }
        this.checkPark();
      },
    };
  }

  /** Gemini's own calls that concern a stand-in, seen as they pass through. */
  private observe(
    cascade: string,
    name: string,
    args: Record<string, unknown>,
    after: (() => void)[],
  ) {
    if (name === 'invoke_subagent') {
      this.invoke(args);
    } else if (name === 'send_message') {
      // agy hands a message over only between a subagent's model calls: the held one ends.
      const recipients = this.targets(cascade, argument(args, 'Recipient', 'recipient'));
      after.push(() => {
        for (const standIn of recipients) {
          this.answer(standIn, 'Message received.');
        }
      });
    } else if (name === 'manage_subagents') {
      for (const standIn of this.targets(cascade, killed(args), true)) {
        this.kill(standIn);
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
      at: Date.now(),
    });
    this.invoked.set(type, queue);
  }

  /**
   * The stand-ins `recipients` names: by conversation id, or all of the sender's children
   * (`@children`). A kill reaches their descendants too, as agy's own does.
   */
  private targets(cascade: string, recipients: unknown, descendants = false): StandIn[] {
    const ids = idsOf(recipients);
    const roots = ids.includes('@children') ? [...ids, cascade] : ids;
    return [...this.standIns.values()].filter((standIn) => {
      if (ids.includes(standIn.cascade)) {
        return true;
      }
      if (!descendants) {
        return ids.includes('@children') && standIn.parent === cascade;
      }
      return this.ancestors(standIn.cascade).some((ancestor) => roots.includes(ancestor));
    });
  }

  private ancestors(cascade: string): string[] {
    const found: string[] = [];
    let current = this.parents.get(cascade);
    while (current && !found.includes(current)) {
      found.push(current);
      current = this.parents.get(current);
    }
    return found;
  }

  /**
   * Gemini killed a stand-in: the held call agy is closing, or none, ends its Claude agent.
   * A kill agy refused leaves a call that never closes, and the agent runs on.
   */
  private kill(standIn: StandIn) {
    if (standIn.held) {
      standIn.killing = true;
      return;
    }
    this.stop(standIn);
  }

  private stop(standIn: StandIn) {
    if (standIn.killed) {
      return;
    }
    standIn.killed = true;
    if (standIn.agentId) {
      this.claude('TaskStop', { task_id: standIn.agentId }, () => {
        // A stop Claude Code refuses leaves an agent that ends on its own.
      });
    }
  }

  private standInCall(res: http.ServerResponse, name: string, call: Call) {
    const cascade = text(call.labels.cascade_id);
    const standIn = cascade ? this.standIns.get(cascade) : undefined;
    const held = this.hold(res, call.model);
    if (!this.turn) {
      this.write(held, 'The Antigravity turn that ran this Claude Code agent has ended.');
      return;
    }
    if (standIn) {
      this.again(standIn, held, call);
      return;
    }
    const type = this.turn.types.get(name);
    const invocation = this.invocation(name, lastMessages(call.contents).join('\n\n'));
    if (!(cascade && type && invocation)) {
      // A stand-in Gemini did not start in this session (or one Multi cannot run now).
      this.write(held, 'This Claude Code agent can run only when Multi started it.');
      return;
    }
    const started: StandIn = {
      cascade,
      parent: text(call.labels.parent_cascade_id),
      type,
      held,
      turns: call.contents.length,
      unread: [],
      waiting: [],
      killing: false,
      killed: false,
    };
    this.standIns.set(cascade, started);
    this.watchClose(started, held);
    this.start(started, invocation);
  }

  /** A later call of a stand-in: a message for its agent, or a retry of the call before. */
  private again(standIn: StandIn, held: Held, call: Call) {
    const turns = call.contents.length;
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
    if (standIn.last?.turns === turns) {
      // agy lost the answer it was given and asks again.
      this.answer(standIn, standIn.last.answer);
      return;
    }
    if (!retry) {
      for (const message of lastMessages(call.contents)) {
        this.message(standIn, message);
      }
    }
    this.checkPark();
  }

  /**
   * The `invoke_subagent` this first call answers to: the one with its prompt, or the only
   * one queued for its type. Several that match none start nothing.
   */
  private invocation(name: string, prompt: string): Invocation | undefined {
    const queue = this.invoked.get(name);
    if (!queue?.length) {
      return undefined;
    }
    const index = queue.findIndex((item) => item.prompt.trim() === prompt.trim());
    if (index < 0 && queue.length > 1) {
      return undefined;
    }
    const [found] = queue.splice(Math.max(index, 0), 1);
    return found;
  }

  /**
   * Starts the Claude agent with the prompt Gemini's own `invoke_subagent` carried, as it
   * came from Google, not with what the stand-in's call says.
   */
  private start(standIn: StandIn, invocation: Invocation) {
    const input: Record<string, unknown> = {
      description: (invocation.role ?? standIn.type).slice(0, 80),
      prompt: invocation.prompt,
      subagent_type: standIn.type,
      run_in_background: true,
      model: (invocation.tier && TIER_MODELS[invocation.tier]) ?? defaultModel,
      ...(invocation.branch ? { isolation: 'worktree' } : {}),
    };
    this.claude('Agent', input, (answer) => {
      const id = /agentId:\s*([\w-]+)/.exec(answer.text)?.[1];
      if (answer.isError || !id) {
        // A stand-in whose agent never started is gone: a later message reaches nothing.
        this.finish(standIn, `Claude Code could not start the agent: ${answer.text}`);
        this.standIns.delete(standIn.cascade);
        return;
      }
      standIn.agentId = id;
      if (standIn.killed) {
        standIn.killed = false;
        this.stop(standIn);
        return;
      }
      for (const message of standIn.waiting.splice(0)) {
        this.message(standIn, message);
      }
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

  /**
   * Calls a Claude Code tool for a stand-in; a failure is the stand-in's answer. Once it
   * settles, the run may wait only on its agents.
   */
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
      )
      .finally(() => this.checkPark());
  }

  /** Claude Code's report of a background agent; true when it was a stand-in's. */
  notice(notice: TaskNotice): boolean {
    const standIn = [...this.standIns.values()].find((item) => item.agentId === notice.taskId);
    if (!standIn) {
      return false;
    }
    if (!standIn.killed) {
      // Its parent hears of it next: the run is busy until that call is answered.
      this.agents.set(standIn.parent || 'main', 'tools');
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
    res.on('error', () => res.destroy());
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.flushHeaders();
    const ping = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(ping);
        return;
      }
      res.write(': ping\n\n');
    }, pingMs);
    ping.unref();
    return { res, ping, model };
  }

  private write(held: Held, answer: string) {
    clearInterval(held.ping);
    if (!held.res.destroyed) {
      held.res.end(answerChunk(answer, held.model));
    }
  }

  private answer(standIn: StandIn, answer: string) {
    const { held } = standIn;
    if (!held) {
      return;
    }
    standIn.held = undefined;
    standIn.last = { answer, turns: standIn.turns };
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
      if (standIn.killing) {
        this.stop(standIn);
      }
    });
  }

  /**
   * agy now waits only on Claude agents: every stand-in that runs is held with its agent
   * started, and every other agent of agy is idle. Claude Code's reply then ends, as a
   * Claude main agent's does while its background agents work. While the reply cannot end
   * yet (a tool call or a row still open), it is asked again.
   */
  private checkPark() {
    clearTimeout(this.parkTimer);
    if (!this.waitsOnlyOnStandIns()) {
      return;
    }
    this.parkTimer = setTimeout(() => {
      if (this.waitsOnlyOnStandIns() && !this.turn?.mailbox.park()) {
        this.checkPark();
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
    const now = Date.now();
    const starting = [...this.invoked.values()].some((queue) =>
      queue.some((invocation) => now - invocation.at < invokeGraceMs),
    );
    const running = [...this.standIns.values()].filter((standIn) => standIn.held);
    return (
      !starting && running.length > 0 && running.every((standIn) => standIn.agentId !== undefined)
    );
  }
}
