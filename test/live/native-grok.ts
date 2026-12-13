// Opt-in live contract for Grok Build's CLI, driven over ACP (`grok agent --no-leader stdio`).
// About seven short paid turns: a native write, a free replay, a follow-up in the same grok,
// a shell command Claude's rules refuse, the home a command sees, a stopped turn, and a
// follow-up in a new grok that resumes the session.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PermissionContext } from '../../plugins/multi-core/src/gateway/providers/mode-hook.ts';
import type {
  MessagesRequest,
  MessagesResponse,
} from '../../plugins/multi-core/src/gateway/server/messages.ts';
import { GrokHarness } from '../../plugins/multi-grok/src/harness.ts';
import { prepareGrokHome } from '../../plugins/multi-grok/src/home.ts';
import { discoverGrokModels } from '../../plugins/multi-grok/src/models.ts';
import { grokPermissionPolicy } from '../../plugins/multi-grok/src/permissions.ts';
import { formatGrokUsage, readGrokUsage } from '../../plugins/multi-grok/src/usage.ts';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(
    'Usage: node test/live/native-grok.ts [--model MODEL]\nAbout seven short turns on one model (default grok-4.5, never a Fast preset). Requires grok login.',
  );
  process.exit(0);
}

function option(name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

const root = await mkdtemp(path.join(os.tmpdir(), 'native-grok-'));
const cwd = path.join(root, 'workspace');
const stateDirectory = path.join(root, 'state');
await mkdir(cwd);
const home = await prepareGrokHome(stateDirectory);
const env = async () => home.env;

const models = await discoverGrokModels({ env: process.env, home: home.env });
const requested = option('--model') ?? 'grok-4.5';
const model = models.find((candidate) => candidate.id === requested);
assert(model, `Model is not offered by this account: ${requested}`);
const route = model.model;
console.log(JSON.stringify({ models: models.length, model: model.id }));
console.log(JSON.stringify({ usage: formatGrokUsage(await readGrokUsage({ env: home.env })) }));

const target = 'native-write-once.txt';
const nonce = randomBytes(8).toString('hex');
const scope = `live/${randomUUID()}`;

function text(response: MessagesResponse): string {
  return response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
}

const harnessFor = () =>
  new GrokHarness(models, {
    cwd,
    stateDirectory,
    env,
    checkPermissions: async (runCwd, runContext) =>
      grokPermissionPolicy({ ...runContext, cwd: runCwd }),
  });
let harness = harnessFor();

async function turn(
  messages: NonNullable<MessagesRequest['messages']>,
  context: PermissionContext,
  signal = AbortSignal.timeout(180000),
): Promise<MessagesResponse> {
  const response = await harness.handle(
    { model: route, messages },
    scope,
    signal,
    undefined,
    context,
  );
  console.log(JSON.stringify({ response: text(response).slice(0, 400) }));
  return response;
}

const context: PermissionContext = { permissionMode: 'bypassPermissions', cwd };
const noShell: PermissionContext = { ...context, disallowedTools: ['Bash'] };
const writePrompt = `Create the file ${target} in this workspace containing exactly ${nonce}. Write it once with your write tool, then stop. Do not use the shell or subagents.`;
const history: NonNullable<MessagesRequest['messages']> = [];
const ask = async (content: string, runContext = context, signal?: AbortSignal) => {
  history.push({ role: 'user', content });
  const response = await turn([...history], runContext, signal);
  history.push({ role: 'assistant', content: response.content });
  return response;
};

try {
  const first = await ask(writePrompt);
  const written = await readFile(path.join(cwd, target), 'utf8');
  assert.match(written, new RegExp(nonce), 'The native write did not reach the workspace');

  const replay = await turn([{ role: 'user', content: writePrompt }], context);
  assert.equal(replay.multi_usage?.replayed, true, 'An identical request must replay, not rerun');
  assert.equal(text(replay), text(first));

  const recalled = await ask(`What exact text did you write into ${target}? Answer from memory.`);
  assert.match(text(recalled), new RegExp(nonce), 'The same grok lost its own conversation');

  // Claude's rules leave out Bash for this turn: grok's own hook refuses the command.
  await ask(
    `Run this shell command once: echo ${nonce} > shell.txt. If it is refused, say REFUSED.`,
    noShell,
  );
  await assert.rejects(access(path.join(cwd, 'shell.txt')), 'A refused shell command still ran');

  // Commands grok runs see the person's real home, not Multi's folder for grok.
  const homeTurn = await ask(
    'Run this shell command once and report its output verbatim: node -e "console.log(require(\'os\').homedir())"',
  );
  assert(text(homeTurn).includes(os.homedir()), 'A grok command did not see the real home');

  // Esc: a stopped turn ends quickly, and the next one says it was interrupted.
  const stop = new AbortController();
  const started = Date.now();
  setTimeout(() => stop.abort(new Error('stopped by the test')), 4000);
  await assert.rejects(
    ask(
      'Write an 800-word short story about a lighthouse keeper. Use no tools.',
      context,
      stop.signal,
    ),
  );
  history.pop();
  assert(Date.now() - started < 20000, 'Stopping a turn took too long');

  // A new gateway: a new grok resumes the same session.
  await harness.close();
  harness = harnessFor();
  const resumed = await ask(`Again: what exact text is in ${target}? Answer from memory.`);
  assert.match(text(resumed), new RegExp(nonce), 'A new grok did not resume the session');

  console.log(JSON.stringify({ ok: true, model: model.id }));
} finally {
  await harness.close();
}
