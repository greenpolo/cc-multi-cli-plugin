// Opt-in live contract for Claude's plan mode with Gemini answering, through agy's own
// `/plan`, and for Claude's /compact reaching agy's own `/compact`. Three bounded Gemini
// turns on the cheapest advertised variant:
//   1. Plan: agy plans with its own /plan and writes its implementation plan into its own
//      artifact folder; the workspace stays unchanged. The gateway's closing reply writes
//      that plan to Claude's plan file and ends with Claude's own ExitPlanMode.
//   2. Approved (Auto): Claude's approval reaches agy as the next turn, and it builds.
//   3. A /compact the user typed: Claude's summary comes back, then agy compacts its own
//      conversation with the user's instructions (a checkpoint in its transcript).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AntigravityStreamEvent } from '../../plugins/multi-antigravity/src/cli.ts';
import { AntigravityHarness } from '../../plugins/multi-antigravity/src/harness.ts';
import {
  antigravityBrainDirectory,
  ensureAntigravityHooks,
} from '../../plugins/multi-antigravity/src/hooks.ts';
import {
  antigravityDefaultWorkerModel,
  discoverAntigravityModels,
} from '../../plugins/multi-antigravity/src/models.ts';
import { antigravityPermissionPolicy } from '../../plugins/multi-antigravity/src/permissions.ts';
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

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(
    'Usage: node test/live/native-antigravity-plan.ts [--model MODEL]\nThree bounded Gemini turns: a plan through agy /plan delivered as ExitPlanMode, the approved build, and a compaction. Requires agy native login.',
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

const root = await mkdtemp(path.join(os.tmpdir(), 'native-antigravity-plan-'));
const cwd = path.join(root, 'workspace');
await mkdir(cwd);
const script = path.join(cwd, 'cli.py');
const original =
  'import sys\n\n\ndef main():\n    print("hello")\n\n\nif __name__ == "__main__":\n    main()\n';
await writeFile(script, original);
const planFile = path.join(root, 'claude-plans', 'live-plan.md');
const scope = `live/${randomUUID()}`;
const conversations = new Set<string>();

const harness = new AntigravityHarness(models, {
  cwd,
  stateDirectory: path.join(root, 'state'),
  checkPermissions: async (runCwd: string, runContext: PermissionContext) => {
    await ensureAntigravityHooks();
    return antigravityPermissionPolicy({ ...runContext, cwd: runCwd });
  },
  observeTurn: () => (event: AntigravityStreamEvent) => {
    if (event.event === 'init') {
      conversations.add(event.conversation_id);
    }
  },
});

function text(response: MessagesResponse): string {
  return response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
}

async function turn(
  messages: NonNullable<MessagesRequest['messages']>,
  context: PermissionContext,
) {
  const body: MessagesRequest = { model: model?.model, messages };
  const response = await harness.handle(
    withoutPlanApprovalCalls(body),
    scope,
    AbortSignal.timeout(300_000),
    undefined,
    context,
  );
  console.log(
    JSON.stringify({ mode: context.permissionMode, response: text(response).slice(0, 400) }),
  );
  return response;
}

// Claude's plan-mode reminder as Claude Code writes it: it names the plan file.
const reminder = `<system-reminder>\nPlan mode is active. The user indicated that they do not want you to execute yet -- you MUST NOT make any edits.\n\n## Plan File Info:\nNo plan file exists yet. You should create your plan at ${planFile} using the Write tool.\n</system-reminder>`;
const tools: MessagesRequest['tools'] = [
  { name: 'ExitPlanMode', description: 'Prompts the user to exit plan mode', input_schema: {} },
];

try {
  const ask: ContentBlock[] = [
    { type: 'text', text: reminder },
    {
      type: 'text',
      text: 'Plan adding a --version flag to cli.py that prints 1.0 and exits. Keep the plan short and ask me nothing.',
    },
  ];
  const first: NonNullable<MessagesRequest['messages']> = [{ role: 'user', content: ask }];
  const planned = await turn(first, { permissionMode: 'plan', cwd });
  assert.equal(await readFile(script, 'utf8'), original, 'Plan changed the workspace');
  assert(planned.multi_plan, 'agy wrote no implementation plan in Plan');
  const [conversation] = conversations;
  assert(conversation, 'agy reported no conversation');
  const artifact = path.join(antigravityBrainDirectory(), conversation, 'implementation_plan.md');
  assert.equal((await readFile(artifact, 'utf8')).trim(), planned.multi_plan);

  const closed = await withPlanApproval(planned, { model: model.model, messages: first, tools });
  const call = closed.content.at(-1);
  assert(call?.type === 'tool_use' && call.name === 'ExitPlanMode', 'No closing ExitPlanMode');
  assert.equal(closed.stop_reason, 'tool_use');
  assert.deepEqual(call.input, {}, 'With a plan file, ExitPlanMode takes no argument');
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
          content: `User has approved your plan. You can now start coding. Start with updating your todo list if applicable\n\nYour plan has been saved to: ${planFile}`,
        },
      ],
    },
  ];
  const built = await turn(approved, { permissionMode: 'auto', cwd });
  assert.match(await readFile(script, 'utf8'), /--version/, 'The approved plan was not built');

  const summary = await turn(
    [
      ...approved,
      { role: 'assistant', content: built.content },
      {
        role: 'user',
        content:
          'Your task is to create a detailed summary of the conversation so far. Use no tools. Put the summary inside <summary></summary> tags.\n\nAdditional Instructions:\nKeep the version number.',
      },
    ],
    // A /compact the user typed (trigger "manual"): agy compacts its own context too.
    { permissionMode: 'auto', cwd, tools: [], compaction: randomUUID(), nativeCompaction: true },
  );
  assert.match(text(summary), /summary/i, 'The compaction turn returned no summary');
  const logs = path.join(antigravityBrainDirectory(), conversation, '.system_generated', 'logs');
  const transcript = (await readdir(logs)).includes('transcript_full.jsonl')
    ? await readFile(path.join(logs, 'transcript_full.jsonl'), 'utf8')
    : '';
  assert.match(transcript, /checkpoint/i, "agy's own /compact left no checkpoint");
  console.log('PASS: Gemini planned with /plan, built after approval, and compacted natively.');
} finally {
  await harness.close();
  console.log(`Evidence: ${root}`);
}
