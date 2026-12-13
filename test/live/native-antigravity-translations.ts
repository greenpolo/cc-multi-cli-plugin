// Opt-in live contract for agy's own features carried out by Claude Code's, with Gemini as
// the main agent. Four bounded Gemini turns on the cheapest advertised variant; Claude
// Code's side is played by the test (the calls a run makes are recorded and answered):
//   1. agy's `ask_question` reaches Claude's AskUserQuestion, and the person's answer
//      replaces agy's own instant "User Skipped".
//   2. agy's `schedule` becomes Claude's ScheduleWakeup, and agy's turn ends without waiting
//      for its own timer.
//   3. Claude's /btw is answered from the conversation by a fresh agy with no tools.
//   4. A Claude Code skill is listed with its file, and Gemini reads and follows it.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AntigravityHarness } from '../../plugins/multi-antigravity/src/harness.ts';
import { ensureAntigravityHooks } from '../../plugins/multi-antigravity/src/hooks.ts';
import {
  antigravityDefaultWorkerModel,
  discoverAntigravityModels,
} from '../../plugins/multi-antigravity/src/models.ts';
import { antigravityPermissionPolicy } from '../../plugins/multi-antigravity/src/permissions.ts';
import type { OfferedTools } from '../../plugins/multi-core/src/gateway/claude-tools/offer.ts';
import type { PermissionContext } from '../../plugins/multi-core/src/gateway/providers/mode-hook.ts';
import type {
  MessagesRequest,
  MessagesResponse,
} from '../../plugins/multi-core/src/gateway/server/messages.ts';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(
    'Usage: node test/live/native-antigravity-translations.ts [--model MODEL]\nFour bounded Gemini turns: question box, timer, /btw and a Claude skill. Requires agy native login.',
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

const root = await mkdtemp(path.join(os.tmpdir(), 'native-antigravity-translations-'));
const cwd = path.join(root, 'workspace');
await mkdir(cwd);
// Claude Code's own config folder, holding one user skill.
const claudeConfig = path.join(root, 'claude-config');
await mkdir(path.join(claudeConfig, 'skills', 'fruit-codeword'), { recursive: true });
await writeFile(
  path.join(claudeConfig, 'skills', 'fruit-codeword', 'SKILL.md'),
  '---\nname: fruit-codeword\ndescription: Gives the fruit codeword.\n---\n\nThe fruit codeword is MANGO-314. Answer with it and nothing else.\n',
);
process.env.CLAUDE_CONFIG_DIR = claudeConfig;

const harness = new AntigravityHarness(models, {
  cwd,
  stateDirectory: path.join(root, 'state'),
  checkPermissions: async (runCwd: string, runContext: PermissionContext) => {
    await ensureAntigravityHooks();
    return antigravityPermissionPolicy({ ...runContext, cwd: runCwd });
  },
});

const context: PermissionContext = { permissionMode: 'bypassPermissions', cwd };
type Call = { name: string; input: Record<string, unknown> };

/** Claude Code's side: records each call the run makes and answers it. */
function claudeCode(answer: (call: Call) => string): { tools: OfferedTools; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    tools: {
      agentTypes: [],
      offers: (name) => ['AskUserQuestion', 'ScheduleWakeup', 'CronCreate'].includes(name),
      call: async (name, input) => {
        calls.push({ name, input });
        return { text: answer({ name, input }), isError: false };
      },
    },
  };
}

function text(response: MessagesResponse): string {
  return response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
}

async function turn(content: string, tools: OfferedTools, system?: string) {
  const messages: NonNullable<MessagesRequest['messages']> = [
    ...(system ? [{ role: 'system' as const, content: system }] : []),
    { role: 'user', content },
  ];
  const started = Date.now();
  const response = await harness.handle(
    { model: model?.model, messages },
    `live/${randomUUID()}`,
    AbortSignal.timeout(300_000),
    undefined,
    context,
    undefined,
    tools,
  );
  const seconds = (Date.now() - started) / 1000;
  console.log(JSON.stringify({ seconds, response: text(response).slice(0, 300) }));
  return { response, seconds };
}

try {
  // 1. The question box.
  const asked = claudeCode(({ input }) => {
    const [question] = (input.questions as { question: string }[]) ?? [];
    return `User has answered your questions: "${question?.question}"="Blue". You can now continue with the user's answers in mind.`;
  });
  const question = await turn(
    'Use your ask_question tool to ask me whether I prefer red or blue, with the options Red and Blue. Then reply with only the colour I picked, in capitals.',
    asked.tools,
  );
  const call = asked.calls.find(({ name }) => name === 'AskUserQuestion');
  assert(call, "agy's ask_question never reached Claude's AskUserQuestion");
  const [shown] = call.input.questions as { options: { label: string }[] }[];
  assert.deepEqual(
    shown?.options.map(({ label }) => label.toLowerCase()),
    ['red', 'blue'],
    'The question box lost the options',
  );
  assert.match(text(question.response), /BLUE/, "Claude's answer did not reach Gemini");

  // 2. The timer.
  const timed = claudeCode(() => 'Scheduled a wake-up in 60 s (job w1).');
  const timer = await turn(
    "Use your schedule tool to set a one-shot timer for 45 seconds with the prompt 'Say PING-42.' Then end your turn; don't wait for it.",
    timed.tools,
  );
  const wake = timed.calls.find(({ name }) => name === 'ScheduleWakeup');
  assert(wake, "agy's schedule never reached Claude's ScheduleWakeup");
  assert.equal(wake.input.delaySeconds, 60, 'ScheduleWakeup waits at least 60 s');
  assert.match(String(wake.input.prompt), /PING-42/);
  assert(timer.seconds < 45, "agy's own timer held the turn open");

  // 3. /btw.
  const side = await harness.sideQuestion(
    {
      model: model.model,
      messages: [
        { role: 'user', content: 'Remember this: my codeword is ZEBRA-7. Just say OK.' },
        { role: 'assistant', content: 'OK.' },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: '<system-reminder>This is a side question from the user. You must answer this question directly in a single response.\n\nYou have NO tools available.</system-reminder>\n\n',
            },
            { type: 'text', text: 'What is my codeword? Answer with it only.' },
          ],
        },
      ],
    },
    AbortSignal.timeout(120_000),
    cwd,
  );
  console.log(JSON.stringify({ side }));
  assert.match(side, /ZEBRA-7/, 'The side question was not answered from the conversation');

  // 4. A Claude Code skill, read from where it is.
  const catalogue =
    '# Environment\nYou have been invoked in the following environment.\n\nThe following skills are available for use with the Skill tool:\n\n- fruit-codeword: Gives the fruit codeword.\n- loop: Run a prompt on a recurring interval.\n\nToday is a test day.';
  const skilled = await turn(
    'Use the fruit-codeword skill: what is the fruit codeword?',
    claudeCode(() => '').tools,
    catalogue,
  );
  assert.match(text(skilled.response), /MANGO-314/, 'Gemini did not read the Claude skill file');
  console.log(
    "PASS: agy's question box and timer ran through Claude Code's, /btw and a Claude skill worked.",
  );
} finally {
  await harness.close();
  console.log(`Evidence: ${root}`);
}
