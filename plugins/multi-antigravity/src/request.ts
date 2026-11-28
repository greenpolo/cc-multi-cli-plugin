import type { MessagesRequest } from '../../multi-core/src/kit/adapter.ts';
import { harnessHistoryHash, prepareNativePrompt } from '../../multi-core/src/kit/harness.ts';

const PREAMBLE =
  'You are the Antigravity coding agent displayed inside Claude Code. Complete the task ' +
  'using your native tools and permissions, verify changes, and report results and any ' +
  'denied actions. Previously recorded actions are complete; do not repeat them.';

/** Cache markers are transport metadata; moving them must not fork native history. */
export function antigravityHistoryHash(messages: MessagesRequest['messages']): string {
  return harnessHistoryHash(messages);
}

/**
 * Convert Messages context into one authenticated agy prompt: a fixed preamble plus the
 * conversation text. `agy` applies its own system prompt and reads the repo's AGENTS.md
 * natively, so Claude's `system` is never forwarded. Native tools stay in agy.
 */
export function prepareAntigravityRequest(body: MessagesRequest, model = body.model ?? '') {
  // Claude's tool, skill, MCP and agent catalogues name capabilities agy cannot call.
  const prepared = prepareNativePrompt(body, {
    provider: 'Antigravity',
    preamble: PREAMBLE,
    stripCatalogues: true,
    dropEmptyTurns: true,
  });
  return { ...prepared, model };
}
