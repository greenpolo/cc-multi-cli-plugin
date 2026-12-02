// Claude Code tools a native CLI may call: which ones, and the names both sides know them by.

import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { MessagesRequest } from '../server/messages.ts';
import { setBounded } from '../util/bounded.ts';
import { isRecord } from '../util/record.ts';

/**
 * A native CLI (Antigravity, Cursor, Grok) runs its own tools, so it cannot call Claude
 * Code's. The tools named here are offered to it all the same, through the one extension
 * point every CLI has: an MCP server in its own config (`relay.ts`). A call is not run by
 * the gateway: it becomes a real tool use in the run's reply, Claude Code runs it as its
 * own (its row, its permissions, its transcript), and the result returns to the CLI.
 *
 * Only tools a CLI has no equivalent of belong here, and only ones it can use: a CLI
 * given Claude's whole toolset would hold two of everything, and most of Claude Code's
 * other tools (artifacts, connectors) mean nothing outside it.
 */
export const OFFERED_TOOLS: readonly string[] = ['Agent'];

/** The name a CLI's config gives the relay; its tools appear to the model under it. */
export const TOOL_SERVER = 'claude_code';

/** What a native run's environment carries so the relay it starts finds this run. */
export const TOOLS_URL = 'MULTI_TOOLS_URL';
export const TOOLS_RUN = 'MULTI_TOOLS_RUN';
/**
 * Where a CLI kept open across runs (Antigravity) names its run instead: a file the
 * harness rewrites with the current run's token before each one, so the relay it started
 * once follows every run.
 */
export const TOOLS_RUN_FILE = 'MULTI_TOOLS_RUN_FILE';
export const TOOLS_RUN_HEADER = 'x-multi-tools-run';
export const TOOLS_PATH = '/multi/tools';

/** One offered tool, as Claude Code itself declares it. */
export type OfferedTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

/** What Claude Code answered a call with. */
export type ToolAnswer = { text: string; isError: boolean };

/** The offer of one native run, as its harness receives it. */
export type OfferedTools = {
  /** Claude Code's names for the offered tools. */
  names: readonly string[];
  /** Added to the CLI's environment; the relay reads it. */
  environment: Record<string, string>;
};

/** The offered tools among those Claude Code sent with a request; it sends only what its rules grant. */
export function offeredTools(tools: MessagesRequest['tools']): OfferedTool[] {
  if (!Array.isArray(tools)) {
    return [];
  }
  return tools.flatMap((tool) =>
    isRecord(tool) &&
    typeof tool.name === 'string' &&
    OFFERED_TOOLS.includes(tool.name) &&
    isRecord(tool.input_schema)
      ? [
          {
            name: tool.name,
            description: typeof tool.description === 'string' ? tool.description : '',
            inputSchema: tool.input_schema,
          },
        ]
      : [],
  );
}

/** The command a CLI's MCP config runs: the relay, with the Node that runs this gateway. */
export function toolRelayCommand(): { command: string; args: string[] } {
  return {
    command: process.execPath,
    args: [fileURLToPath(new URL('./relay.ts', import.meta.url))],
  };
}

/** What a run's relay reaches: its offer, and the run that turns a call into a tool use. */
export type ToolSession = {
  tools: readonly OfferedTool[];
  call(name: string, input: unknown): Promise<ToolAnswer>;
};

const maximumSessions = 256;

/** The open offers, each under a token only its own run's environment holds. */
export class ToolSessions {
  private readonly sessions = new Map<string, ToolSession>();

  open(session: ToolSession): { token: string; close: () => void } {
    const token = randomBytes(24).toString('hex');
    setBounded(this.sessions, token, session, maximumSessions, 'insertion');
    return { token, close: () => this.sessions.delete(token) };
  }

  get(token: string | undefined): ToolSession | undefined {
    return token ? this.sessions.get(token) : undefined;
  }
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
