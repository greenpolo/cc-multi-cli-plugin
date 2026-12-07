// Claude Code's `<task-notification>`: how it tells a main agent that a background agent
// it started has stopped. A native run that started one through `call` waits for it.

import type { MessagesRequest } from '../server/messages.ts';
import { isRecord } from '../util/record.ts';

/** One background task's report, as Claude Code writes it. */
export interface TaskNotice {
  /** The agent's id: what SendMessage `to` and TaskStop `task_id` name. */
  taskId: string;
  /** The tool use that started it, when Claude Code names one. */
  toolUseId?: string;
  /** `completed`, `failed`, `killed`, or another status Claude Code adds. */
  status: string;
  summary: string;
  /** The agent's last reply. */
  result: string;
  /** Claude Code's transcript of the agent. */
  outputFile?: string;
}

const block = /<task-notification>([\s\S]*?)<\/task-notification>/g;

function field(body: string, name: string): string | undefined {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body);
  return match?.[1].trim();
}

/** The notices in one text, in order. */
function noticesIn(text: string): TaskNotice[] {
  return [...text.matchAll(block)].flatMap(([, body]) => {
    const taskId = field(body, 'task-id');
    if (!taskId) {
      return [];
    }
    const toolUseId = field(body, 'tool-use-id');
    const outputFile = field(body, 'output-file');
    return [
      {
        taskId,
        ...(toolUseId ? { toolUseId } : {}),
        status: field(body, 'status') ?? 'completed',
        summary: field(body, 'summary') ?? '',
        result: field(body, 'result') ?? '',
        ...(outputFile ? { outputFile } : {}),
      },
    ];
  });
}

function texts(content: unknown): string[] {
  if (typeof content === 'string') {
    return [content];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  return content.flatMap((item) =>
    isRecord(item) && item.type === 'text' && typeof item.text === 'string' ? [item.text] : [],
  );
}

/**
 * The notices Claude Code sent since the main agent's last reply: in the user turn it
 * wakes an idle agent with, or in turns it adds at a tool round.
 */
export function requestNotices(body: MessagesRequest): TaskNotice[] {
  const messages = body.messages ?? [];
  const lastAssistant = messages.findLastIndex((message) => message.role === 'assistant');
  return messages
    .slice(lastAssistant + 1)
    .flatMap((message) => texts(message.content))
    .flatMap(noticesIn);
}

/**
 * Whether the turn since the main agent's last reply says anything besides notices and
 * Claude Code's own reminders: a person's prompt, which a waiting run cannot take.
 */
export function promptBesideNotices(body: MessagesRequest): boolean {
  const messages = body.messages ?? [];
  const lastAssistant = messages.findLastIndex((message) => message.role === 'assistant');
  const turn = messages.slice(lastAssistant + 1).filter((message) => message.role === 'user');
  // An image or a document is a prompt, text or none.
  const attached = turn.some(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some(
        (block) => isRecord(block) && (block.type === 'image' || block.type === 'document'),
      ),
  );
  return (
    attached ||
    turn
      .flatMap((message) => texts(message.content))
      .some((text) =>
        text
          .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
          .replace(/<task-notification>[\s\S]*?<\/task-notification>/g, '')
          .trim(),
      )
  );
}
