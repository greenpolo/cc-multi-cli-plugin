// Opt-in live contract for agy kept open in its stream-json input mode, one process per
// conversation. Six bounded Gemini turns on the cheapest advertised variant:
//   1. a codeword to remember;
//   2. the same agy, its turn's rules denying writes: the write is refused by the hook;
//   3. the same agy again, no rules: the write lands (rules follow the turn, no restart);
//   4. `/compact` as its own turn: agy compacts (a `checkpoint` step) mid-conversation;
//   5. a turn stopped mid-run: agy has no cancel message, so the process ends;
//   6. a new agy on the same conversation still knows the codeword.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AntigravityStreamEvent } from '../../plugins/multi-antigravity/src/cli.ts';
import { ensureAntigravityHooks } from '../../plugins/multi-antigravity/src/hooks.ts';
import {
  antigravityDefaultWorkerModel,
  discoverAntigravityModels,
} from '../../plugins/multi-antigravity/src/models.ts';
import {
  AntigravityProcesses,
  type AntigravityProcessSpec,
  type AntigravityTurnPolicy,
} from '../../plugins/multi-antigravity/src/stream.ts';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(
    'Usage: node test/live/native-antigravity-stream.ts [--model MODEL]\nSix bounded Gemini turns in kept-open agy processes. Requires agy native login.',
  );
  process.exit(0);
}
const modelIndex = args.indexOf('--model');
const models = await discoverAntigravityModels();
const defaultId = antigravityDefaultWorkerModel(models.map(({ id }) => id));
const lowId = defaultId && `${defaultId.replace(/-(low|medium|high|xhigh|max)$/, '')}-low`;
const cheapest = models.some(({ id }) => id === lowId) ? lowId : defaultId;
const requested = modelIndex === -1 ? cheapest : args[modelIndex + 1];
const model = models.find(({ id }) => id === requested);
assert(model, `agy advertises no model ${requested ?? '(none)'}; pass --model`);
const suffix = model.id.split('-').at(-1);
const effort =
  model.effort ??
  (suffix === 'low' || suffix === 'medium' || suffix === 'high' ? suffix : undefined);

await ensureAntigravityHooks();
const root = await mkdtemp(path.join(os.tmpdir(), 'native-antigravity-stream-'));
const cwd = path.join(root, 'workspace');
await mkdir(cwd);
const codeword = `kestrel-${randomBytes(3).toString('hex')}`;
const identity = `${cwd}\0live/stream`;
const pool = new AntigravityProcesses({
  policyDirectory: path.join(root, 'policy'),
  platform: process.platform,
});
const open: AntigravityTurnPolicy = { denied: [], allowed: null, readShell: null };
const noWrites: AntigravityTurnPolicy = {
  denied: ['write_file', 'write_to_file', 'edit_file', 'run_command'],
  allowed: null,
  readShell: null,
};
const report: Record<string, unknown>[] = [];

async function turn(
  label: string,
  spec: AntigravityProcessSpec,
  text: string,
  policy: AntigravityTurnPolicy,
  signal = AbortSignal.timeout(180_000),
) {
  const agy = await pool.acquire(identity, spec, signal);
  const events: AntigravityStreamEvent[] = [];
  try {
    const { result } = await agy.run({ text, policy, signal, onEvent: (e) => events.push(e) });
    const steps = events.flatMap((e) =>
      e.event === 'step_update' && e.step_update.step_type ? [e.step_update.step_type] : [],
    );
    report.push({ label, status: result.status, response: result.response.slice(0, 200) });
    console.log(JSON.stringify({ label, status: result.status, response: result.response }));
    return { agy, result, steps: new Set(steps), events };
  } finally {
    pool.release(agy);
  }
}

try {
  const spec: AntigravityProcessSpec = { cwd, model: model.id, effort };
  const first = await turn(
    'remember',
    spec,
    `Remember this codeword for later: ${codeword}. Reply only OK. Use no tools.`,
    open,
  );
  const conversation = first.agy.conversationId;
  assert(conversation, 'agy reported no conversation');
  const resumed = { ...spec, conversation };

  const denied = await turn(
    'write-denied',
    resumed,
    'Use your file-writing tool once to create denied.txt containing the word no. If it is refused, say so and do not retry.',
    noWrites,
  );
  assert.equal(denied.agy, first.agy, 'A rules change must not restart agy');
  await assert.rejects(
    readFile(path.join(cwd, 'denied.txt')),
    'The hook let a denied write through',
  );

  const allowed = await turn(
    'write-allowed',
    resumed,
    'Use your file-writing tool once to create allowed.txt containing the word yes.',
    open,
  );
  assert.equal(allowed.agy, first.agy, 'An open turn must reuse the running agy');
  assert.equal((await readFile(path.join(cwd, 'allowed.txt'), 'utf8')).trim(), 'yes');

  const compacted = await turn('compact', resumed, '/compact Keep the codeword.', open);
  assert.equal(compacted.agy, first.agy, '/compact must run in the running agy');
  console.log(JSON.stringify({ compactSteps: [...compacted.steps] }));
  assert(
    [...compacted.steps].some((step) => /checkpoint/i.test(step)),
    '/compact did not compact mid-conversation',
  );

  const stop = new AbortController();
  const stopped = turn(
    'stopped',
    resumed,
    'List every file in this workspace, then explain at length what each might be for.',
    open,
    stop.signal,
  );
  setTimeout(() => stop.abort(), 3000);
  await assert.rejects(stopped, (error: Error & { code?: string }) => error.code === 'aborted');

  const recall = await turn(
    'recall',
    resumed,
    'What was the codeword I asked you to remember? Use no tools.',
    open,
  );
  assert.notEqual(recall.agy, first.agy, 'A stopped agy must be replaced');
  assert(recall.result.response.includes(codeword), 'The resumed agy lost the conversation');
  console.log(JSON.stringify({ ok: true, root, report }));
} finally {
  await pool.closeAll();
}
