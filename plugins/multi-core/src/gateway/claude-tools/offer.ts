// Claude Code tools a native harness may call for its CLI, and the agent types Claude Code offers.

import { randomBytes } from 'node:crypto';
import type { MessagesRequest } from '../server/messages.ts';
import { isRecord } from '../util/record.ts';

/**
 * Claude Code tools a native harness calls for its CLI, each standing for one of the CLI's
 * own tools: its subagent tools (start one in the background, message it, stop it), its
 * question box (AskUserQuestion), and its timers (ScheduleWakeup, CronCreate). A call is
 * not run by the gateway: it becomes a real tool use in the run's reply, Claude Code runs
 * it as its own (its row, its permissions, its transcript, its UI), and the answer returns
 * to the harness. SendMessage and TaskStop come with Agent: Claude Code may defer them (no
 * schema in the request) yet runs them all the same. The others are called only where
 * Claude Code offers them (`OfferedTools.offers`): AskUserQuestion only in an interactive
 * session.
 */
export const HARNESS_TOOLS: readonly string[] = [
  'Agent',
  'SendMessage',
  'TaskStop',
  'AskUserQuestion',
  'ScheduleWakeup',
  'CronCreate',
];

/** What Claude Code answered a call with. */
export type ToolAnswer = { text: string; isError: boolean };

/** One agent type Claude Code's Agent tool offers, as its description lists it. */
export interface AgentType {
  name: string;
  description: string;
}

/** The offer of one native run whose request Claude Code sent its Agent tool. */
export type OfferedTools = {
  /** Calls one of `HARNESS_TOOLS` as a real tool use in the run's reply; settles with Claude Code's answer. */
  call: (name: string, input: Record<string, unknown>) => Promise<ToolAnswer>;
  /** The agent types the Agent tool offers. */
  agentTypes: readonly AgentType[];
  /** Whether Claude Code offers this tool to the run's request, in full or deferred. */
  offers: (name: string) => boolean;
};

const DEFERRED_TOOLS = /deferred tools are now available/i;

/**
 * The tools Claude Code offers a request: those it declares, and those its deferred-tools
 * reminder lists one name per line (run all the same when called by name).
 */
export function offeredToolNames(body: MessagesRequest): Set<string> {
  const names = new Set<string>();
  for (const tool of body.tools ?? []) {
    if (isRecord(tool) && typeof tool.name === 'string') {
      names.add(tool.name);
    }
  }
  for (const reminder of deferredReminders(body)) {
    for (const line of reminder.split(/\r?\n/)) {
      if (/^[A-Z][A-Za-z0-9_]*$/.test(line.trim())) {
        names.add(line.trim());
      }
    }
  }
  return names;
}

function deferredReminders(body: MessagesRequest): string[] {
  return (body.messages ?? [])
    .filter((message) => message.role === 'user' || message.role === 'system')
    .flatMap((message) => textsOf(message.content))
    .flatMap((text) => text.match(/<system-reminder>[\s\S]*?<\/system-reminder>/g) ?? [])
    .filter((reminder) => DEFERRED_TOOLS.test(reminder));
}

const AGENT_LINE = /^- ([A-Za-z0-9][\w:.-]*): (.+)$/;
const AGENT_LIST = 'Available agent types for the Agent tool:';
const AGENT_HEADING = /Available agent types for the Agent tool:/g;

function textsOf(content: unknown): string[] {
  if (typeof content === 'string') {
    return [content];
  }
  return Array.isArray(content)
    ? content.flatMap((block) =>
        isRecord(block) && typeof block.text === 'string' ? [block.text] : [],
      )
    : [];
}

/** The `- name: description` lines right after `heading`'s last match in `text`. */
function listedTypes(text: string, heading: RegExp): AgentType[] {
  const found = [...text.matchAll(heading)].at(-1);
  if (found?.index === undefined) {
    return [];
  }
  const types: AgentType[] = [];
  const lines = text
    .slice(found.index + found[0].length)
    .split(/\r?\n/)
    .slice(1);
  for (const line of lines) {
    const match = AGENT_LINE.exec(line);
    if (!match) {
      if (types.length) {
        break;
      }
      if (line.trim()) {
        return types;
      }
      continue;
    }
    if (!types.some((type) => type.name === match[1])) {
      types.push({ name: match[1], description: match[2].trim() });
    }
  }
  return types;
}

/**
 * The agent types Claude Code offers. Claude Code 2.1.329 and later list them in a system
 * message ("Available agent types for the Agent tool:", one `- name: description` line
 * each); earlier releases listed them in the Agent tool's own description. Only Claude
 * Code's own text is read: the system prompt and system messages first, then the user
 * turns it adds reminders to, never a reply.
 */
export function agentTypes(body: MessagesRequest): AgentType[] {
  const messages = body.messages ?? [];
  const sources = [
    textsOf(body.system),
    messages.filter((message) => message.role === 'system').flatMap((m) => textsOf(m.content)),
    messages.filter((message) => message.role === 'user').flatMap((m) => textsOf(m.content)),
  ];
  for (const texts of sources) {
    for (const text of [...texts].reverse()) {
      const types = text.includes(AGENT_LIST) ? listedTypes(text, AGENT_HEADING) : [];
      if (types.length) {
        return types;
      }
    }
  }
  const agent = Array.isArray(body.tools)
    ? body.tools.find((tool) => isRecord(tool) && tool.name === 'Agent')
    : undefined;
  return isRecord(agent) && typeof agent.description === 'string'
    ? listedTypes(agent.description, /agent types[^\n]*:/gi)
    : [];
}

const callId = /^toolu_multi_call_[a-f0-9]{32}$/;

/** The id of a tool use the gateway wrote for a native run's call; no provider mints one. */
export function newToolCallId(): string {
  return `toolu_multi_call_${randomBytes(16).toString('hex')}`;
}

export function isToolCallId(id: unknown): id is string {
  return typeof id === 'string' && callId.test(id);
}

/** A cheap test before parsing: whether text can hold such an id at all. */
export const TOOL_CALL_ID_PREFIX = 'toolu_multi_call_';
