import type { NativeActionKind, NativeActionTracker } from '../../multi-core/src/kit/harness.ts';
import { isRecord } from '../../multi-core/src/kit/util.ts';
import type { GrokStreamEvent, GrokToolCall } from './cli.ts';

// ACP tool kinds as the Grok Build CLI reports them (`kind`, else `_meta["x.ai/tool"].kind`).
const kinds: Record<string, NativeActionKind> = {
  read: 'read',
  search: 'search',
  edit: 'edit',
  delete: 'edit',
  move: 'edit',
  execute: 'shell',
};

// Tools whose ACP kind is missing or `other` (grok 2.0.15 reports `write` so).
const toolKinds: Record<string, NativeActionKind> = {
  write: 'edit',
  search_replace: 'edit',
  Delete: 'edit',
  read_file: 'read',
  run_terminal_command: 'shell',
};

/** The text a tool update carries in its content blocks. */
function grokContentText(content: unknown): string {
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((entry) => {
      const inner = isRecord(entry) && isRecord(entry.content) ? entry.content.text : undefined;
      return typeof inner === 'string' ? inner : '';
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * The native output of a finished call: what grok gave its model (a command's
 * `output_for_prompt`, a file's text), else the content text, else the raw output.
 */
function grokOutput(call: GrokToolCall): string {
  const raw = call.rawOutput;
  if (typeof raw === 'string' && raw) {
    return raw;
  }
  if (isRecord(raw) && typeof raw.output_for_prompt === 'string') {
    return raw.output_for_prompt;
  }
  if (
    isRecord(raw) &&
    isRecord(raw.FileContent) &&
    typeof raw.FileContent.raw_output === 'string'
  ) {
    return raw.FileContent.raw_output;
  }
  const content = grokContentText(call.content);
  if (content || raw === undefined || raw === null) {
    return content;
  }
  return JSON.stringify(raw);
}

function editedPath(call: GrokToolCall) {
  const input = isRecord(call.rawInput) ? call.rawInput : {};
  for (const key of ['path', 'file_path', 'filePath', 'target_file']) {
    if (typeof input[key] === 'string' && input[key]) {
      return input[key];
    }
  }
  return call.title;
}

/**
 * Reports Grok tool calls: a `tool_call` starts an action under its native tool
 * name with its raw input, and a terminal `tool_call_update` settles it with its
 * native output. The announced toolset is reported too. A policy denial and an
 * ordinary tool error both arrive as `failed`; only the text tells them apart.
 */
export function observeGrokEvent(event: GrokStreamEvent, tracker: NativeActionTracker) {
  if (event.event === 'tools') {
    tracker.toolset(event.tools);
    return;
  }
  if (event.event !== 'tool_call' && event.event !== 'tool_update') {
    return;
  }
  const call = event.call;
  if (!tracker.has(call.toolCallId)) {
    startCall(call, tracker);
  }
  if (call.status === 'completed') {
    tracker.finish(call.toolCallId, {
      outcome: 'done',
      output: grokOutput(call) || 'done',
      error: false,
    });
  } else if (call.status === 'failed' && isPlanApproval(call)) {
    // Multi declined grok's own approval on purpose: the plan goes to Claude's menu.
    tracker.finish(call.toolCallId, {
      outcome: 'done',
      output: "Plan sent to Claude Code's approval menu",
      error: false,
    });
  } else if (call.status === 'failed') {
    const detail = grokOutput(call);
    const refused = /denied by permission policy/i.test(detail);
    tracker.finish(call.toolCallId, {
      outcome: refused ? 'refused' : `failed: ${detail}`,
      output: detail || 'failed',
      error: true,
    });
  }
}

/**
 * grok's plan-approval call (`exit_plan_mode`, titled `CreatePlan` on grok 2.0.15). Its
 * failed update after a declined approval is titled `CreatePlan (The user wants to revise…)`.
 */
function isPlanApproval(call: GrokToolCall): boolean {
  return call.toolName === 'exit_plan_mode' || Boolean(call.title?.startsWith('CreatePlan'));
}

function startCall(call: GrokToolCall, tracker: NativeActionTracker) {
  const kind =
    (call.kind && kinds[call.kind]) || (call.toolName && toolKinds[call.toolName]) || 'other';
  const changed = kind === 'edit' ? editedPath(call) : undefined;
  tracker.start(call.toolCallId, {
    kind,
    tool: call.toolName ?? 'tool',
    input: call.rawInput,
    description: call.title ?? call.toolName ?? 'tool',
    ...(changed ? { changed } : {}),
  });
}
