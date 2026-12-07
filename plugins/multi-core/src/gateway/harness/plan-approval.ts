import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type {
  ContentBlock,
  Emit,
  MessagesRequest,
  MessagesResponse,
  RequestMessage,
} from '../server/messages.ts';
import { atomicWriteFile } from '../util/atomic-write.ts';

/**
 * A native CLI plans in its own way (Antigravity: `/plan` and its implementation plan
 * artifact) and cannot call Claude's tools. When such a run ends in Plan with a plan, the
 * gateway closes the reply with Claude Code's own `ExitPlanMode`, so the user approves or
 * revises it in Claude's own menu and Claude Code switches the mode. It is the gateway's
 * delivery of the run's plan, not a replay of a native tool event, like the hand-back.
 */
const EXIT_PLAN_MODE = 'ExitPlanMode';
const issued = /^toolu_multi_plan_[0-9a-f]{32}$/;
const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
/** Plan mode's reminder names the session's plan file in one of these sentences. */
const PLAN_FILE =
  /(?:A plan file already exists at|You should create your plan at|Read-only except plan file \(?) ?(\S+?\.md)\b/g;

function blocks(message: RequestMessage): ContentBlock[] {
  return typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : message.content;
}

function reminders(body: MessagesRequest): string[] {
  return (body.messages ?? []).flatMap((message) =>
    blocks(message).flatMap((block) =>
      block.type === 'text' && typeof block.text === 'string'
        ? (block.text.match(SYSTEM_REMINDER) ?? [])
        : [],
    ),
  );
}

/** Claude Code offers `ExitPlanMode` in the request's tools, or lists it as a deferred tool. */
export function planApprovalOffered(body: MessagesRequest): boolean {
  if (body.tools?.some((tool) => tool.name === EXIT_PLAN_MODE)) {
    return true;
  }
  return reminders(body).some(
    (reminder) => /deferred tools/i.test(reminder) && /^ExitPlanMode$/m.test(reminder),
  );
}

/**
 * The plan file Claude Code named for this session, from its newest plan-mode reminder.
 * Only system-reminder blocks are read, and only an absolute Markdown path: the gateway
 * writes where Claude itself would write the plan.
 */
function claudePlanFile(body: MessagesRequest, platform = process.platform) {
  const lib = platform === 'win32' ? path.win32 : path.posix;
  let found: string | undefined;
  for (const reminder of reminders(body)) {
    for (const match of reminder.matchAll(PLAN_FILE)) {
      const candidate = match[1]?.replace(/[).,]+$/, '');
      if (candidate && lib.isAbsolute(candidate) && candidate.endsWith('.md')) {
        found = candidate;
      }
    }
  }
  return found;
}

/**
 * The run's last reply, closed with `ExitPlanMode`. Where the session has a plan file, the
 * plan is written there first, as Claude writes it before it calls the tool, and Claude
 * Code reads it from disk (Ctrl+G edits it); a session without one takes the plan inline.
 */
export async function withPlanApproval(
  reply: MessagesResponse,
  body: MessagesRequest,
  platform = process.platform,
): Promise<MessagesResponse> {
  const plan = reply.multi_plan;
  if (!plan) {
    return reply;
  }
  const file = claudePlanFile(body, platform);
  if (file) {
    await mkdir(path.dirname(file), { recursive: true });
    await atomicWriteFile(file, plan.endsWith('\n') ? plan : `${plan}\n`, { platform });
  }
  const block = {
    type: 'tool_use' as const,
    id: `toolu_multi_plan_${randomUUID().replaceAll('-', '')}`,
    name: EXIT_PLAN_MODE,
    input: file ? {} : { plan },
  };
  return { ...reply, content: [...reply.content, block], stop_reason: 'tool_use' };
}

/** Streams the closing `ExitPlanMode` after the reply's text, before the terminal event. */
export function emitPlanApproval(emit: Emit, response: MessagesResponse): void {
  const block = response.content.at(-1);
  if (block?.type !== 'tool_use' || block.name !== EXIT_PLAN_MODE || !issued.test(block.id)) {
    return;
  }
  const index = response.content.length - 1;
  emit('content_block_start', { index, content_block: { ...block, input: {} } });
  emit('content_block_delta', {
    index,
    delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
  });
  emit('content_block_stop', { index });
}

/**
 * The next request carries the gateway's `ExitPlanMode` and Claude Code's answer. The call
 * is the gateway's own, so it leaves the native history (the recorded reply never held it);
 * the answer stays: it is the user's approval or feedback, and reaches the CLI as text.
 */
export function withoutPlanApprovalCalls(body: MessagesRequest): MessagesRequest {
  const messages = body.messages;
  if (!Array.isArray(messages)) {
    return body;
  }
  let changed = false;
  const cleaned = messages.map((message) => {
    if (message.role !== 'assistant' || typeof message.content === 'string') {
      return message;
    }
    const content = message.content.filter(
      (block) =>
        !(
          block.type === 'tool_use' &&
          block.name === EXIT_PLAN_MODE &&
          typeof block.id === 'string' &&
          issued.test(block.id)
        ),
    );
    if (content.length === message.content.length) {
      return message;
    }
    changed = true;
    return {
      ...message,
      content: content.length ? content : [{ type: 'text', text: 'Plan ready.' }],
    };
  });
  return changed ? { ...body, messages: cleaned } : body;
}
