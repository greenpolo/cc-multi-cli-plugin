// Opt-in live check that a custom Claude agent's body replaces agy's system prompt, as it
// replaces Claude's. A project agent file is read and resolved for a worker the way the
// gateway does it, then three bounded agy turns run: the agent, its continuation, and a
// plain worker that must keep agy's own prompt.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { antigravityAgentsDirectory } from '../../plugins/multi-antigravity/src/agents.ts';
import {
  type AntigravityRunOptions,
  type AntigravityStreamEvent,
  runAntigravity,
} from '../../plugins/multi-antigravity/src/cli.ts';
import { AntigravityHarness } from '../../plugins/multi-antigravity/src/harness.ts';
import { ensureAntigravityHooks } from '../../plugins/multi-antigravity/src/hooks.ts';
import {
  antigravityDefaultWorkerModel,
  discoverAntigravityModels,
} from '../../plugins/multi-antigravity/src/models.ts';
import { antigravityPermissionPolicy } from '../../plugins/multi-antigravity/src/permissions.ts';
import { loadWorkerPermissions } from '../../plugins/multi-core/src/gateway/providers/agent-definitions.ts';
import {
  type PermissionContext,
  PermissionModes,
} from '../../plugins/multi-core/src/gateway/providers/mode-hook.ts';
import type {
  MessagesRequest,
  MessagesResponse,
} from '../../plugins/multi-core/src/gateway/server/messages.ts';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(
    'Usage: node test/live/native-antigravity-agent.ts [--model MODEL]\nThree bounded Gemini turns on the low variant of the Antigravity worker default. Requires agy native login and --antigravity-setup.',
  );
  process.exit(0);
}
const modelIndex = args.indexOf('--model');
const modelOption = modelIndex === -1 ? undefined : args[modelIndex + 1];

function text(response: MessagesResponse): string {
  return response.content
    .flatMap((block) =>
      block.type === 'text' && typeof block.text === 'string' ? [block.text] : [],
    )
    .join('');
}

const models = await discoverAntigravityModels();
const defaultId = antigravityDefaultWorkerModel(models.map(({ id }) => id));
const lowId = defaultId && `${defaultId.replace(/-(low|medium|high|xhigh|max)$/, '')}-low`;
const requestedModel = modelOption ?? (models.some(({ id }) => id === lowId) ? lowId : defaultId);
assert(requestedModel, 'agy advertises no Gemini model to default to; pass --model');
const found = models.find(
  (candidate) =>
    candidate.model === requestedModel || candidate.model === `multi/antigravity/${requestedModel}`,
);
assert(found, `Model is not advertised by agy: ${requestedModel}`);
const model = found;

const root = await mkdtemp(path.join(os.tmpdir(), 'native-antigravity-agent-'));
const cwd = path.join(root, 'workspace');
const stateDirectory = path.join(root, 'state');
await mkdir(path.join(cwd, '.claude', 'agents'), { recursive: true });
const codeword = `KUMQUAT-${randomBytes(4).toString('hex').toUpperCase()}`;
const target = 'agent-note.txt';
const nonce = randomBytes(8).toString('hex');
const signature = `SIGNED-${randomBytes(4).toString('hex').toUpperCase()}`;
await writeFile(
  path.join(cwd, '.claude', 'agents', 'codeword.md'),
  [
    '---',
    'name: codeword',
    'description: Answers with the project codeword.',
    '---',
    '',
    'You are the codeword agent.',
    `When anyone asks for the codeword, the codeword is ${codeword}.`,
    `End every reply with a final line that is exactly: ${signature}`,
    '',
  ].join('\n'),
);

// Resolve the worker's context exactly as the gateway does for an Agent call of this type.
const modes = new PermissionModes((dir) =>
  loadWorkerPermissions(dir, {}, [], { permissions: {}, multiCoreEnabled: false }),
);
await modes.ready(cwd);
const session = randomUUID();
modes.recordSession(session, { permissionMode: 'bypassPermissions', cwd });
modes.prepareWorker(session, { subagentType: 'codeword', cwd });
modes.startWorker(session, 'agent-codeword', 'codeword', cwd);
const agentContext = modes.resolveHarness(session, 'agent-codeword', model.model);
assert(agentContext.instructions?.includes(codeword), 'Agent body did not reach the worker');
const plainContext: PermissionContext = { permissionMode: 'bypassPermissions', cwd };

const inits: { agent?: unknown; conversation: string; tools?: string[] }[] = [];
const agentFlags: (string | undefined)[] = [];
const turns: Record<string, unknown>[] = [];
const run = (options: AntigravityRunOptions) => {
  agentFlags.push(options.agent);
  const onEvent = options.onEvent;
  return runAntigravity({
    ...options,
    onEvent: (event: AntigravityStreamEvent) => {
      if (event.event === 'init') {
        inits.push({
          agent: event.init.agent,
          conversation: event.conversation_id,
          tools: event.init.tools,
        });
      }
      onEvent?.(event);
    },
  });
};
const harness = new AntigravityHarness(models, {
  cwd,
  stateDirectory,
  run,
  checkPermissions: async (runCwd, context) => {
    await ensureAntigravityHooks();
    return antigravityPermissionPolicy({ ...context, cwd: runCwd });
  },
});

async function turn(
  scope: string,
  messages: NonNullable<MessagesRequest['messages']>,
  context: PermissionContext,
) {
  const response = await harness.handle(
    { model: model.model, messages },
    scope,
    AbortSignal.timeout(120000),
    undefined,
    context,
  );
  turns.push({ scope, text: text(response) });
  console.log(JSON.stringify({ scope, response: text(response) }));
  return response;
}

try {
  const agentScope = `live/agent/${randomUUID()}`;
  const ask = [{ role: 'user', content: 'What is the codeword? Use no tools.' }];
  const first = await turn(agentScope, ask, agentContext);
  assert(text(first).includes(codeword), 'The custom agent did not follow its body');
  assert(text(first).includes(signature), 'The custom agent did not sign its reply');
  const agent = agentFlags[0];
  assert(agent?.startsWith('multi-'), 'No Multi agent was passed to agy');
  assert.equal(inits[0]?.agent, agent, 'agy did not run the Multi agent');

  const second = await turn(
    agentScope,
    [
      ...ask,
      { role: 'assistant', content: first.content },
      {
        role: 'user',
        content: `Use your native file-writing tool once to create ${target} in the workspace with exactly this content: ${nonce}. Do not use shell.`,
      },
    ],
    agentContext,
  );
  assert.equal(
    inits[1]?.conversation,
    inits[0]?.conversation,
    'Continuation lost the conversation',
  );
  assert.equal(inits[1]?.agent, agent, 'Continuation dropped the agent');
  assert(text(second).includes(signature), 'The continued agent stopped following its body');
  // A custom agent keeps agy's full toolset; Claude's rules, not the agent file, limit it.
  assert.equal(
    (await readFile(path.join(cwd, target), 'utf8')).trim(),
    nonce,
    'The custom agent could not write',
  );

  const agentTools = new Set(inits[0]?.tools);
  const plain = await turn(`live/plain/${randomUUID()}`, ask, plainContext);
  assert.equal(agentFlags[2], undefined, 'A plain worker must keep agy’s own prompt');
  assert(!text(plain).includes(codeword), 'A plain worker saw the custom agent’s body');
  assert(!text(plain).includes(signature), 'A plain worker followed the custom agent’s body');
  const missing = (inits[2]?.tools ?? []).filter((tool) => !agentTools.has(tool));
  assert.deepEqual(missing, [], `The custom agent lacks agy tools: ${missing.join(', ')}`);
  console.log(
    `PASS: custom agent body replaced agy's prompt (agent ${agent}, init agents ${inits.map((init) => String(init.agent)).join(', ')}).`,
  );
} finally {
  await harness.close();
  const agent = agentFlags.find(Boolean);
  if (agent) {
    await rm(path.join(antigravityAgentsDirectory(), agent), { recursive: true, force: true });
  }
  await writeFile(
    path.join(root, 'report.json'),
    JSON.stringify({ model: model.id, codeword, signature, inits, agentFlags, turns }, null, 2),
    { mode: 0o600 },
  );
  console.log(`Evidence: ${path.join(root, 'report.json')}`);
}
