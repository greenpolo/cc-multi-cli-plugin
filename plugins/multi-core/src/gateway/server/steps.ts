// A native run served to Claude Code step by step, as Claude's own turn is.

import { randomUUID } from 'node:crypto';
import { isToolCallId, type ToolAnswer } from '../claude-tools/offer.ts';
import { RunMailbox } from '../harness/mailbox.ts';
import {
  FollowUpRefused,
  followUpFallback,
  isDisplayRow,
  refusedFollowUp,
} from '../mod/display-rows.ts';
import { setBounded } from '../util/bounded.ts';
import type {
  ContentEventBody,
  ContentEventName,
  Emit,
  MessagesResponse,
  ResponseContentBlock,
} from './messages.ts';

/**
 * How long a run waits for the engine to ask for its next step. The engine asks
 * within milliseconds of answering a step's rows; a turn that ended between steps
 * (Esc, a turn limit) never asks, and the mod's `turn.complete` stops the run first.
 */
const graceMs = 10_000;
const maximumRuns = 256;
/** Indices of blocks the gateway adds to a run, above any a harness writes. */
const syntheticBase = 1_000_000;
/** Indices of the Claude Code tool uses a run calls for, above those. */
const callBase = 2_000_000;
/**
 * How long a step stays open after the run calls a Claude Code tool: calls a model
 * makes together arrive within milliseconds of each other and share one step, as
 * Claude's parallel tool uses share a reply.
 */
const callSettleMs = 250;
/** Indices of the blocks that continue one a call ended, above those. */
const continuedBase = 3_000_000;
/**
 * How long a step stays open after its last display row while the run writes nothing:
 * rows a CLI reports together share a step, and a run that goes quiet after them (its
 * model thinking) lets Claude Code take that tool round now, as Claude's own turn would.
 * That round is when Claude Code delivers a message the main agent sent the run.
 */
const rowSettleMs = 500;
/** What a parked reply says when the run wrote nothing before it waited. */
const parkedText = 'Waiting for its subagents.';

type ToolUse = Extract<ResponseContentBlock, { type: 'tool_use' }>;
type PendingCall = { resolve: (answer: ToolAnswer) => void; reject: (error: unknown) => void };

/** A step's tool uses Claude Code answers: display rows, and Claude Code tools the run calls. */
function isAnswered(block: ResponseContentBlock): block is ToolUse {
  const id = block.type === 'tool_use' ? block.id : undefined;
  return id !== undefined && (isToolCallId(id) || isDisplayRow(block));
}

type BlockEvent = [ContentEventName, ContentEventBody];

/** A content block of the run as its events built it; `source` is the harness's index for it. */
type BlockState = {
  block: ResponseContentBlock;
  json: string;
  events: BlockEvent[];
  open: boolean;
  source: number;
};

type Step = {
  blocks: number[];
  rows: string[];
  closed: boolean;
  final: boolean;
  /** Ended as a turn's end while the run waits on its background agents (`park`). */
  parked?: boolean;
};

/** One request a step is served on. */
export type StepSink = {
  /** The request's stream; absent for a non-streamed request. */
  emit?: Emit;
  signal: AbortSignal;
  model: string;
  /** Finishes the request with the step's reply: terminal events, then the end. */
  deliver: (reply: MessagesResponse, final: boolean) => Promise<void>;
};

type Attachment = {
  sink: StepSink;
  step: number;
  id: string;
  done: boolean;
  resolve: () => void;
  reject: (error: unknown) => void;
};

const zeroUsage = () => ({ input_tokens: 0, output_tokens: 0 });

/**
 * One native run cut into the replies Claude Code would see from Claude: text
 * streams, a step ends after its display rows once visible content follows them
 * (rows back to back stay in one step), and the next request, which answers those
 * rows, streams the run on from there. The cut is `replySteps`'s, applied live.
 *
 * A run may also call a Claude Code tool (`call`): a real tool use, which ends its
 * step at once. Claude Code runs it, for as long as it takes, and the request that
 * answers it brings the result back to the waiting run (`answer`). A harness knows
 * nothing of the call: text it was still writing ends with the step, and what it
 * writes to that block afterwards continues in a new one, in the step that follows.
 *
 * The run has one abort signal for its whole life, so the harness below sees one
 * observer: it ends when a request streaming an open step goes away, when no
 * request asks for the next step in time, or when it is cancelled.
 */
export class StepRun {
  readonly scope: string;
  readonly provider: string;
  /** The request that started the run; an identical request is its retry. */
  readonly request: string;
  private readonly controller = new AbortController();
  private readonly blocks = new Map<number, BlockState>();
  private readonly owner = new Map<number, number>();
  private readonly steps: Step[] = [{ blocks: [], rows: [], closed: false, final: false }];
  private readonly attachments = new Set<Attachment>();
  private readonly calls = new Map<string, PendingCall>();
  private called = 0;
  /** Harness blocks a call ended: where each continues, once it does. */
  private readonly moved = new Map<number, number | undefined>();
  private continued = 0;
  private tentative: number | undefined;
  private grace: NodeJS.Timeout | undefined;
  private settle: NodeJS.Timeout | undefined;
  private rowsQuiet: NodeJS.Timeout | undefined;
  private readonly ended = Promise.withResolvers<void>();
  /** Messages Claude Code sends the run while it works; its harness opens this if it can. */
  readonly mailbox = new RunMailbox();
  private result: MessagesResponse | undefined;
  private failure: { error: unknown } | undefined;
  /** The step Claude Code's next request takes up, while the run waits parked. */
  private parkedStep: number | undefined;
  /**
   * Rows opened when their action started whose action has not ended: Claude Code
   * waits on each for its result, so the run asks nothing of it meanwhile.
   */
  private readonly pendingRows = new Set<string>();
  /**
   * Called with a closed step's rows that still run when the run has moved on past
   * them (a background command): their harness answers them now, so what follows shows.
   */
  onOverrun: ((rows: readonly string[]) => void) | undefined;

  constructor(scope: string, provider: string, request: string) {
    this.scope = scope;
    this.provider = provider;
    this.request = request;
    this.mailbox.parker = () => this.park();
  }

  /**
   * The run ended Claude Code's reply as a turn's end and waits on background agents;
   * the next request of its scope resumes it (`resume`), even once it has finished.
   */
  get parked(): boolean {
    return this.parkedStep !== undefined;
  }

  /** The step each request that resumed the run was served, by request: a retry gets it again. */
  private readonly resumes = new Map<string, number>();

  /** The step a request resuming the parked run is served. */
  resume(request: string): number {
    const step = this.parkedStep ?? this.steps.length - 1;
    this.parkedStep = undefined;
    this.resumes.set(request, step);
    this.mailbox.resumed();
    return step;
  }

  /** The step an earlier request that resumed the run was served, when `request` is its retry. */
  resumedAt(request: string): number | undefined {
    return this.resumes.get(request);
  }

  /**
   * Ends the current step as a turn's end while the run goes on: its CLI now waits only
   * on background agents Claude Code runs, and Claude Code wakes its main agent with
   * their notices in a new request, as it would a Claude main agent. A step with rows
   * waits for them to close first; a step Claude Code already runs is not this one.
   */
  private park(): boolean {
    if (this.parked) {
      return true;
    }
    if (this.settled || this.signal.aborted || this.calls.size > 0) {
      return false;
    }
    const step = this.current;
    if (step.closed || step.rows.length) {
      return false;
    }
    this.endOpenBlocks();
    const visible = step.blocks.some((index) => {
      const block = this.blocks.get(index)?.block;
      return block?.type === 'text' && block.text.trim();
    });
    if (!visible) {
      this.ingest([{ type: 'text', text: parkedText }], syntheticBase + this.steps.length);
    }
    clearTimeout(this.grace);
    clearTimeout(this.rowsQuiet);
    this.current.parked = true;
    this.close(this.steps.length - 1);
    this.steps.push({ blocks: [], rows: [], closed: false, final: false });
    this.parkedStep = this.steps.length - 1;
    return true;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get settled(): boolean {
    return this.result !== undefined || this.failure !== undefined;
  }

  /** The run ended with a result, not a failure. */
  get succeeded(): boolean {
    return this.result !== undefined;
  }

  /** Settles once the run has ended, either way. */
  get done(): Promise<void> {
    return this.ended.promise;
  }

  /**
   * A message Claude Code delivered to the run at a tool round: handed to the running
   * CLI, or false when the run can take none (its harness has no way, or its outcome is
   * already fixed), and the message then needs a turn of its own.
   */
  post(text: string): boolean {
    return !this.settled && !this.signal.aborted && this.mailbox.post(text);
  }

  /** A row opened while its action runs: Claude Code holds its tool round until it settles. */
  rowOpened(id: string) {
    this.pendingRows.add(id);
  }

  /** A row's action ended: once none runs, Claude Code must ask for the next step in time. */
  rowSettled(id: string) {
    if (this.pendingRows.delete(id) && !this.pendingRows.size) {
      this.awaitNext();
    }
  }

  /**
   * Lets the harness answer the rows of closed steps that still run: Claude Code holds
   * its next request until each is answered, so nothing after them could reach it.
   */
  private overrun() {
    if (!this.pendingRows.size) {
      return;
    }
    const running = this.steps
      .filter((step) => step.closed)
      .flatMap((step) => step.rows.filter((id) => this.pendingRows.has(id)));
    if (running.length) {
      this.onOverrun?.(running);
    }
  }

  /** The run's content events, from the harness. */
  readonly emit: Emit = (name, value) => {
    if (name === 'content_block_start' && 'content_block' in value) {
      this.started(value.index, value.content_block);
    } else if (name === 'content_block_delta' && 'delta' in value) {
      const index = this.written(value.index, true);
      if (index !== undefined) {
        this.delta(index, value.delta);
      }
    } else if (name === 'content_block_stop' && 'index' in value) {
      const index = this.written(value.index, false);
      if (index !== undefined) {
        this.stopped(index);
      }
    }
  };

  /**
   * The block the harness's block `index` is written to now. A block a call ended
   * continues in a new text block when the harness writes to it again (`opens`);
   * until then it has none.
   */
  private written(index: number, opens: boolean): number | undefined {
    if (!this.moved.has(index)) {
      return index;
    }
    const to = this.moved.get(index);
    if (to !== undefined || !opens) {
      return to;
    }
    const next = continuedBase + this.continued++;
    this.moved.set(index, next);
    this.started(next, { type: 'text', text: '' }, index);
    return next;
  }

  /** Follows the run's outcome; its result closes the last step. */
  track(run: Promise<MessagesResponse>) {
    run.then(
      (result) => this.finish(result),
      (error: unknown) => this.fail(error),
    );
  }

  abort(reason: string) {
    if (!this.settled) {
      const error = new Error(reason);
      this.controller.abort(error);
      this.dropCalls(error);
    }
  }

  /**
   * A Claude Code tool the native run calls: `block` joins the run's reply as a real
   * tool use and ends its step. The promise settles with what Claude Code answered,
   * or rejects when the run ends first.
   */
  call(block: ToolUse): Promise<ToolAnswer> {
    if (this.settled || this.signal.aborted) {
      return Promise.reject(new Error('The native run has ended'));
    }
    const { promise, resolve, reject } = Promise.withResolvers<ToolAnswer>();
    this.calls.set(block.id, { resolve, reject });
    // Claude Code asks for nothing while it runs the tool; that is no stall.
    clearTimeout(this.grace);
    this.endOpenBlocks();
    this.ingest([block], callBase + this.called++);
    return promise;
  }

  /** Ends the blocks the harness still writes: a reply's tool use follows finished text. */
  private endOpenBlocks() {
    for (const [index, state] of this.blocks) {
      if (state.open) {
        this.stopped(index);
        this.moved.set(state.source, undefined);
      }
    }
  }

  /** Claude Code's results for tools the run called; a repeated answer changes nothing. */
  answer(answers: ReadonlyMap<string, ToolAnswer> | undefined) {
    for (const [id, answer] of answers ?? []) {
      const call = this.calls.get(id);
      this.calls.delete(id);
      call?.resolve(answer);
    }
  }

  private dropCalls(error: unknown) {
    clearTimeout(this.settle);
    for (const call of this.calls.values()) {
      call.reject(error);
    }
    this.calls.clear();
  }

  /**
   * Stops the run while no request streams it: between steps, where only the
   * engine's next request would continue it. A run a request is streaming is a
   * newer turn's, and stays.
   */
  abortIfIdle(reason: string) {
    // A parked run waits between turns on purpose.
    if (this.parked) {
      return;
    }
    if (![...this.attachments].some((attachment) => !attachment.done)) {
      this.abort(reason);
    }
  }

  /** The step the rows `ids` belong to, or -1. */
  stepOf(ids: readonly string[]): number {
    if (!ids.length) {
      return -1;
    }
    return this.steps.findIndex((step) => ids.every((id) => step.rows.includes(id)));
  }

  /** Serves step `index` on one request; an identical retry is served the same step. */
  attach(index: number, sink: StepSink): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    if (this.settled && !this.steps[index]?.closed) {
      // A run that ended writes no more: a step it never finished, or never began.
      reject(this.failure?.error ?? new Error('The native run has no such step'));
      return promise;
    }
    const attachment: Attachment = {
      sink,
      step: index,
      id: `msg_${randomUUID()}`,
      done: false,
      resolve,
      reject,
    };
    this.attachments.add(attachment);
    if (index >= this.steps.length - 1) {
      clearTimeout(this.grace);
    }
    sink.signal.addEventListener('abort', () => this.left(attachment), { once: true });
    sink.emit?.('message_start', {
      message: {
        id: attachment.id,
        type: 'message',
        role: 'assistant',
        model: sink.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: zeroUsage(),
      },
    });
    const step = this.steps[index];
    if (step) {
      for (const block of step.blocks) {
        this.replay(attachment, block);
      }
      if (step.closed) {
        this.deliver(attachment);
      }
    }
    return promise;
  }

  /** A request left: while it streamed an open step, the run goes with it. */
  private left(attachment: Attachment) {
    if (attachment.done) {
      return;
    }
    attachment.done = true;
    this.attachments.delete(attachment);
    if (!this.steps[attachment.step]?.closed) {
      this.abort('Claude Code stopped the native run');
    }
    attachment.resolve();
  }

  private get current(): Step {
    const step = this.steps.at(-1);
    if (!step) {
      throw new Error('A native run has no step');
    }
    return step;
  }

  private started(index: number, block: ResponseContentBlock, source = index) {
    clearTimeout(this.rowsQuiet);
    this.blocks.set(index, {
      block: block.type === 'tool_use' ? { ...block, input: {} } : structuredClone(block),
      json: '',
      events: [['content_block_start', { index, content_block: block }]],
      open: true,
      source,
    });
    if (this.current.closed) {
      // Claude Code is running that step's tools; what the run writes meanwhile is the next step's.
      this.steps.push({ blocks: [], rows: [], closed: false, final: false });
    }
    if (block.type !== 'text' || block.text.trim()) {
      // Blank text shows nothing yet; its first visible delta moves the run on.
      this.overrun();
    }
    const current = this.current;
    if (isAnswered(block)) {
      // Blank text between rows is not shown.
      this.tentative = undefined;
      current.rows.push(block.id);
      this.assign(index, this.steps.length - 1);
      if (isToolCallId(block.id)) {
        this.settleCalls(this.steps.length - 1);
      }
    } else if (!current.rows.length) {
      this.assign(index, this.steps.length - 1);
    } else if (block.type === 'text' && !block.text.trim()) {
      // After rows, text starts a step only once it shows something.
      this.tentative = index;
    } else {
      this.cut(index);
    }
  }

  private delta(index: number, delta: Extract<ContentEventBody, { delta: unknown }>['delta']) {
    const state = this.blocks.get(index);
    if (!state) {
      return;
    }
    const event: BlockEvent = ['content_block_delta', { index, delta }];
    state.events.push(event);
    if (delta.type === 'text_delta' && state.block.type === 'text') {
      state.block.text += delta.text;
    } else if (delta.type === 'input_json_delta') {
      state.json += delta.partial_json;
    }
    if (delta.type === 'text_delta' && delta.text.trim()) {
      this.overrun();
    }
    if (index === this.tentative) {
      if (delta.type === 'text_delta' && delta.text.trim()) {
        this.tentative = undefined;
        this.cut(index);
      }
      return;
    }
    this.forward(index, event);
  }

  private stopped(index: number) {
    const state = this.blocks.get(index);
    if (!state) {
      return;
    }
    if (state.block.type === 'tool_use' && state.json) {
      try {
        state.block.input = JSON.parse(state.json);
      } catch {
        // The engine parses the streamed arguments itself; the reply keeps none.
      }
    }
    const event: BlockEvent = ['content_block_stop', { index }];
    state.events.push(event);
    state.open = false;
    if (index === this.tentative) {
      this.tentative = undefined;
      return;
    }
    this.forward(index, event);
    if (isDisplayRow(state.block)) {
      this.quietAfterRows();
    }
  }

  /** Ends the current step once the run stays quiet after its rows (`rowSettleMs`). */
  private quietAfterRows() {
    clearTimeout(this.rowsQuiet);
    this.rowsQuiet = setTimeout(() => {
      const step = this.current;
      if (this.settled || step.closed || !step.rows.length || this.calls.size > 0) {
        return;
      }
      if ([...this.blocks.values()].some((state) => state.open)) {
        return;
      }
      this.close(this.steps.length - 1);
      this.steps.push({ blocks: [], rows: [], closed: false, final: false });
      this.awaitNext();
    }, rowSettleMs);
    this.rowsQuiet.unref();
  }

  /**
   * Ends step `index` once no further call joins it: Claude Code can only run a finished
   * reply. Rows still running there are let go, since one may itself wait on the call
   * (agy's `ask_question` waits for Claude Code's AskUserQuestion).
   */
  private settleCalls(index: number) {
    clearTimeout(this.settle);
    this.settle = setTimeout(() => {
      this.close(index);
      this.overrun();
    }, callSettleMs);
    this.settle.unref();
  }

  /** Ends the current step after its rows; `index` opens the next. */
  private cut(index: number) {
    this.close(this.steps.length - 1);
    this.steps.push({ blocks: [], rows: [], closed: false, final: false });
    this.assign(index, this.steps.length - 1);
    this.overrun();
    this.awaitNext();
  }

  /** The step just opened must be asked for in time, or the run stops. */
  private awaitNext() {
    // While Claude Code runs a tool the run called, or waits on a row whose action still
    // runs, it asks for nothing; that is no stall.
    const waiting = this.settled || this.calls.size > 0 || this.pendingRows.size > 0 || this.parked;
    if (!waiting && ![...this.attachments].some((a) => a.step === this.steps.length - 1)) {
      clearTimeout(this.grace);
      this.grace = setTimeout(() => this.abort('No request continued the native run'), graceMs);
      this.grace.unref();
    }
  }

  private close(index: number) {
    const step = this.steps[index];
    if (!step || step.closed) {
      return;
    }
    step.closed = true;
    for (const attachment of this.attachments) {
      if (attachment.step === index) {
        this.deliver(attachment);
      }
    }
  }

  private assign(index: number, step: number) {
    this.steps[step]?.blocks.push(index);
    this.owner.set(index, step);
    for (const attachment of this.attachments) {
      if (attachment.step === step) {
        this.replay(attachment, index);
      }
    }
  }

  private forward(index: number, [name, value]: BlockEvent) {
    const step = this.owner.get(index);
    for (const attachment of this.attachments) {
      if (attachment.step === step && !attachment.done) {
        attachment.sink.emit?.(name, { ...value, index: this.local(index) } as ContentEventBody);
      }
    }
  }

  private replay(attachment: Attachment, index: number) {
    for (const event of this.blocks.get(index)?.events ?? []) {
      attachment.sink.emit?.(event[0], {
        ...event[1],
        index: this.local(index),
      } as ContentEventBody);
    }
  }

  /** A block's index within its own step's reply. */
  private local(index: number): number {
    const step = this.steps[this.owner.get(index) ?? -1];
    return step ? step.blocks.indexOf(index) : 0;
  }

  private reply(attachment: Attachment, step: Step): MessagesResponse {
    const content = step.blocks.flatMap((index) => {
      const block = this.blocks.get(index)?.block;
      return block ? [structuredClone(block)] : [];
    });
    const result = step.final ? this.result : undefined;
    return {
      id: attachment.id,
      type: 'message',
      role: 'assistant',
      model: result?.model ?? attachment.sink.model,
      content,
      stop_reason: step.final || step.parked ? 'end_turn' : 'tool_use',
      stop_sequence: null,
      // Only the last step reports the turn: a step's own count would add up K times,
      // and a context count between steps could start a compaction mid-run.
      usage: result ? structuredClone(result.usage) : zeroUsage(),
      ...(result?.multi_usage ? { multi_usage: structuredClone(result.multi_usage) } : {}),
      ...(result?.multi_plan ? { multi_plan: result.multi_plan } : {}),
    };
  }

  private deliver(attachment: Attachment) {
    const step = this.steps[attachment.step];
    if (attachment.done || !step?.closed) {
      return;
    }
    attachment.done = true;
    this.attachments.delete(attachment);
    attachment.sink.deliver(this.reply(attachment, step), step.final).then(
      () => attachment.resolve(),
      (error: unknown) => attachment.reject(error),
    );
  }

  private finish(result: MessagesResponse) {
    clearTimeout(this.grace);
    clearTimeout(this.rowsQuiet);
    this.mailbox.close();
    this.dropCalls(new Error('The native run ended before its tool call was answered'));
    if (!this.blocks.size) {
      // A harness that answered without streaming its content (a cached reply).
      this.ingest(result.content);
    }
    this.tentative = undefined;
    this.result = result;
    // A step closed after its rows leaves the next one empty until the run writes more.
    if (this.current.rows.length || !this.current.blocks.length) {
      // The turn's last message must say something; this opens the last step.
      this.ingest([{ type: 'text', text: followUpFallback }], syntheticBase + this.steps.length);
    }
    this.current.final = true;
    this.close(this.steps.length - 1);
    this.ended.resolve();
  }

  private ingest(content: readonly ResponseContentBlock[], base = 0) {
    content.forEach((block, offset) => {
      const index = base + offset;
      this.emit('content_block_start', { index, content_block: emptied(block) });
      if (block.type === 'text') {
        this.emit('content_block_delta', {
          index,
          delta: { type: 'text_delta', text: block.text },
        });
      } else if (block.type === 'tool_use') {
        this.emit('content_block_delta', {
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
        });
      }
      this.emit('content_block_stop', { index });
    });
  }

  private fail(error: unknown) {
    clearTimeout(this.grace);
    clearTimeout(this.rowsQuiet);
    this.mailbox.close();
    this.dropCalls(error);
    this.failure = { error };
    this.ended.resolve();
    for (const attachment of [...this.attachments]) {
      if (!this.steps[attachment.step]?.closed) {
        attachment.done = true;
        this.attachments.delete(attachment);
        attachment.reject(error);
      }
    }
  }
}

/** A block as its start event carries it, before its deltas. */
function emptied(block: ResponseContentBlock): ResponseContentBlock {
  if (block.type === 'text') {
    return { type: 'text', text: '' };
  }
  return block.type === 'tool_use' ? { ...block, input: {} } : block;
}

/** The session of a `[session, agent]` scope. */
function sessionOf(scope: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(scope);
    return Array.isArray(parsed) ? String(parsed[0]) : undefined;
  } catch {
    return undefined;
  }
}

/** The newest native run of each session and worker. */
export class StepRuns {
  private readonly runs = new Map<string, StepRun>();

  /** A new run for the scope; a run it still holds is stopped, never resumed by another. */
  start(scope: string, provider: string, request: string): StepRun {
    this.runs.get(scope)?.abort('A new request replaced the native run');
    this.runs.delete(scope);
    const run = new StepRun(scope, provider, request);
    setBounded(this.runs, scope, run, maximumRuns, 'lru');
    return run;
  }

  current(scope: string): StepRun | undefined {
    return this.runs.get(scope);
  }

  /**
   * The run and step that follow the step whose rows `ids` answer, for its own
   * scope and provider only; undefined when no run here wrote them.
   */
  continuation(
    scope: string,
    provider: string,
    ids: readonly string[],
  ): { run: StepRun; step: number } | undefined {
    for (const run of this.runs.values()) {
      const step = run.stepOf(ids);
      if (step < 0) {
        continue;
      }
      if (run.scope !== scope || run.provider !== provider) {
        throw new FollowUpRefused(refusedFollowUp);
      }
      return { run, step: step + 1 };
    }
    return undefined;
  }

  /** Stops the scope's run between steps; the mod asks at the end of each harness turn. */
  cancel(scope: string) {
    this.runs.get(scope)?.abortIfIdle('The Claude Code turn ended');
  }

  forgetSession(session: string) {
    for (const [scope, run] of this.runs) {
      if (sessionOf(scope) === session) {
        run.abort('The Claude Code session ended');
        this.runs.delete(scope);
      }
    }
  }
}
