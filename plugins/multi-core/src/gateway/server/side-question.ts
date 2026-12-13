import type { MessagesRequest } from './messages.ts';

/**
 * Claude Code's `/btw` side question: a one-off fork of the conversation that has no tools
 * and whose answer never joins it. Claude Code opens the question's message with this
 * reminder (Claude Code 2.1.337); its request headers name it no differently from a turn.
 */
const SIDE_QUESTION = '<system-reminder>This is a side question from the user.';

export function isSideQuestion(body: MessagesRequest): boolean {
  const last = body.messages?.at(-1);
  if (last?.role !== 'user') {
    return false;
  }
  if (typeof last.content === 'string') {
    return last.content.trimStart().startsWith(SIDE_QUESTION);
  }
  const first = last.content[0];
  return (
    first?.type === 'text' &&
    typeof first.text === 'string' &&
    first.text.trimStart().startsWith(SIDE_QUESTION)
  );
}
