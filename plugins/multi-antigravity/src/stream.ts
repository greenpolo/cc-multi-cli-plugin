import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs'; // STEER-TRACE
import { appendFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { TOOLS_RUN, TOOLS_RUN_FILE, TOOLS_URL } from '../../multi-core/src/kit/harness.ts';
import {
  atomicWriteFile,
  executableInvocation,
  resolveExecutable,
  terminateProcessTree,
} from '../../multi-core/src/kit/util.ts';
import {
  AntigravityCliError,
  type AntigravityResult,
  type AntigravityRunResult,
  type AntigravityStreamEvent,
  antigravityEnvironment,
  decodeAntigravityLine,
  matchesConversation,
} from './cli.ts';
import { takeInbox } from './inbox.ts';

/** Per-line and retained-stderr bound, as for a one-shot run. */
const maxLineBytes = 8 * 1024 * 1024;
/** How long a closed agy gets to save its conversation before it is killed. */
const closeGraceMs = 3000;
/** The longest a replacement waits for the agy it replaces to exit. */
const exitWaitMs = 20_000;
/** An agy nobody has typed into for this long is closed; the next turn reopens it. */
const antigravityIdleMs = 10 * 60 * 1000;

/** What agy is started with. Any change starts a new agy on the same conversation. */
export interface AntigravityProcessSpec {
  cwd: string;
  model?: string;
  effort?: 'low' | 'medium' | 'high';
  agent?: string;
  /** Resume this conversation; without it agy starts a new one in a new project. */
  conversation?: string;
  /**
   * The gateway's tool bridge, when Claude Code offers this conversation its tools: the
   * relay agy starts once reaches it, for whichever run `runFile` names at the time.
   */
  toolsUrl?: string;
}

/** The rules Multi's hook enforces for the turn agy is running now. */
export interface AntigravityTurnPolicy {
  denied: string[];
  allowed: string[] | null;
  readShell: string[] | null;
  /** Plan only: the one folder agy may write in, its own plan artifacts (`brain`). */
  planWrites?: string | null;
}

type InitEvent = Extract<AntigravityStreamEvent, { event: 'init' }>;

type ActiveTurn = {
  onEvent?: (event: AntigravityStreamEvent) => void;
  initDelivered: boolean;
  signal: AbortSignal;
  onAbort: () => void;
  resolve: (value: AntigravityRunResult) => void;
  reject: (error: unknown) => void;
};

/**
 * One agy kept running for one conversation, in its stream-json input mode: each turn is
 * one line on its input and ends with agy's `result`. Slash commands such as `/plan` and
 * `/compact` reach agy on any turn this way, which `-p --conversation` does not allow.
 *
 * Multi's hook reads the running turn's rules from `policyFile`, rewritten before each
 * turn, so a permission change needs no restart. Stopping a turn stops agy: it has no
 * cancel message, and the next turn resumes the conversation in a new agy.
 */
export class AntigravityProcess {
  readonly spec: AntigravityProcessSpec;
  readonly identity: string;
  conversationId: string | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly policyFile: string;
  private readonly runFile: string;
  /** Messages for the running turn, which Multi's PreInvocation hook hands to agy's model. */
  private readonly inboxFile: string;
  private inboxWrites: Promise<void> = Promise.resolve();
  private readonly child: ChildProcess;
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private stderr = '';
  private init: InitEvent | undefined;
  private turn: ActiveTurn | undefined;
  private ended = false;
  private failure: AntigravityCliError | undefined;
  /** A turn being set up (its policy written) or running. */
  private starting = false;
  private closing = false;
  readonly exited: Promise<void>;

  constructor(
    spec: AntigravityProcessSpec,
    options: {
      identity: string;
      policyFile: string;
      platform?: NodeJS.Platform;
      executable?: string;
      env?: NodeJS.ProcessEnv;
    },
  ) {
    this.spec = spec;
    this.identity = options.identity;
    this.conversationId = spec.conversation;
    this.platform = options.platform ?? process.platform;
    this.policyFile = options.policyFile;
    this.runFile = runFileOf(options.policyFile);
    this.inboxFile = inboxFileOf(options.policyFile);
    const env = antigravityEnvironment({
      ...options.env,
      MULTI_ANTIGRAVITY_POLICY: options.policyFile,
      MULTI_ANTIGRAVITY_INBOX: this.inboxFile,
      ...(spec.toolsUrl ? { [TOOLS_URL]: spec.toolsUrl, [TOOLS_RUN_FILE]: this.runFile } : {}),
    });
    delete env[TOOLS_RUN];
    const invocation = executableInvocation(
      resolveExecutable('agy', {
        platform: this.platform,
        env,
        configuredPath: options.executable,
      }),
      streamArguments(spec),
      this.platform,
      env,
    );
    // An argument list and no shell: a shell such as Git Bash rewrites `/plan` into a path.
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
      // A process that never started emits `error` and may never emit `close`.
      this.child.once('error', (error) => {
        this.fail(
          new AntigravityCliError(`agy failed to start: ${error.message}`, 'spawn', {
            systemCode: systemCode(error),
          }),
        );
        if (this.child.pid === undefined) {
          this.ended = true;
          resolve();
        }
      });
      // A command agy started can hold its output pipes open after agy is gone; once Multi
      // has stopped or closed agy, nothing more is read from them.
      this.child.once('exit', () => {
        if (this.failure || this.closing) {
          this.child.stdout?.destroy();
          this.child.stderr?.destroy();
        }
      });
      this.child.once('close', (exitCode, signal) => {
        this.ended = true;
        // A last line agy wrote without a newline still counts, a terminal result above all.
        this.buffer += this.decoder.end();
        if (this.buffer.trim() && !this.failure) {
          this.line(this.buffer);
        }
        this.buffer = '';
        // A failure already ended its turn; any turn still open saw agy exit mid-turn.
        this.finishTurn(
          new AntigravityCliError(
            'Antigravity exited without a terminal result',
            'no_terminal_result',
            {
              exitCode,
              signal,
              stderr: this.stderr,
            },
          ),
        );
        resolve();
      });
    });
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      stream?.on('error', (error: Error) => {
        // Once agy is closing, a broken pipe is expected; before that agy is gone.
        if (!this.closing) {
          this.fail(
            new AntigravityCliError(`agy pipe failed: ${error.message}`, 'no_terminal_result'),
          );
        }
      });
    }
    this.child.stdout?.on('data', (chunk: Buffer) => this.consume(chunk));
    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.stderr = `${this.stderr}${chunk.toString('utf8')}`.slice(-maxLineBytes);
    });
  }

  /** Alive and able to take a turn. */
  get alive() {
    return !this.ended && !this.failure;
  }

  get busy() {
    return this.starting || this.turn !== undefined;
  }

  /**
   * Runs one turn: `text` goes to agy exactly as given, so `/plan …` or `/compact …`
   * work as they do when typed. `policy` is in force for every tool call of the turn.
   */
  async run(options: {
    text: string;
    policy: AntigravityTurnPolicy;
    signal: AbortSignal;
    onEvent?: (event: AntigravityStreamEvent) => void;
    /** The tool bridge's token for this run; without one the relay offers nothing. */
    toolRun?: string;
  }): Promise<AntigravityRunResult> {
    if (this.busy) {
      throw new AntigravityCliError('Antigravity is already running a turn', 'parse');
    }
    options.signal.throwIfAborted();
    this.starting = true;
    try {
      await writePolicy(this.policyFile, options.policy, this.platform);
      if (this.spec.toolsUrl) {
        await writeRun(this.runFile, options.toolRun, this.platform);
      }
    } finally {
      this.starting = false;
    }
    // Stopped while the policy was written: the turn never reaches agy.
    options.signal.throwIfAborted();
    if (!this.alive) {
      throw (
        this.failure ??
        new AntigravityCliError('Antigravity exited between turns', 'no_terminal_result')
      );
    }
    return new Promise<AntigravityRunResult>((resolve, reject) => {
      const turn: ActiveTurn = {
        onEvent: options.onEvent,
        initDelivered: false,
        signal: options.signal,
        onAbort: () => this.abort(),
        resolve,
        reject,
      };
      this.turn = turn;
      // Each turn reports only what agy wrote to stderr during it.
      this.stderr = '';
      options.signal.addEventListener('abort', turn.onAbort, { once: true });
      // agy announces itself once per process; each later turn hears that announcement too.
      if (this.init) {
        this.deliver(this.init);
      }
      const line = JSON.stringify({ event: 'user', message: { content: options.text } });
      this.child.stdin?.write(`${line}\n`);
    });
  }

  /**
   * A message for the running turn, from the main agent that started it. agy reads no
   * input while a turn runs, so Multi's hook gives it to agy's model as a user message
   * before the model's next call (agy's own `PreInvocation` hook, `injectSteps`).
   */
  post(text: string) {
    if (process.env.MULTI_STEER_TRACE) {
      appendFileSync(
        process.env.MULTI_STEER_TRACE ?? '',
        `${JSON.stringify({ t: Date.now(), pid: process.pid, at: 'agy.post', file: this.inboxFile })}\n`,
      );
    } // STEER-TRACE
    this.inboxWrites = this.inboxWrites
      .then(() => appendFile(this.inboxFile, `${JSON.stringify(text)}\n`, { mode: 0o600 }))
      .catch(() => {
        // An inbox that cannot be written leaves the message to `takeInbox`'s caller unread.
      });
  }

  /**
   * The messages the hook never handed over, because the turn ended before agy's model
   * was called again. Taking them stops the hook from also delivering them.
   */
  async takeInbox(): Promise<string[]> {
    await this.inboxWrites;
    const left = await takeInbox(this.inboxFile);
    if (process.env.MULTI_STEER_TRACE) {
      appendFileSync(
        process.env.MULTI_STEER_TRACE ?? '',
        `${JSON.stringify({ t: Date.now(), pid: process.pid, at: 'agy.leftover', count: left.length })}\n`,
      );
    } // STEER-TRACE
    return left;
  }

  /** Ends agy's input so it saves and exits; a stuck agy is killed after a grace period. */
  async close() {
    this.closing = true;
    if (!this.ended) {
      this.child.stdin?.end();
      const timer = setTimeout(() => this.kill('SIGKILL'), closeGraceMs);
      await this.settled();
      clearTimeout(timer);
    }
    await Promise.all(
      [this.policyFile, this.runFile, this.inboxFile].map((file) =>
        rm(file, { force: true }).catch(() => {
          // A leftover file is inert: no agy reads it once its process is gone.
        }),
      ),
    );
  }

  /**
   * Waits for agy to exit, but not forever: a forced stop of agy's process tree on Windows
   * took about 12 seconds in the lab (agy 1.5.22), and a stuck one must not hold the
   * conversation's next turn.
   */
  private async settled() {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.exited,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, exitWaitMs);
      }),
    ]);
    clearTimeout(timer);
  }

  private abort() {
    this.fail(
      new AntigravityCliError(
        'Antigravity was canceled before a terminal result was received',
        'aborted',
      ),
    );
  }

  private fail(error: AntigravityCliError) {
    if (this.failure) {
      return;
    }
    this.failure = error;
    this.finishTurn(error);
    // Windows has no interrupt for a hidden console process: a polite taskkill does
    // nothing, so agy is stopped at once rather than left running the stopped turn.
    if (this.platform === 'win32') {
      this.kill('SIGKILL');
      return;
    }
    this.kill('SIGINT');
    const escalate = setTimeout(() => this.kill('SIGKILL'), closeGraceMs);
    void this.exited.then(() => clearTimeout(escalate));
  }

  private kill(signal: NodeJS.Signals) {
    const { pid } = this.child;
    if (!pid || this.ended) {
      return;
    }
    terminateProcessTree(pid, { platform: this.platform, signal });
    // taskkill lists every process before it acts, which took about 13 seconds on a busy
    // lab PC, while agy kept calling the model. agy itself is ended at once; taskkill,
    // started first, still takes the commands it ran.
    if (this.platform === 'win32' && signal === 'SIGKILL') {
      this.child.kill('SIGKILL');
    }
  }

  private consume(chunk: Buffer) {
    this.buffer += this.decoder.write(chunk);
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0 && !this.failure) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length > maxLineBytes) {
        this.overflow();
        return;
      }
      this.line(line);
      newline = this.buffer.indexOf('\n');
    }
    // Only one unfinished line is ever kept, so a long healthy session is bounded per line.
    if (this.buffer.length > maxLineBytes) {
      this.overflow();
    }
  }

  private overflow() {
    this.fail(
      new AntigravityCliError('Antigravity stdout line exceeded its safety limit', 'output_limit'),
    );
  }

  private line(line: string) {
    let event: AntigravityStreamEvent | undefined;
    try {
      event = decodeAntigravityLine(line);
    } catch (error) {
      this.fail(
        error instanceof AntigravityCliError
          ? error
          : new AntigravityCliError(String(error), 'parse'),
      );
      return;
    }
    if (!event) {
      return;
    }
    if (event.event === 'init') {
      this.onInit(event);
    } else if (event.event === 'step_update') {
      this.onStep(event);
    } else {
      this.onResult(event.result);
    }
  }

  private onInit(event: InitEvent) {
    if (this.conversationId !== undefined && event.conversation_id !== this.conversationId) {
      this.fail(new AntigravityCliError('agy switched conversations mid-process', 'parse'));
      return;
    }
    this.conversationId = event.conversation_id;
    this.init = event;
    this.deliver(event);
  }

  private onStep(event: Extract<AntigravityStreamEvent, { event: 'step_update' }>) {
    if (!matchesConversation(event.step_update, this.conversationId)) {
      this.fail(new AntigravityCliError('Invalid agy step_update event', 'parse'));
      return;
    }
    this.deliver(event);
  }

  private onResult(result: AntigravityResult) {
    if (this.conversationId !== undefined && result.conversation_id !== this.conversationId) {
      this.fail(new AntigravityCliError('Invalid agy result event', 'parse'));
      return;
    }
    this.conversationId = result.conversation_id;
    this.deliver({ event: 'result', result });
    const turn = this.turn;
    if (!turn) {
      // A result nobody asked for means agy's turns and Multi's are out of step.
      this.fail(new AntigravityCliError('agy reported a result outside a turn', 'parse'));
      return;
    }
    this.release(turn);
    turn.resolve({
      result,
      exitCode: null,
      signal: null,
      stderr: this.stderr,
    });
  }

  private deliver(event: AntigravityStreamEvent) {
    const turn = this.turn;
    if (!turn) {
      return;
    }
    if (event.event === 'init') {
      if (turn.initDelivered) {
        return;
      }
      turn.initDelivered = true;
    }
    try {
      turn.onEvent?.(event);
    } catch (error) {
      this.fail(
        new AntigravityCliError(`Antigravity event handler failed: ${String(error)}`, 'parse'),
      );
    }
  }

  private finishTurn(error: AntigravityCliError) {
    const turn = this.turn;
    if (!turn) {
      return;
    }
    this.release(turn);
    turn.reject(error);
  }

  private release(turn: ActiveTurn) {
    turn.signal.removeEventListener('abort', turn.onAbort);
    this.turn = undefined;
  }
}

function runFileOf(policyFile: string): string {
  return policyFile.replace(/\.json$/, '.run');
}

function inboxFileOf(policyFile: string): string {
  return policyFile.replace(/\.json$/, '.inbox');
}

async function writeRun(file: string, run: string | undefined, platform: NodeJS.Platform) {
  await mkdir(path.dirname(file), { recursive: true });
  await atomicWriteFile(file, run ?? '', { mode: 0o600, platform });
}

function systemCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

function streamArguments(spec: AntigravityProcessSpec): string[] {
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (spec.model) {
    args.push('--model', spec.model);
  }
  if (spec.effort) {
    args.push('--effort', spec.effort);
  }
  if (spec.conversation) {
    args.push('--conversation', spec.conversation);
  } else {
    args.push('--new-project');
  }
  if (spec.agent) {
    args.push('--agent', spec.agent);
  }
  args.push('--add-dir', spec.cwd);
  // Native Ask/Deny config is bypassed on purpose: headless Ask is a denial and nobody
  // using this gateway maintains native config. Claude's rules and Multi's own pre-tool
  // hook are the only enforcement that matters.
  args.push('--dangerously-skip-permissions');
  return args;
}

async function writePolicy(file: string, policy: AntigravityTurnPolicy, platform: NodeJS.Platform) {
  await mkdir(path.dirname(file), { recursive: true });
  // Serialized as the hook's decision reads them.
  const record = {
    deny: JSON.stringify(policy.denied),
    ...(policy.allowed ? { allow: JSON.stringify(policy.allowed) } : {}),
    ...(policy.readShell ? { readShell: JSON.stringify(policy.readShell) } : {}),
    ...(policy.planWrites ? { planWrites: policy.planWrites } : {}),
  };
  await atomicWriteFile(file, `${JSON.stringify(record)}\n`, { mode: 0o600, platform });
}

/**
 * The agy processes of one gateway, one per conversation. A turn reuses its
 * conversation's agy while what agy was started with still fits, and otherwise replaces
 * it with one that resumes the same conversation.
 */
export class AntigravityProcesses {
  private readonly processes = new Map<string, AntigravityProcess>();
  private readonly idle = new Map<string, NodeJS.Timeout>();
  /** An agy on its way out, which a replacement on the same conversation waits for. */
  private readonly closing = new Map<string, Promise<void>>();
  private readonly policyDirectory: string;
  private readonly platform: NodeJS.Platform;
  private readonly idleMs: number;
  private closed = false;

  constructor(options: { policyDirectory: string; platform: NodeJS.Platform; idleMs?: number }) {
    this.policyDirectory = options.policyDirectory;
    this.platform = options.platform;
    this.idleMs = options.idleMs ?? antigravityIdleMs;
  }

  /** The conversation's agy, started or restarted as `spec` requires. */
  async acquire(
    identity: string,
    spec: AntigravityProcessSpec,
    signal: AbortSignal,
    toolRun?: string,
  ): Promise<AntigravityProcess> {
    if (this.closed) {
      throw new AntigravityCliError('Antigravity processes are closed', 'spawn');
    }
    clearTimeout(this.idle.get(identity));
    this.idle.delete(identity);
    const current = this.processes.get(identity);
    if (current && fits(current, spec)) {
      return current;
    }
    if (current) {
      this.retire(current);
    }
    // Never two agy processes on one conversation: the old one saves and exits first.
    await this.closing.get(identity);
    // Closed or stopped while the old agy exited: nothing new is started.
    signal.throwIfAborted();
    if (this.closed) {
      throw new AntigravityCliError('Antigravity processes are closed', 'spawn');
    }
    const policyFile = path.join(this.policyDirectory, `${randomUUID()}.json`);
    // agy may list its MCP tools as it starts, before the first turn is sent.
    if (spec.toolsUrl) {
      await writeRun(runFileOf(policyFile), toolRun, this.platform);
    }
    const started = new AntigravityProcess(spec, {
      identity,
      policyFile,
      platform: this.platform,
    });
    this.processes.set(identity, started);
    return started;
  }

  /** After a turn: a dead agy is dropped, a live one is closed once it has been idle long enough. */
  release(agy: AntigravityProcess, { failed = false }: { failed?: boolean } = {}) {
    const { identity } = agy;
    if (this.processes.get(identity) !== agy) {
      return;
    }
    clearTimeout(this.idle.get(identity));
    // A turn agy itself reported as failed is not trusted to the next one.
    if (failed || this.closed || !agy.alive) {
      this.retire(agy);
      return;
    }
    const timer = setTimeout(() => {
      if (this.processes.get(identity) === agy && !agy.busy) {
        this.idle.delete(identity);
        this.retire(agy);
      }
    }, this.idleMs);
    timer.unref();
    this.idle.set(identity, timer);
  }

  private retire(agy: AntigravityProcess) {
    const { identity } = agy;
    this.processes.delete(identity);
    clearTimeout(this.idle.get(identity));
    this.idle.delete(identity);
    const previous = this.closing.get(identity);
    const closed = Promise.all([previous, agy.close()])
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
    for (const timer of this.idle.values()) {
      clearTimeout(timer);
    }
    this.idle.clear();
    const all = [...this.processes.values()];
    this.processes.clear();
    await Promise.allSettled([...all.map((agy) => agy.close()), ...this.closing.values()]);
  }
}

/** A running agy fits a turn when it was started the same way, on the turn's conversation. */
function fits(agy: AntigravityProcess, spec: AntigravityProcessSpec) {
  const started = agy.spec;
  return (
    agy.alive &&
    !agy.busy &&
    started.cwd === spec.cwd &&
    started.model === spec.model &&
    started.effort === spec.effort &&
    started.agent === spec.agent &&
    agy.conversationId === spec.conversation &&
    // A turn offered no tools (a compaction summary) runs in an agy that has the relay.
    (spec.toolsUrl === undefined || started.toolsUrl === spec.toolsUrl)
  );
}
