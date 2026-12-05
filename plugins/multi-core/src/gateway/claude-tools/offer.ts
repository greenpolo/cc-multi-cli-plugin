// Claude Code tools a native harness may call for its CLI, and the agent types Claude Code offers.

import { randomBytes } from 'node:crypto';
import type { MessagesRequest } from '../server/messages.ts';
import { isRecord } from '../util/record.ts';

/**
 * Claude Code tools a native harness calls for its CLI, so that a CLI's own subagent tools
 * can stand for Claude Code subagents: start one in the background, message it, stop it.
 * A call is not run by the gateway: it becomes a real tool use in the run's reply, Claude
 * Code runs it as its own (its row, its permissions, its transcript), and the answer
 * returns to the harness. SendMessage and TaskStop come with Agent: Claude Code may defer
 * them (no schema in the request) yet runs them all the same.
 */
export const HARNESS_TOOLS: readonly string[] = ['Agent', 'SendMessage', 'TaskStop'];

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
};

const AGENT_LINE = /^- ([A-Za-z0-9][\w:.-]*): (.+)$/;
const AGENT_LIST = 'Available agent types for the Agent tool:';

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

/** The `- name: description` lines that follow `heading` (or start `text`), up to the first other line. */
function listedTypes(text: string, heading?: string): AgentType[] {
  const start = heading === undefined ? 0 : text.lastIndexOf(heading);
  if (start < 0) {
    return [];
  }
  const types: AgentType[] = [];
  const lines = text.slice(start + (heading?.length ?? 0)).split(/\r?\n/);
  for (const line of heading === undefined ? lines : lines.slice(1)) {
    const match = AGENT_LINE.exec(line);
    if (!match) {
      if (heading !== undefined && types.length) {
        break;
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
 * each); earlier releases listed them in the Agent tool's own description.
 */
export function agentTypes(body: MessagesRequest): AgentType[] {
  const texts = [
    ...textsOf(body.system),
    ...(body.messages ?? []).flatMap((message) => textsOf(message.content)),
  ];
  for (const text of texts.reverse()) {
    if (text.includes(AGENT_LIST)) {
      const types = listedTypes(text, AGENT_LIST);
      if (types.length) {
        return types;
      }
    }
  }
  const agent = Array.isArray(body.tools)
    ? body.tools.find((tool) => isRecord(tool) && tool.name === 'Agent')
    : undefined;
  return isRecord(agent) && typeof agent.description === 'string'
    ? listedTypes(agent.description)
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
