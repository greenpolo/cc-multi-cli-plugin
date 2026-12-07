import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * A running agy turn's calls to Claude Code: agy's own question box and timers are carried
 * out by Claude Code's (AskUserQuestion, ScheduleWakeup, CronCreate), so the person answers
 * in Claude's own question box and Claude Code holds the timer. agy's hooks write a call
 * here and wait for its answer (`question-hook.ts`, `permission-hook.ts`); the harness
 * hands each call to Claude Code for the turn that runs (`serveClaudeCalls`) and writes the
 * answer back. Kept free of other imports: the hooks run on agy's tool calls.
 *
 * A file appears whole (written beside it, then renamed in), and the server claims each
 * call by renaming it away, so no call runs twice.
 */

const callSuffix = '.call';
const answerSuffix = '.answer';
const pollMs = 200;
/** Names the Claude Code tools the running turn can call; absent between turns. */
const servingFile = 'serving.json';

export type ClaudeCall = { tool: string; input: Record<string, unknown> };
export type ClaudeAnswer = { text: string; isError: boolean };

async function writeWhole(file: string, value: unknown) {
  const partial = `${file}.${randomUUID()}.partial`;
  await writeFile(partial, JSON.stringify(value), { mode: 0o600 });
  await rename(partial, file);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The Claude Code tools the running turn can call: none when no turn serves calls. */
export async function servedTools(folder: string): Promise<string[]> {
  try {
    const value: unknown = JSON.parse(await readFile(path.join(folder, servingFile), 'utf8'));
    return Array.isArray(value) ? value.filter((name) => typeof name === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Asks the harness to make `call` in Claude Code and waits for its answer, at most
 * `timeoutMs`. Undefined when no answer came: no harness serves this folder (a turn
 * without Claude Code's tools), or the turn ended first.
 */
export async function requestClaudeCall(
  folder: string,
  call: ClaudeCall,
  timeoutMs: number,
): Promise<ClaudeAnswer | undefined> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const id = `${Date.now().toString().padStart(15, '0')}-${randomUUID()}`;
  const answerFile = path.join(folder, `${id}${answerSuffix}`);
  await writeWhole(path.join(folder, `${id}${callSuffix}`), call);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value: unknown = JSON.parse(await readFile(answerFile, 'utf8'));
      await rm(answerFile, { force: true });
      return value && typeof value === 'object' && 'text' in value
        ? {
            text: String(value.text),
            isError: 'isError' in value && value.isError === true,
          }
        : undefined;
    } catch {
      await sleep(pollMs);
    }
  }
  // Unclaimed, the call must not run later: Claude Code would act on a call agy gave up on.
  await rm(path.join(folder, `${id}${callSuffix}`), { force: true }).catch(() => undefined);
  return undefined;
}

/**
 * Serves the calls agy's hooks make while one turn runs, until `signal` aborts: each goes
 * to `call` (Claude Code), and its answer is written back. A call Claude Code refuses or
 * cannot take is answered as an error, so the hook stops waiting.
 */
export async function serveClaudeCalls(
  folder: string,
  tools: readonly string[],
  call: (request: ClaudeCall) => Promise<ClaudeAnswer>,
  signal: AbortSignal,
): Promise<void> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeWhole(path.join(folder, servingFile), tools);
  try {
    await serve(folder, call, signal);
  } finally {
    await rm(path.join(folder, servingFile), { force: true }).catch(() => undefined);
  }
}

async function serve(
  folder: string,
  call: (request: ClaudeCall) => Promise<ClaudeAnswer>,
  signal: AbortSignal,
) {
  const running = new Set<Promise<void>>();
  while (!signal.aborted) {
    let names: string[] = [];
    try {
      names = (await readdir(folder)).filter((name) => name.endsWith(callSuffix)).sort();
    } catch {
      // The folder went with agy: nothing more to serve.
      return;
    }
    for (const name of names) {
      const id = name.slice(0, -callSuffix.length);
      const claimed = path.join(folder, `${id}.serving`);
      try {
        await rename(path.join(folder, name), claimed);
      } catch {
        // Claimed by another server, or withdrawn by its hook.
        continue;
      }
      const task = answerCall(folder, id, claimed, call).finally(() => running.delete(task));
      running.add(task);
    }
    await sleep(pollMs);
  }
  await Promise.allSettled(running);
}

async function answerCall(
  folder: string,
  id: string,
  claimed: string,
  call: (request: ClaudeCall) => Promise<ClaudeAnswer>,
) {
  let answer: ClaudeAnswer;
  try {
    const value: unknown = JSON.parse(await readFile(claimed, 'utf8'));
    if (!isCall(value)) {
      throw new Error('Invalid call');
    }
    answer = await call(value);
  } catch (error) {
    answer = { text: error instanceof Error ? error.message : String(error), isError: true };
  }
  await rm(claimed, { force: true }).catch(() => undefined);
  await writeWhole(path.join(folder, `${id}${answerSuffix}`), answer).catch(() => undefined);
}

function isCall(value: unknown): value is ClaudeCall {
  return (
    value !== null &&
    typeof value === 'object' &&
    'tool' in value &&
    typeof value.tool === 'string' &&
    'input' in value &&
    value.input !== null &&
    typeof value.input === 'object'
  );
}
