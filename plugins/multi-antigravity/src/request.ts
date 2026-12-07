import type { MessagesRequest } from '../../multi-core/src/kit/adapter.ts';
import { harnessHistoryHash, prepareNativePrompt } from '../../multi-core/src/kit/harness.ts';

const PREAMBLE =
  'You are the Antigravity coding agent displayed inside Claude Code. Complete the task ' +
  'using your native tools and permissions, verify changes, and report results and any ' +
  'denied actions. Previously recorded actions are complete; do not repeat them.';

/**
 * A Plan turn is agy's own `/plan`: it explores, may ask, and writes its implementation plan
 * for the user to approve, so the preamble asks for no change or verification.
 */
const PLAN_PREAMBLE =
  'You are the Antigravity coding agent displayed inside Claude Code. The user reviews ' +
  'your implementation plan in Claude Code before any change is made. Previously recorded ' +
  'actions are complete; do not repeat them.';

const AGENT_PLAN_PREAMBLE =
  'The user reviews your implementation plan before any change is made. Previously ' +
  'recorded actions are complete; do not repeat them.';

/**
 * Claude's plan-mode reminder tells Claude to write its own plan file and call
 * ExitPlanMode, neither of which agy has; agy's `/plan` takes its place, and the gateway
 * delivers agy's plan to Claude's approval itself.
 */
const CLAUDE_PLAN_REMINDER =
  /<system-reminder>(?:(?!<\/system-reminder>)[\s\S])*?Plan mode (?:is |still )?active[\s\S]*?<\/system-reminder>/g;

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
  { customAgent = false, plan = false }: { customAgent?: boolean; plan?: boolean } = {},
) {
  // Claude's tool, skill, MCP and agent catalogues name capabilities agy cannot call. Claude
  // Code's agent types reach agy as its own subagents instead (`stand-ins.ts`).
  const prepared = prepareNativePrompt(body, {
    provider: 'Antigravity',
    preamble: preamble(customAgent, plan),
    stripCatalogues: true,
    dropEmptyTurns: true,
  });
  if (plan) {
    prepared.prompt = prepared.prompt.replace(CLAUDE_PLAN_REMINDER, '');
  }
  return { ...prepared, model };
}

function preamble(customAgent: boolean, plan: boolean): string {
  if (plan) {
    return customAgent ? AGENT_PLAN_PREAMBLE : PLAN_PREAMBLE;
  }
  return customAgent ? AGENT_PREAMBLE : PREAMBLE;
}
