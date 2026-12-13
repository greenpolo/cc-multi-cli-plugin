import type { MessagesRequest } from '../../multi-core/src/kit/adapter.ts';
import { harnessHistoryHash, prepareNativePrompt } from '../../multi-core/src/kit/harness.ts';

const PREAMBLE =
  'You are the Grok Build coding agent displayed inside Claude Code. Complete the task ' +
  'using your native tools and permissions, verify changes, and report results and any ' +
  'denied actions. Previously recorded actions are complete; do not repeat them.';

/**
 * Cache markers are transport metadata; moving them must not fork native history.
 * Identity follows the prompt actually typed, so every reminder is stripped from it:
 * a retry that only carries a fresh reminder — a new catalogue, a recalculated memory
 * recall, an updated environment block — is the same request, and must not run twice.
 */
export function grokHistoryHash(messages: MessagesRequest['messages']): string {
  return harnessHistoryHash(messages, { stripReminders: true });
}

/**
 * Convert Messages context into one authenticated Grok prompt: a fixed preamble plus
 * the conversation text. The CLI applies its own system prompt and reads the repo's
 * AGENTS.md natively, so Claude's `system` is never forwarded. Native tools stay in
 * the CLI. Claude's deferred-tool, skill, MCP and subagent catalogues describe
 * capabilities this provider cannot call and are dropped; everything else — the
 * project's own instructions, Auto Mode notices, hook output and recalled memories —
 * is forwarded, since the CLI reaches none of it any other way.
 * `native-grok-request.test.ts` pins both halves against a live session's captured
 * reminder blocks, so a Claude Code rename fails a test instead of silently dropping
 * or forwarding the wrong thing.
 */
export function prepareGrokRequest(body: MessagesRequest, model = body.model ?? '') {
  const prepared = prepareNativePrompt(withoutPlanReminders(body), {
    provider: 'Grok',
    preamble: PREAMBLE,
    stripCatalogues: true,
    dropEmptyTurns: true,
  });
  return { ...prepared, model };
}

const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
/** Claude Code's plan-mode reminders: they ask for a Write to Claude's own plan file. */
const PLAN_MODE = /Plan mode is active|Plan mode still active|Plan File Info/i;

/**
 * grok plans in its own Plan mode, whose approval Multi turns into Claude's plan menu.
 * Claude's plan-mode reminder tells the model to write the plan to Claude's plan file
 * with Claude's Write tool, which grok's Plan refuses: it costs model calls and nothing
 * else, so it is not forwarded.
 */
function withoutPlanReminders(body: MessagesRequest): MessagesRequest {
  const strip = (text: string) =>
    text.replace(REMINDER, (block) => (PLAN_MODE.test(block) ? '' : block));
  const messages = body.messages?.map((message) => {
    if (message.role !== 'user') {
      return message;
    }
    if (typeof message.content === 'string') {
      return { ...message, content: strip(message.content) };
    }
    return {
      ...message,
      content: message.content.map((block) =>
        block.type === 'text' && typeof block.text === 'string'
          ? { ...block, text: strip(block.text) }
          : block,
      ),
    };
  });
  return messages ? { ...body, messages } : body;
}
