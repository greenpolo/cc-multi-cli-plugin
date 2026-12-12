// Opt-in live contract for Grok Build's own Plan, /compact and agent bodies, over ACP.
// About five short paid turns:
//   1. Plan: grok's plan reaches Claude's ExitPlanMode (written to Claude's plan file),
//      grok's own approval is declined, and nothing is written.
//   2. The approval in Claude's menu: out of Plan, grok builds the plan.
//   3. A /compact the user typed: Claude's summary, then grok's own /compact; the next
//      turn still remembers the conversation.
//   4. A custom agent type's body replaces grok's system prompt.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  withoutPlanApprovalCalls,
  withPlanApproval,
} from '../../plugins/multi-core/src/gateway/harness/plan-approval.ts';
import type { PermissionContext } from '../../plugins/multi-core/src/gateway/providers/mode-hook.ts';
import type {
  ContentBlock,
  MessagesRequest,
  MessagesResponse,
} from '../../plugins/multi-core/src/gateway/server/messages.ts';
import { GrokHarness } from '../../plugins/multi-grok/src/harness.ts';
import { prepareGrokHome } from '../../plugins/multi-grok/src/home.ts';
import { discoverGrokModels } from '../../plugins/multi-grok/src/models.ts';
import { grokPermissionPolicy } from '../../plugins/multi-grok/src/permissions.ts';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(
    "Usage: node test/live/native-grok-plan.ts [--model MODEL]\nAbout five short turns (default grok-4.5, never a Fast preset): Plan through Claude's ExitPlanMode, the approved build, a native /compact, and a custom agent body. Requires grok login.",
  );
  process.exit(0);
}
const index = args.indexOf('--model');
const requested = index === -1 ? 'grok-4.5' : args[index + 1];

const root = await mkdtemp(path.join(os.tmpdir(), 'native-grok-plan-'));
const cwd = path.join(root, 'workspace');
const stateDirectory = path.join(root, 'state');
const planFile = path.join(root, 'claude-plans', 'grok-plan.md');
await mkdir(cwd);
const home = await prepareGrokHome(stateDirectory);
const cursorPlans = path.join(os.homedir(), '.cursor', 'plans');
const plansBefore = await readdir(cursorPlans).catch(() => [] as string[]);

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

function text(response: MessagesResponse): string {
  return response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
}

async function turn(
  scope: string,
  messages: NonNullable<MessagesRequest['messages']>,
  context: PermissionContext,
): Promise<MessagesResponse> {
  const response = await harness.handle(
    { model: route, messages },
    scope,
    AbortSignal.timeout(240000),
    undefined,
    context,
  );
  console.log(
    JSON.stringify({ mode: context.permissionMode, response: text(response).slice(0, 400) }),
  );
  return response;
}

const reminder = `<system-reminder>\nPlan mode is active. The user indicated that they do not want you to execute yet -- you MUST NOT make any edits.\n\n## Plan File Info:\nNo plan file exists yet. You should create your plan at ${planFile} using the Write tool.\n</system-reminder>`;
const tools: MessagesRequest['tools'] = [
  { name: 'ExitPlanMode', description: 'Prompts the user to exit plan mode', input_schema: {} },
];
const target = path.join(cwd, 'README.md');

try {
  const scope = `live/${randomUUID()}`;
  const ask: ContentBlock[] = [
    { type: 'text', text: reminder },
    {
      type: 'text',
      text: 'Plan adding a README.md at the workspace root whose only content is the word hello. Keep the plan short and ask me nothing.',
    },
  ];
  const first: NonNullable<MessagesRequest['messages']> = [{ role: 'user', content: ask }];
  const planned = await turn(scope, first, { permissionMode: 'plan', cwd });
  assert(planned.multi_plan, "grok's plan did not reach Claude's approval");
  assert.doesNotMatch(text(planned), /Not completed/, 'The plan approval read as a failure');
  assert.doesNotMatch(planned.multi_plan, /^---/, "grok's front matter stayed in the plan");
  await assert.rejects(access(target), 'Plan wrote the README');
  const plansAfter = await readdir(cursorPlans).catch(() => [] as string[]);
  assert.deepEqual(plansAfter, plansBefore, 'grok wrote its plan into the real ~/.cursor/plans');

  const closed = await withPlanApproval(planned, { model: route, messages: first, tools });
  const call = closed.content.at(-1);
  assert(call?.type === 'tool_use' && call.name === 'ExitPlanMode', 'No closing ExitPlanMode');
  assert.equal((await readFile(planFile, 'utf8')).trim(), planned.multi_plan);

  const approved: NonNullable<MessagesRequest['messages']> = [
    ...first,
    { role: 'assistant', content: closed.content },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: call.id,
          content: `User has approved your plan. You can now start coding.\n\nYour plan has been saved to: ${planFile}`,
        },
      ],
    },
  ];
  // The gateway takes its own ExitPlanMode call out of the history, as it does for Claude Code.
  const sent = withoutPlanApprovalCalls({ model: route, messages: approved }).messages ?? approved;
  const built = await turn(scope, sent, { permissionMode: 'auto', cwd });
  assert.doesNotMatch(text(built), /Outer history changed/, 'Approval looked like a rewrite');
  assert.match(await readFile(target, 'utf8'), /hello/i, 'The approved plan was not built');

  const compacted: NonNullable<MessagesRequest['messages']> = [
    ...sent,
    { role: 'assistant', content: built.content },
    {
      role: 'user',
      content:
        'Your task is to create a detailed summary of the conversation so far. Use no tools. Put the summary inside <summary></summary> tags.\n\nAdditional Instructions:\nKeep the file name.',
    },
  ];
  // A /compact the user typed (trigger "manual"): grok compacts its own context too.
  const summary = await turn(scope, compacted, {
    permissionMode: 'auto',
    cwd,
    tools: [],
    compaction: randomUUID(),
    nativeCompaction: true,
  });
  assert.match(text(summary), /README/i, 'The compaction summary lost the file name');
  const after = await turn(
    scope,
    [
      ...compacted,
      { role: 'assistant', content: summary.content },
      { role: 'user', content: 'Which file did you create? Answer from memory, no tools.' },
    ],
    { permissionMode: 'auto', cwd },
  );
  assert.match(text(after), /README/i, "grok's own /compact lost the conversation");

  // A custom agent type's body replaces grok's system prompt.
  const agent = await turn(
    `live/${randomUUID()}`,
    [{ role: 'user', content: 'Say OK. Use no tools.' }],
    {
      permissionMode: 'auto',
      cwd,
      instructions:
        'You are a terse assistant. RULE: end every reply with the exact token ZEBRA-11.',
    },
  );
  assert.match(text(agent), /ZEBRA-11/, "The agent body did not replace grok's prompt");
  console.log(JSON.stringify({ ok: true, model: model.id }));
} finally {
  await harness.close();
  console.log(`Evidence: ${root}`);
}
