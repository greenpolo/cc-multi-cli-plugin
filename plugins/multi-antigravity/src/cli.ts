import { NativeCliError, nativeEnvironment } from '../../multi-core/src/kit/harness.ts';
import { isRecord } from '../../multi-core/src/kit/util.ts';

type AntigravityStatus =
  | 'SUCCESS'
  | 'ERROR'
  | 'CANCELED'
  | 'INTERRUPTED'
  | 'INVALID'
  | 'WAITING'
  | 'RUNNING';

export interface AntigravityUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

interface AntigravityInit {
  cwd?: string;
  tools?: string[];
  permission_mode?: string;
  model?: string;
  agent?: string;
  [key: string]: unknown;
}

interface AntigravityStepUpdate {
  conversation_id?: string;
  step_index?: number;
  state?: string;
  step_type?: string;
  tool_name?: string;
  text_delta?: string;
  duration_seconds?: number;
  usage?: AntigravityUsage;
  tool_info?: Record<string, unknown>;
  subagent_info?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AntigravityResult {
  conversation_id: string;
  status: AntigravityStatus;
  response: string;
  error?: string;
  duration_seconds?: number;
  num_turns?: number;
  usage?: AntigravityUsage;
  [key: string]: unknown;
}

export type AntigravityStreamEvent =
  | { event: 'init'; conversation_id: string; init: AntigravityInit }
  | { event: 'step_update'; step_update: AntigravityStepUpdate }
  | { event: 'result'; result: AntigravityResult };

export interface AntigravityRunResult {
  result: AntigravityResult;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

/** agy's own failure codes. */
type AntigravityCliCode = 'spawn' | 'output_limit' | 'parse' | 'no_terminal_result' | 'aborted';

/** agy's own failures, so a caller can tell them from another provider's. */
export class AntigravityCliError extends NativeCliError {
  constructor(
    message: string,
    code: AntigravityCliCode,
    details: {
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
      stderr?: string;
      systemCode?: string;
    } = {},
  ) {
    super(message, code, details);
    this.name = 'AntigravityCliError';
  }
}

/**
 * One agy NDJSON line as an event: undefined for a blank line or an event agy adds later,
 * an error for a malformed one. Sequencing is the caller's: a one-shot run and a
 * long-lived conversation check it differently.
 */
export function decodeAntigravityLine(line: string): AntigravityStreamEvent | undefined {
  if (!line.trim()) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (error) {
    throw new AntigravityCliError(`Invalid agy NDJSON event: ${String(error)}`, 'parse');
  }
  if (!isRecord(value) || typeof value.event !== 'string') {
    throw new AntigravityCliError('Invalid agy NDJSON event envelope', 'parse');
  }
  if (value.event === 'init') {
    const init = record(value.init);
    if (!init || typeof value.conversation_id !== 'string') {
      throw new AntigravityCliError('Invalid agy init event', 'parse');
    }
    return { event: 'init', conversation_id: value.conversation_id, init };
  }
  if (value.event === 'step_update') {
    const stepUpdate = record(value.step_update);
    if (!stepUpdate) {
      throw new AntigravityCliError('Invalid agy step_update event', 'parse');
    }
    return { event: 'step_update', step_update: stepUpdate };
  }
  if (value.event === 'result') {
    const result = parseResult(value.result);
    if (!result) {
      throw new AntigravityCliError('Invalid agy result event', 'parse');
    }
    return { event: 'result', result };
  }
  return undefined;
}

export function antigravityEnvironment(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return nativeEnvironment({
    overrides,
    drop: [
      'ANTHROPIC_',
      'OPENAI_',
      'CURSOR_',
      'OPENCODE_',
      // An API key here would move agy from the account login to metered API billing.
      'GEMINI_API_KEY',
      'GOOGLE_GEMINI_BASE_URL',
      'MULTI_GATEWAY_TOKEN',
    ],
  });
}

export function matchesConversation(
  value: Record<string, unknown>,
  conversationId: string | undefined,
) {
  return typeof value.conversation_id !== 'string' || value.conversation_id === conversationId;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

/** agy's usage record, on a `result` or on one `agent_response` step (that call's own). */
export function parseAntigravityUsage(value: unknown): AntigravityUsage | undefined {
  const usage = record(value);
  if (!usage) {
    return undefined;
  }
  const parsed: AntigravityUsage = {};
  for (const key of [
    'input_tokens',
    'output_tokens',
    'thinking_tokens',
    'cache_read_tokens',
    'total_tokens',
  ] as const) {
    if (typeof usage[key] === 'number' && Number.isSafeInteger(usage[key]) && usage[key] >= 0) {
      parsed[key] = usage[key];
    }
  }
  return parsed;
}

function parseResult(value: unknown): AntigravityResult | undefined {
  const result = record(value);
  if (
    !result ||
    typeof result.conversation_id !== 'string' ||
    typeof result.status !== 'string' ||
    !isStatus(result.status) ||
    typeof result.response !== 'string'
  ) {
    return undefined;
  }
  return {
    ...result,
    conversation_id: result.conversation_id,
    status: result.status,
    response: result.response,
    usage: parseAntigravityUsage(result.usage),
  };
}

function isStatus(value: string): value is AntigravityStatus {
  return ['SUCCESS', 'ERROR', 'CANCELED', 'INTERRUPTED', 'INVALID', 'WAITING', 'RUNNING'].includes(
    value as AntigravityStatus,
  );
}
