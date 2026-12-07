// Opt-in: Claude Code's side requests never become a turn of a native conversation.
// After each turn Claude Code forks the conversation to ask the session's model for a
// next-prompt suggestion (and, at times, a summary). This drives the gateway in-process
// with real agy, as Claude Code does on an Antigravity model: a turn, the suggestion
// fork (once with Claude Code's class header, once with its prompt alone), and the next
// turn. Two bounded Gemini turns on the cheapest advertised variant.
//
// Connecting points agy's global permission hook at this checkout, as any run of it does.
//
// Checks: each fork is answered at once with no content and no agy run; the next turn
// carries no "Outer history changed" notice and still knows the first turn's codeword.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  antigravityDefaultWorkerModel,
  discoverAntigravityModels,
} from '../../plugins/multi-antigravity/src/models.ts';
import { PermissionModes } from '../../plugins/multi-core/src/gateway/providers/mode-hook.ts';
import { createNativeGateway } from '../../plugins/multi-core/src/gateway/server/server.ts';
import { liveProviders } from './providers.ts';

if (process.argv.includes('--help')) {
  console.log(
    'Usage: node test/live/native-side-requests.ts [--model MODEL]\nTwo bounded Gemini turns with Claude Code prompt-suggestion forks between them. Requires agy native login.',
  );
  process.exit(0);
}
const args = process.argv.slice(2);
const models = await discoverAntigravityModels();
const defaultId = antigravityDefaultWorkerModel(models.map(({ id }) => id));
const lowId = defaultId && `${defaultId.replace(/-(low|medium|high|xhigh|max)$/, '')}-low`;
const cheapest = models.some((model) => model.id === lowId) ? lowId : defaultId;
const id = args.includes('--model') ? args[args.indexOf('--model') + 1] : cheapest;
const model = models.find((candidate) => candidate.id === id)?.model;
assert(model, `agy advertises no model ${id ?? '(none)'}; pass --model`);

// Claude Code's suggestion prompt opens with this line (2.1.337).
const suggestionPrompt =
  '[SUGGESTION MODE: Suggest what the user might naturally type next into Claude Code.]\n\nReply with only the suggestion.';
const root = await mkdtemp(path.join(os.tmpdir(), 'native-side-requests-'));
const session = randomUUID();
const codeword = `osprey-${randomBytes(3).toString('hex')}`;
const token = 'side-requests-probe';
const permissionModes = new PermissionModes(async () => ({}));
permissionModes.recordSession(session, { permissionMode: 'bypassPermissions', cwd: root });
// Antigravity connects only when asked for, since connecting points agy's global permission
// hook at this checkout (as every live Antigravity check does).
process.env.MULTI_ANTIGRAVITY = '1';
const providers = await liveProviders(['antigravity']);
const server = createNativeGateway({
  token,
  providers,
  blockAnthropic: true,
  permissionModes,
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
assert(address && typeof address === 'object');
const endpoint = `http://127.0.0.1:${address.port}/v1/messages`;
const report: unknown[] = [];

type Message = { role: 'user' | 'assistant'; content: unknown };
async function send(label: string, messages: Message[], headers: Record<string, string> = {}) {
  const started = Date.now();
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-multi-gateway-token': token,
      'x-claude-code-session-id': session,
      ...headers,
    },
    body: JSON.stringify({
      model,
      max_tokens: 2048,
      metadata: { user_id: JSON.stringify({ session_id: session }) },
      system: 'You are a helpful assistant.',
      messages,
    }),
    signal: AbortSignal.timeout(240_000),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const reply = JSON.parse(text) as { content: { type: string; text?: string }[] };
  const said = reply.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('');
  const ms = Date.now() - started;
  report.push({ label, ms, content: reply.content });
  console.log(JSON.stringify({ label, ms, said }));
  return { reply, said, ms };
}

try {
  const first: Message = {
    role: 'user',
    content: `Remember this codeword: ${codeword}. Reply only OK. Use no tools.`,
  };
  const opened = await send('turn-1', [first]);
  const answer: Message = { role: 'assistant', content: opened.reply.content };
  const fork: Message[] = [first, answer, { role: 'user', content: suggestionPrompt }];

  for (const [label, headers] of [
    ['suggestion-header', { 'x-claude-1p-request-class': 'followup-generation' }],
    ['suggestion-prompt', {}],
  ] as const) {
    const side = await send(label, fork, headers);
    assert.deepEqual(side.reply.content, [], `${label}: a side request must get no content`);
    assert(side.ms < 5000, `${label}: answered in ${side.ms} ms, so it ran agy`);
  }

  const next = await send('turn-2', [
    first,
    answer,
    { role: 'user', content: 'What was the codeword? Reply only the codeword. Use no tools.' },
  ]);
  assert(!/Outer history changed/.test(next.said), 'The next turn warned of a changed history');
  assert(next.said.includes(codeword), 'The native conversation lost the codeword');
  console.log('PASS: suggestion forks answered without agy; the next turn sees no history change.');
} finally {
  server.closeAllConnections();
  server.close();
  // The agy this conversation kept open ends with its gateway, as in a session.
  await providers.antigravity?.harness?.close();
  await writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`Artifacts: ${root}`);
}
