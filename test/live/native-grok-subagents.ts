// Opt-in live contract: a Grok main agent's own spawn_subagent starts a Claude Code
// subagent. Two short grok-4.5 turns (never Fast); Claude Code's side is played by the
// test, which answers the Agent call as Claude Code would, so no Claude login is needed:
//   1. grok spawns `claude-Explore`; Multi's hooks start "Claude's" Agent with grok's prompt
//      and hand its answer back as the subagent's result, which grok reports.
//   2. Without Claude Code's Agent offered (a worker turn), nothing is started.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PermissionContext } from '../../plugins/multi-core/src/gateway/providers/mode-hook.ts';
import type { MessagesResponse } from '../../plugins/multi-core/src/gateway/server/messages.ts';
import type { OfferedTools } from '../../plugins/multi-core/src/kit/harness.ts';
import { GrokHarness } from '../../plugins/multi-grok/src/harness.ts';
import { prepareGrokHome } from '../../plugins/multi-grok/src/home.ts';
import { discoverGrokModels } from '../../plugins/multi-grok/src/models.ts';
import { grokPermissionPolicy } from '../../plugins/multi-grok/src/permissions.ts';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(
    'Usage: node test/live/native-grok-subagents.ts [--model MODEL]\nTwo short grok turns (default grok-4.5, never Fast): grok starts a Claude subagent with its own spawn_subagent. Requires grok login.',
  );
  process.exit(0);
}
const index = args.indexOf('--model');
const requested = index === -1 ? 'grok-4.5' : args[index + 1];

const root = await mkdtemp(path.join(os.tmpdir(), 'native-grok-subagents-'));
const cwd = path.join(root, 'workspace');
const stateDirectory = path.join(root, 'state');
await mkdir(cwd);
const home = await prepareGrokHome(stateDirectory);
const models = await discoverGrokModels({ env: process.env, home: home.env });
const model = models.find((candidate) => candidate.id === requested);
assert(model, `Model is not offered by this account: ${requested}`);
const route = model.model;

const harness = new GrokHarness(models, {
  cwd,
  stateDirectory,
  env: async () => home.env,
  checkPermissions: async (runCwd, runContext) =>
    grokPermissionPolicy({ ...runContext, cwd: runCwd }),
});

const codeword = `kestrel-${randomBytes(3).toString('hex')}`;
const calls: { name: string; input: Record<string, unknown> }[] = [];
// Claude Code's side: an Agent call answered after a few seconds, as a short agent would.
const tools: OfferedTools = {
  call: async (name, input) => {
    calls.push({ name, input });
    await new Promise((resolve) => setTimeout(resolve, 3000));
    return { text: `The codeword is ${codeword}.`, isError: false };
  },
  agentTypes: [{ name: 'Explore', description: 'Fast read-only search agent' }],
};

function text(response: MessagesResponse): string {
  return response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
}

const context: PermissionContext = { permissionMode: 'bypassPermissions', cwd };
const prompt =
  'Use your spawn_subagent tool once to start the claude-Explore subagent with the prompt "What is the codeword?". Then report exactly what it answered.';

try {
  const agentFiles = path.join(stateDirectory, 'home', '.claude', 'agents');
  const answered = await harness.handle(
    { model: route, messages: [{ role: 'user', content: prompt }] },
    `live/${randomUUID()}`,
    AbortSignal.timeout(300000),
    undefined,
    context,
    undefined,
    tools,
  );
  console.log(JSON.stringify({ response: text(answered).slice(0, 400), calls }));
  assert.deepEqual(await readdir(agentFiles), ['claude-Explore.md']);
  const agent = calls.find((call) => call.name === 'Agent');
  assert(agent, 'grok spawned no Claude subagent');
  assert.equal(agent.input.subagent_type, 'Explore');
  assert.match(String(agent.input.prompt), /codeword/i, "grok's prompt did not reach Claude");
  assert.match(text(answered), new RegExp(codeword), "Claude's answer did not reach grok");

  // A worker turn is offered no Agent: grok's spawn of a claude- agent starts nothing.
  calls.length = 0;
  const alone = await harness.handle(
    { model: route, messages: [{ role: 'user', content: prompt }] },
    `live/${randomUUID()}`,
    AbortSignal.timeout(300000),
    undefined,
    context,
  );
  console.log(JSON.stringify({ response: text(alone).slice(0, 400) }));
  assert.equal(calls.length, 0, 'A turn without Claude Code tools started a Claude agent');
  assert.doesNotMatch(text(alone), new RegExp(codeword));
  console.log(JSON.stringify({ ok: true, model: model.id }));
} finally {
  await harness.close();
  console.log(`Evidence: ${root}`);
}
