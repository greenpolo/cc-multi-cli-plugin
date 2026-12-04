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

/**
 * The agent types in Claude Code's Agent tool description: its `- name: description`
 * lines. A type name is one token; its description runs to the line's end.
 */
export function agentTypes(tools: MessagesRequest['tools']): AgentType[] {
  const agent = Array.isArray(tools)
    ? tools.find((tool) => isRecord(tool) && tool.name === 'Agent')
    : undefined;
  const description =
    isRecord(agent) && typeof agent.description === 'string' ? agent.description : '';
  const types: AgentType[] = [];
  for (const match of description.matchAll(/^- ([A-Za-z0-9][\w:.-]*): (.+)$/gm)) {
    if (!types.some((type) => type.name === match[1])) {
      types.push({ name: match[1], description: match[2].trim() });
    }
  }
  return types;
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
