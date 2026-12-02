import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  OFFERED_TOOLS,
  type OfferedTools,
  TOOL_SERVER,
  toolRelayCommand,
} from '../../multi-core/src/kit/harness.ts';
import { atomicWriteFile, isRecord, lockStateFile } from '../../multi-core/src/kit/util.ts';
import { type AntigravityPathOptions, antigravityConfigDirectory } from './hooks.ts';

/** Long enough for a concurrent session's read and atomic rewrite of the file. */
const lockWaitMs = 5000;

/** agy reads its global MCP servers from `~/.gemini/config/mcp_config.json`. */
function antigravityMcpFile(options: AntigravityPathOptions = {}): string {
  const join =
    (options.platform ?? process.platform) === 'win32' ? path.win32.join : path.posix.join;
  return join(antigravityConfigDirectory(options), 'mcp_config.json');
}

/**
 * The tool bridge's relay as an agy MCP server. agy has no per-run MCP flag, so the entry
 * is global, like the permission hook: the relay offers tools only to a run Multi started
 * and nothing to agy used on its own. A call waits for Claude Code to run the tool (a
 * subagent can take many minutes), so agy's 180 s limit is off, and each tool is `eager`:
 * the model sees it as a tool of its own (`mcp_claude_code_Agent`) rather than behind
 * `call_mcp_tool`.
 */
function relayDefinition() {
  return {
    ...toolRelayCommand(),
    timeoutSeconds: -1,
    tools: Object.fromEntries(OFFERED_TOOLS.map((tool) => [tool, { eager: true }])),
  };
}

async function readConfig(file: string): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!isRecord(value)) {
      throw new Error('Invalid Antigravity MCP config file');
    }
    return value;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return {};
    }
    throw error;
  }
}

function relayOf(config: Record<string, unknown>): unknown {
  return isRecord(config.mcpServers) ? config.mcpServers[TOOL_SERVER] : undefined;
}

/**
 * The entry points at this copy of the plugin. A session from another copy (an update, a
 * checkout) leaves it pointing elsewhere, so every native run repairs it first; the
 * person's own servers in the file are kept as they are.
 */
export async function ensureAntigravityToolRelay(
  options: AntigravityPathOptions & { file?: string } = {},
): Promise<void> {
  const file = options.file ?? antigravityMcpFile(options);
  const wanted = JSON.stringify(relayDefinition());
  if (JSON.stringify(relayOf(await readConfig(file))) === wanted) {
    return;
  }
  await mkdir(path.dirname(file), { recursive: true });
  const unlock = await lockStateFile(`${file}.multi-lock`, { waitMs: lockWaitMs });
  try {
    const config = await readConfig(file);
    const servers = isRecord(config.mcpServers) ? config.mcpServers : {};
    config.mcpServers = { ...servers, [TOOL_SERVER]: relayDefinition() };
    await atomicWriteFile(file, `${JSON.stringify(config, null, 2)}\n`, {
      mode: 0o600,
      platform: options.platform ?? process.platform,
    });
  } finally {
    await unlock();
  }
}

/** agy's own name for an eager tool of the relay. */
function nativeName(tool: string): string {
  return `mcp_${TOOL_SERVER}_${tool}`;
}

/**
 * What admits the offered tools where the hook runs an allowlist (Plan, an explicit tool
 * list): agy's own name for each, and the Claude spelling its `call_mcp_tool` is matched by.
 */
export function relayGrants(tools: OfferedTools | undefined): string[] {
  return (tools?.names ?? []).flatMap((tool) => [nativeName(tool), `mcp__${TOOL_SERVER}__${tool}`]);
}

/** The line that tells agy's model which of its tools are Claude Code's. */
export function relayNote(tools: OfferedTools | undefined): string | undefined {
  if (!tools?.names.length) {
    return undefined;
  }
  const names = tools.names.map((tool) => `${tool} (as ${nativeName(tool)})`).join(', ');
  return `Claude Code's own tools are yours to call: ${names}. Claude Code runs them and returns their results to you.`;
}

/**
 * A tool step that is a call through the relay. Claude Code draws that call itself, as the
 * tool it is, so it gets no native display row.
 */
export function isRelayStep(tool: unknown, info: Record<string, unknown> | undefined): boolean {
  if (typeof tool !== 'string') {
    return false;
  }
  if (tool.startsWith(`mcp_${TOOL_SERVER}_`)) {
    return true;
  }
  const parameters = isRecord(info?.parameters) ? info.parameters : info;
  return (
    tool === 'call_mcp_tool' &&
    isRecord(parameters) &&
    Object.entries(parameters).some(
      ([key, value]) => /^server_?name$/i.test(key) && value === TOOL_SERVER,
    )
  );
}
