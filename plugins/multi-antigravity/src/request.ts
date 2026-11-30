import type { MessagesRequest } from '../../multi-core/src/kit/adapter.ts';
import { harnessHistoryHash, prepareNativePrompt } from '../../multi-core/src/kit/harness.ts';

const PREAMBLE =
  'You are the Antigravity coding agent displayed inside Claude Code. Complete the task ' +
  'using your native tools and permissions, verify changes, and report results and any ' +
  'denied actions. Previously recorded actions are complete; do not repeat them.';

/**
 * A custom agent's body says who the agent is, so the identity line is left out and the
 * body follows. Claude Code sends a custom agent nothing in its place.
 */
const AGENT_PREAMBLE =
  'Complete the task using your native tools and permissions. Previously recorded actions ' +
  'are complete; do not repeat them. Follow the agent instructions below for this whole ' +
  'conversation.';

function agentPreamble(instructions: string): string {
  return `${AGENT_PREAMBLE}\n\n<agent-instructions>\n${instructions}\n</agent-instructions>`;
}

/** Cache markers are transport metadata; moving them must not fork native history. */
export function antigravityHistoryHash(messages: MessagesRequest['messages']): string {
  return harnessHistoryHash(messages);
}

/**
 * Convert Messages context into one authenticated agy prompt: a fixed preamble plus the
 * conversation text. `agy` applies its own system prompt and reads the repo's AGENTS.md
 * natively, so Claude's `system` is never forwarded. A custom agent's own body opens the
 * prompt instead: agy can replace its system prompt only with `--agent`, which agy 1.5.17
 * and later bill at four times the quota per token
 * (google-antigravity/antigravity-cli#1890). Native tools stay in agy.
 */
export function prepareAntigravityRequest(
  body: MessagesRequest,
  model = body.model ?? '',
  { instructions }: { instructions?: string } = {},
) {
  // Claude's tool, skill, MCP and agent catalogues name capabilities agy cannot call.
  const prepared = prepareNativePrompt(body, {
    provider: 'Antigravity',
    preamble: instructions === undefined ? PREAMBLE : agentPreamble(instructions),
    stripCatalogues: true,
    dropEmptyTurns: true,
  });
  return { ...prepared, model };
}
