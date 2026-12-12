import { mkdir, readlink, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile } from '../../multi-core/src/kit/util.ts';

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
 *   ssh and every other tool find their own settings (measured: `git config --global`).
 * - Its `.cursor` is the real `~/.cursor`, so a Cursor setup (MCP servers, rules) still loads.
 */
export interface GrokHome {
  /** The folder grok sees as its home. */
  folder: string;
  /** What grok is started with on top of its usual environment. */
  env: NodeJS.ProcessEnv;
}

const OFF = ['SKILLS', 'RULES', 'MCPS', 'SESSIONS', 'AGENTS', 'HOOKS'];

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
  await atomicWriteFile(
    path.join(folder, '.claude', 'settings.json'),
    `${JSON.stringify({ env: restored }, null, 2)}\n`,
    { mode: 0o600, platform },
  );
  await linkCursor(path.join(real, '.cursor'), path.join(folder, '.cursor'), platform);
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
    },
  };
}

/** A link to the real `~/.cursor`; without one, grok runs without the Cursor setup. */
async function linkCursor(target: string, link: string, platform: NodeJS.Platform) {
  const existing = await readlink(link).catch(() => undefined);
  if (existing !== undefined) {
    return;
  }
  // A junction needs no Windows developer mode; elsewhere it is an ordinary link.
  await symlink(target, link, platform === 'win32' ? 'junction' : 'dir').catch(() => {
    // No ~/.cursor, or a folder already there: grok then reads none or that one.
  });
}
