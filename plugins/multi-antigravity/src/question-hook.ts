import { pathToFileURL } from 'node:url';
import { requestClaudeCall, servedTools } from './claude-calls.ts';
import { agyAnswer, askUserQuestionCall } from './claude-translations.ts';

/**
 * agy's PostToolUse hook on `ask_question`. Run in the background, agy answers its own
 * question box at once ("User Skipped"); where Claude Code serves the turn, the question
 * goes to Claude's own question box instead, and the person's answer replaces agy's result
 * (`overwriteResult`). Without that, or where Claude's box cannot hold the question, agy's
 * own result stands and the hook says nothing.
 */

/** As long as agy waits for this hook (its `timeout` in `hooks.ts`), less a margin. */
const answerWaitMs = 6 * 60 * 60 * 1000 - 60_000;

async function main() {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
  }
  const folder = process.env.MULTI_ANTIGRAVITY_CALLS;
  if (!folder) {
    return;
  }
  const event: unknown = JSON.parse(input);
  const toolCall =
    event && typeof event === 'object' && 'toolCall' in event ? event.toolCall : undefined;
  const args = toolCall && typeof toolCall === 'object' && 'args' in toolCall ? toolCall.args : {};
  const call = askUserQuestionCall(args);
  if (!call || !(await servedTools(folder)).includes(call.tool)) {
    return;
  }
  const answer = await requestClaudeCall(folder, call, answerWaitMs);
  if (answer && !answer.isError) {
    console.log(JSON.stringify({ overwriteResult: agyAnswer(args, answer.text) }));
  } else if (answer) {
    console.log(JSON.stringify({ overwriteResult: `User did not answer: ${answer.text}` }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch {
    // agy's own result stands.
  }
}
