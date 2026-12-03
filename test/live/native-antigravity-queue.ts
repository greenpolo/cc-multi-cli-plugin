// Live check of agy itself, no Multi: does a user line written to a running stream-json
// agy reach the turn it is running? One agy turn per mode, on the worker default model's
// low variant: agy waits with its own wait tool six times, and after its first step a
// second line tells it to stop. `--settings` mode starts agy with queuedMessages
// "send-immediately"; `plain` starts it without; `hook` writes no line but drops the
// message in the inbox Multi's PreInvocation hook reads (installed from this checkout, as
// every Multi run does), to check that hook alone. A turn that stops early read the
// message mid-turn; one that waits six times and then answers in a second turn queued it.
//
// Usage: node test/live/native-antigravity-queue.ts [hook|immediate|plain ...]

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { antigravityEnvironment } from '../../plugins/multi-antigravity/src/cli.ts';
import { ensureAntigravityHooks } from '../../plugins/multi-antigravity/src/hooks.ts';
import {
  antigravityDefaultWorkerModel,
  discoverAntigravityModels,
} from '../../plugins/multi-antigravity/src/models.ts';
import {
  executableInvocation,
  resolveExecutable,
} from '../../plugins/multi-core/src/gateway/util/executable.ts';
import { terminateProcessTree } from '../../plugins/multi-core/src/gateway/util/process-tree.ts';

const modes = process.argv.slice(2).length ? process.argv.slice(2) : ['hook', 'immediate'];
await ensureAntigravityHooks();
const models = await discoverAntigravityModels();
const defaultId = antigravityDefaultWorkerModel(models.map(({ id }) => id));
assert(defaultId, 'agy advertises no Gemini model');
const lowId = `${defaultId.replace(/-(low|medium|high|xhigh|max)$/, '')}-low`;
const model = models.some((candidate) => candidate.id === lowId) ? lowId : defaultId;
const root = await mkdtemp(path.join(os.tmpdir(), 'agy-queue-'));
console.log(`Model: ${model}\nArtifacts: ${root}`);

const task =
  'Call your wait_5_seconds tool six times, one call at a time, waiting for each to finish before the next. Do not run shell commands. After the last one, reply with DONE and the number of waits you did. If you receive any new instruction while working, follow it instead.';
const steer =
  'Change of plan: stop waiting now. Reply with exactly PINEAPPLE followed by how many waits you did.';

async function probe(mode: string) {
  const cwd = await mkdtemp(path.join(root, `${mode}-`));
  const args = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--model',
    model,
    '--new-project',
    '--add-dir',
    cwd,
    ...(mode === 'immediate'
      ? ['--settings', JSON.stringify({ queuedMessages: 'send-immediately' })]
      : []),
  ];
  const inbox = path.join(cwd, 'turn.inbox');
  const env = antigravityEnvironment(mode === 'hook' ? { MULTI_ANTIGRAVITY_INBOX: inbox } : {});
  const invocation = executableInvocation(
    resolveExecutable('agy', { env }),
    args,
    process.platform,
    env,
  );
  const child = spawn(invocation.command, invocation.args, {
    ...invocation.options,
    cwd,
    env,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const started = Date.now();
  const lines: { at: number; line: string }[] = [];
  const send = (content: string) =>
    child.stdin.write(`${JSON.stringify({ event: 'user', message: { content } })}\n`);
  let pending = '';
  let sentAt: number | undefined;
  const results: { at: number; text: string }[] = [];
  const onLine = (line: string) => {
    const at = Date.now() - started;
    lines.push({ at, line });
    if (sentAt === undefined && line.includes('step_update')) {
      sentAt = -1;
      setTimeout(() => {
        if (mode === 'hook') {
          appendFile(inbox, `${JSON.stringify(steer)}\n`);
        } else {
          send(steer);
        }
        sentAt = Date.now() - started;
      }, 1500);
    }
    if (!line.includes('"result"')) {
      return;
    }
    try {
      const event = JSON.parse(line) as { event?: string; result?: unknown };
      if (event.event !== 'result') {
        return;
      }
      results.push({ at, text: JSON.stringify(event.result ?? event).slice(0, 400) });
      // The answer to the steering line: in this turn, or in a second one.
      if (/PINEAPPLE/.test(line) || results.length >= 2 || mode === 'hook') {
        child.stdin.end();
      }
    } catch {
      // Not a JSON line.
    }
  };
  child.stdout.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8');
    const parts = pending.split('\n');
    pending = parts.pop() ?? '';
    parts.forEach(onLine);
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  send(task);
  const timer = setTimeout(() => {
    if (child.pid) {
      terminateProcessTree(child.pid, { platform: process.platform });
    }
  }, 240000);
  await new Promise((resolve) => child.once('close', resolve));
  clearTimeout(timer);
  await writeFile(path.join(cwd, 'events.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
  await writeFile(path.join(cwd, 'stderr.txt'), stderr);
  const waits = lines.filter((l) => l.line.includes('wait_5_seconds')).map((l) => l.at);
  console.log(`\n== ${mode}`);
  console.log(`steering line written at ${sentAt} ms; results: ${results.length}`);
  for (const result of results) {
    console.log(`  result at ${result.at} ms: ${result.text}`);
  }
  console.log(`  lines naming wait_5_seconds at: ${waits.join(', ')} ms`);
  if (mode === 'hook') {
    // The hook takes the inbox by renaming it; a leftover means it never ran or never took it.
    console.log(`  inbox folder after the turn: ${(await readdir(cwd)).join(', ')}`);
  }
  const first = results[0]?.text ?? '';
  console.log(
    /PINEAPPLE/.test(first)
      ? '  => the running turn read the line (mid-turn)'
      : '  => the line waited for the turn to end (queued)',
  );
}

for (const mode of modes) {
  await probe(mode);
}
