import { copyFile, lstat, mkdir, readdir, symlink, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile, hookCommand } from '../../multi-core/src/kit/util.ts';

/**
 * grok 2.x reads Claude Code's own setup by default: `~/.claude`'s CLAUDE.md, settings,
 * plugins (their hooks, skills and MCP servers, Multi's own among them). Its
 * `GROK_CLAUDE_*` switches turn off the instructions, skills and MCP servers but not the
 * plugins (lab probe, grok 2.0.15). Claude's plugins are never copied into a CLI, so grok
 * runs with a home folder of Multi's own:
 *
 * - `HOME`/`USERPROFILE` name that folder, and `GROK_HOME` the real `~/.grok`, which keeps
 *   the sign-in and the person's own grok settings, MCP servers, hooks and plugins.
 * - Its `.claude/settings.json` gives every command grok runs the real home back, so git,
 *   ssh and every other tool find their own settings (measured: `git config --global`),
 *   and holds Multi's hooks on grok's `spawn_subagent` (`grok-hook.ts`, `subagents.ts`).
 * - Its `.claude/agents` holds Claude Code's agent types as grok agents (`subagents.ts`).
 *   grok reads home-level hooks and agents only with `GROK_CLAUDE_HOOKS_ENABLED` and
 *   `GROK_CLAUDE_AGENTS_ENABLED` on; with them on, a project's own Claude hooks and agents
 *   load only in a folder the person trusted in grok itself (lab, grok 2.0.15).
 * - Its `.cursor` links to everything in the real `~/.cursor` (MCP servers, rules, skills),
 *   so a Cursor setup still loads, except `plans`: grok writes each plan it proposes there,
 *   and a plan here is Claude's to keep (its plan file), not a file in the person's setup.
 */
export interface GrokHome {
  /** The folder grok sees as its home. */
  folder: string;
  /** What grok is started with on top of its usual environment. */
  env: NodeJS.ProcessEnv;
}

const OFF = ['SKILLS', 'RULES', 'MCPS', 'SESSIONS'];
const ON = ['AGENTS', 'HOOKS'];
/** grok waits on a Claude subagent's result inside its PostToolUse hook (seconds). */
const subagentHookSeconds = 24 * 60 * 60;

export async function prepareGrokHome(
  stateDirectory: string,
  options: { env?: NodeJS.ProcessEnv; homedir?: string; platform?: NodeJS.Platform } = {},
): Promise<GrokHome> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const real = options.homedir ?? os.homedir();
  const folder = path.join(stateDirectory, 'home');
  await mkdir(path.join(folder, '.claude'), { recursive: true });
  const restored = platform === 'win32' ? { USERPROFILE: real, HOME: real } : { HOME: real };
  const hook = (event: string, timeout: number) => [
    {
      matcher: 'spawn_subagent',
      hooks: [
        {
          type: 'command',
          command: `${hookCommand(new URL('./grok-hook.ts', import.meta.url), platform)} ${event}`,
          timeout,
        },
      ],
    },
  ];
  const settings = {
    env: restored,
    hooks: { PreToolUse: hook('pre', 30), PostToolUse: hook('post', subagentHookSeconds) },
  };
  await atomicWriteFile(
    path.join(folder, '.claude', 'settings.json'),
    `${JSON.stringify(settings, null, 2)}\n`,
    { mode: 0o600, platform },
  );
  await mirrorCursor(path.join(real, '.cursor'), path.join(folder, '.cursor'), platform);
  return {
    folder,
    env: {
      HOME: folder,
      ...(platform === 'win32' ? { USERPROFILE: folder } : {}),
      GROK_HOME: env.GROK_HOME ?? path.join(real, '.grok'),
      // grok's own memory files would outlive the throwaway session; Claude Code keeps memory.
      GROK_MEMORY: '0',
      GROK_DISABLE_AUTOUPDATER: '1',
      ...Object.fromEntries(OFF.map((name) => [`GROK_CLAUDE_${name}_ENABLED`, '0'])),
      ...Object.fromEntries(ON.map((name) => [`GROK_CLAUDE_${name}_ENABLED`, '1'])),
    },
  };
}

/** Where grok reads home-level agents, in the home `prepareGrokHome` made. */
export function grokAgentsDirectory(env: NodeJS.ProcessEnv): string | undefined {
  return env.HOME ? path.join(env.HOME, '.claude', 'agents') : undefined;
}

/** Folders grok writes into that stay in Multi's home. */
const OWN = new Set(['plans']);

/**
 * `.cursor` as a folder of links into the real `~/.cursor`, refreshed at each start so a
 * new rule or MCP server reaches grok. (Releases before this linked the whole folder.)
 */
async function mirrorCursor(real: string, mirror: string, platform: NodeJS.Platform) {
  const entries = await readdir(real, { withFileTypes: true }).catch(() => undefined);
  if (!entries) {
    return;
  }
  const existing = await lstat(mirror).catch(() => undefined);
  if (existing?.isSymbolicLink()) {
    await unlink(mirror);
  }
  await mkdir(mirror, { recursive: true });
  for (const entry of entries) {
    if (OWN.has(entry.name)) {
      continue;
    }
    await linkEntry(path.join(real, entry.name), path.join(mirror, entry.name), {
      directory: entry.isDirectory(),
      platform,
    });
  }
}

async function linkEntry(
  target: string,
  link: string,
  { directory, platform }: { directory: boolean; platform: NodeJS.Platform },
) {
  const present = await lstat(link).catch(() => undefined);
  if (present?.isFile()) {
    // A copy (no file-link rights) is refreshed when the person's file is newer.
    const source = await lstat(target).catch(() => undefined);
    if (source && source.mtimeMs > present.mtimeMs) {
      await copyFile(target, link).catch(() => {
        // The older copy stays; grok reads that one.
      });
    }
    return;
  }
  if (present) {
    return;
  }
  // A junction needs no Windows developer mode; a file link there may, so a file that
  // cannot be linked is copied, and re-copied at a later start once the original is newer.
  const folderType = platform === 'win32' ? 'junction' : 'dir';
  const type = directory ? folderType : 'file';
  await symlink(target, link, type).catch(async () => {
    if (!directory) {
      await copyFile(target, link).catch(() => {
        // An unreadable file stays out of grok's view, as it would be unreadable there.
      });
    }
  });
}
