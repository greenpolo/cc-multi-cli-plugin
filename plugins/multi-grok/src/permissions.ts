import {
  nativeMode,
  nativeRules,
  type PermissionContext,
} from '../../multi-core/src/kit/adapter.ts';
import { GROK_TOOLS, type GrokToolCheck } from './acp.ts';
import type { GrokMode } from './cli.ts';

/** grok's native tools reachable from each mapped Claude tool. */
const TOOL_MAP = {
  Read: ['read_file', 'list_dir'],
  Grep: ['grep'],
  Glob: ['glob'],
  Bash: ['run_terminal_command'],
  Write: ['write', 'Delete'],
  Edit: ['search_replace', 'Delete'],
  WebFetch: ['web_fetch'],
  WebSearch: ['web_search'],
} as const satisfies Record<string, readonly string[]>;

/** Planning state and the plan itself have no effect outside the native session. */
const ALWAYS_GRANTED = new Set<string>(['todo_write', 'exit_plan_mode', 'ask_user_question']);

const MAPPED = new Set<string>(Object.values(TOOL_MAP).flat());

/**
 * grok's own tools that no Claude tool maps to: its subagents, MCP broker, feedback and
 * media. They belong to the person's grok setup, so they run unless an explicit tool list
 * (an agent type's `tools`, or `--tools`) leaves them out.
 */
const UNMAPPED = GROK_TOOLS.filter((tool) => !MAPPED.has(tool) && !ALWAYS_GRANTED.has(tool));

export interface GrokPolicy {
  mode: GrokMode;
  /** Native tools Claude's rules keep out of this turn. */
  refused: string[];
  /** Said only where the run differs from Claude's own behaviour. */
  notice?: string;
}

/** Native tools Claude's rules leave out: denied, or missing from an explicit tool list. */
function refusedTools(context: PermissionContext): string[] {
  const { allowed, denied } = nativeRules(context);
  const excluded = (claudeTool: string) =>
    denied.has(claudeTool) || (allowed !== undefined && !allowed.has(claudeTool));
  // A native tool two Claude tools reach (Delete) runs only when neither is left out.
  const refused = new Set<string>(
    Object.entries(TOOL_MAP).flatMap(([claudeTool, natives]) =>
      excluded(claudeTool) ? natives : [],
    ),
  );
  if (allowed !== undefined) {
    for (const tool of UNMAPPED) {
      refused.add(tool);
    }
  }
  return GROK_TOOLS.filter((tool) => refused.has(tool));
}

/** Grok Build runs Plan in its own plan mode and every other Claude mode as Bypass. */
export function grokPermissionPolicy(context: PermissionContext): GrokPolicy {
  const mode: GrokMode = nativeMode(context.permissionMode).mode === 'plan' ? 'plan' : 'default';
  const mcpDenied = [...nativeRules(context).denied].some((rule) => rule.startsWith('mcp__'));
  const notice =
    [
      mcpDenied ? "Claude's MCP rules do not reach Grok's own MCP servers." : undefined,
      nativeMode(context.permissionMode).notice,
      context.notice,
    ]
      .filter(Boolean)
      .join(' ') || undefined;
  return { mode, refused: refusedTools(context), notice };
}

/** A summary turn runs with no way to touch the workspace. */
export function grokCompactionPolicy(): GrokPolicy {
  return {
    mode: 'plan',
    refused: GROK_TOOLS.filter((tool) => tool !== 'todo_write'),
    notice: 'Compaction summary; native tools disabled.',
  };
}

/** The per-call check grok's `pre_tool_use` hook asks. */
export function grokToolCheck(policy: GrokPolicy): GrokToolCheck {
  const refused = new Set(policy.refused);
  return (tool) =>
    refused.has(tool)
      ? `Denied by permission policy: Claude's rules leave out ${tool}.`
      : undefined;
}
