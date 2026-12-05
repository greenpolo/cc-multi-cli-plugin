import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile, isRecord, lockStateFile } from '../../multi-core/src/kit/util.ts';
import { type AntigravityPathOptions, antigravityConfigDirectory } from './hooks.ts';

/** Long enough for a concurrent session's read and atomic rewrite of the file. */
const lockWaitMs = 5000;

/** The name earlier versions gave the relay in agy's MCP servers. */
const TOOL_SERVER = 'claude_code';

/** agy reads its global MCP servers from `~/.gemini/config/mcp_config.json`. */
function antigravityMcpFile(options: AntigravityPathOptions = {}): string {
  const join =
    (options.platform ?? process.platform) === 'win32' ? path.win32.join : path.posix.join;
  return join(antigravityConfigDirectory(options), 'mcp_config.json');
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

/** Multi's relay entry, which ran its `claude-tools/relay.ts`; a server of that name that is not Multi's stays. */
function relayOf(config: Record<string, unknown>): unknown {
  const relay = isRecord(config.mcpServers) ? config.mcpServers[TOOL_SERVER] : undefined;
  const multi =
    isRecord(relay) &&
    Array.isArray(relay.args) &&
    relay.args.some((arg) => typeof arg === 'string' && /claude-tools[\\/]relay\.ts$/.test(arg));
  return multi ? relay : undefined;
}

/**
 * Earlier versions offered agy Claude Code's Agent tool through a global MCP entry for the
 * tool bridge's relay. Claude Code's agent types now reach agy as its own subagents
 * (`stand-ins.ts`), so the entry is removed; the person's own servers are kept as they are.
 */
export async function removeAntigravityToolRelay(
  options: AntigravityPathOptions & { file?: string } = {},
): Promise<void> {
  const file = options.file ?? antigravityMcpFile(options);
  if (relayOf(await readConfig(file)) === undefined) {
    return;
  }
  const unlock = await lockStateFile(`${file}.multi-lock`, { waitMs: lockWaitMs });
  try {
    const config = await readConfig(file);
    // Read again under the lock: an entry someone changed meanwhile may not be Multi's.
    if (relayOf(config) === undefined) {
      return;
    }
    if (isRecord(config.mcpServers)) {
      const { [TOOL_SERVER]: _relay, ...servers } = config.mcpServers;
      config.mcpServers = servers;
    }
    await atomicWriteFile(file, `${JSON.stringify(config, null, 2)}\n`, {
      mode: 0o600,
      platform: options.platform ?? process.platform,
    });
  } finally {
    await unlock();
  }
}
