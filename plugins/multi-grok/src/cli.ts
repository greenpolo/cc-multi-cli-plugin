import { NativeCliError, nativeEnvironment } from '../../multi-core/src/kit/harness.ts';

/**
 * What one Grok Build turn reports, as the ACP client (`acp.ts`) reads it from
 * `grok agent --no-leader stdio` (grok 2.0.15). Tool calls keep ACP's own shape.
 */

export interface GrokUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  reasoning_tokens?: number;
  total_tokens?: number;
}

export interface GrokToolCall {
  toolCallId: string;
  /** grok's own tool name (`run_terminal_command`, `read_file`, `spawn_subagent`, ...). */
  toolName?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
}

export interface GrokResult {
  sessionId: string;
  stopReason: string;
  usage?: GrokUsage;
  /** Model calls in the turn. */
  turns?: number;
  /** The last model call's context, in tokens. */
  context?: number;
  /** The plan grok proposed in Plan mode (its approval request), Markdown. */
  plan?: string;
}

export type GrokStreamEvent =
  | { event: 'tools'; tools: readonly string[] }
  | { event: 'thought'; text: string }
  | { event: 'text'; text: string }
  | { event: 'tool_call'; call: GrokToolCall }
  | { event: 'tool_update'; call: GrokToolCall };

/** grok's own session modes. */
export type GrokMode = 'default' | 'plan';

export interface GrokRunResult {
  result: GrokResult;
  stderr: string;
}

/** Grok's own failure vocabulary, on top of the shared native-CLI error. */
export class GrokCliError extends NativeCliError {
  declare readonly code: 'spawn' | 'output_limit' | 'parse' | 'no_terminal_result' | 'aborted';

  constructor(
    message: string,
    code: GrokCliError['code'],
    details: {
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
      stderr?: string;
      systemCode?: string;
    } = {},
  ) {
    super(message, code, details);
    this.name = 'GrokCliError';
  }
}

/** Credentials of other providers never reach the native CLI. */
export function grokEnvironment(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return nativeEnvironment({
    overrides,
    // An API key silently outranks the account sign-in and moves billing from the
    // subscription to metered xAI credit. This bridge runs on the account sign-in.
    drop: [
      'ANTHROPIC_',
      'OPENAI_',
      'CURSOR_',
      'OPENCODE_',
      'GEMINI_API_KEY',
      'MULTI_GATEWAY_TOKEN',
      'XAI_API_KEY',
      'GROK_CODE_XAI_API_KEY',
    ],
    extra: { NO_COLOR: '1' },
  });
}
