import type { MessagesRequest } from '../../multi-core/src/kit/adapter.ts';
import {
  harnessHistoryHash,
  type OfferedTools,
  prepareNativePrompt,
} from '../../multi-core/src/kit/harness.ts';
import { relayNote } from './tool-relay.ts';

const PREAMBLE =
  'You are the Antigravity coding agent displayed inside Claude Code. Complete the task ' +
  'using your native tools and permissions, verify changes, and report results and any ' +
  'denied actions. Previously recorded actions are complete; do not repeat them.';

/**
 * A custom agent's body is agy's system prompt for the run and says who the agent is, so
 * the identity line is left out; Claude Code sends a custom agent nothing in its place.
 */
const AGENT_PREAMBLE =
  'Complete the task using your native tools and permissions. Previously recorded actions ' +
  'are complete; do not repeat them.';

/** Cache markers are transport metadata; moving them must not fork native history. */
export function antigravityHistoryHash(messages: MessagesRequest['messages']): string {
  return harnessHistoryHash(messages);
}

/**
 * Convert Messages context into one authenticated agy prompt: a fixed preamble plus the
 * conversation text. `agy` applies its own system prompt and reads the repo's AGENTS.md
 * natively, so Claude's `system` is never forwarded: a custom agent's own body reaches agy
 * as an agy agent instead (`agents.ts`). Native tools stay in agy.
 */
export function prepareAntigravityRequest(
  body: MessagesRequest,
  model = body.model ?? '',
  { customAgent = false, tools }: { customAgent?: boolean; tools?: OfferedTools } = {},
) {
  // Claude's tool, skill, MCP and agent catalogues name capabilities agy cannot call. The
  // agent types stay when agy is offered Claude Code's Agent tool, which chooses among them.
  const prepared = prepareNativePrompt(body, {
    provider: 'Antigravity',
    preamble: [customAgent ? AGENT_PREAMBLE : PREAMBLE, relayNote(tools)].filter(Boolean).join(' '),
    stripCatalogues: true,
    keepAgentTypes: tools?.names.includes('Agent') ?? false,
    dropEmptyTurns: true,
  });
  return { ...prepared, model };
}
