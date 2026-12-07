import { mkdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, lockStateFile } from '../../multi-core/src/kit/util.ts';

const namespace = 'multi-cli-antigravity';
/** Long enough for a concurrent launch's read and atomic rewrite of the hook file. */
const hookLockWaitMs = 5000;

export interface AntigravityPathOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}

/** agy keeps its config under `~/.gemini` on every platform, Windows included (agy 1.5.18). */
function configRoot(options: AntigravityPathOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const home = options.homedir ?? os.homedir();
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  return join(home, '.gemini');
}

/** agy's global config folder, `~/.gemini/config`: hooks and custom agents live here. */
export function antigravityConfigDirectory(options: AntigravityPathOptions = {}): string {
  const join =
    (options.platform ?? process.platform) === 'win32' ? path.win32.join : path.posix.join;
  return join(configRoot(options), 'config');
}

function antigravityHookFile(options: AntigravityPathOptions = {}): string {
  const join =
    (options.platform ?? process.platform) === 'win32' ? path.win32.join : path.posix.join;
  return join(antigravityConfigDirectory(options), 'hooks.json');
}

/**
 * agy's own artifact folder, `~/.gemini/antigravity-cli/brain`: each conversation keeps its
 * implementation plan there (`<conversation>/implementation_plan.md`).
 */
export function antigravityBrainDirectory(options: AntigravityPathOptions = {}): string {
  const join =
    (options.platform ?? process.platform) === 'win32' ? path.win32.join : path.posix.join;
  return join(configRoot(options), 'antigravity-cli', 'brain');
}

export function antigravitySettingsFile(options: AntigravityPathOptions = {}): string {
  const join =
    (options.platform ?? process.platform) === 'win32' ? path.win32.join : path.posix.join;
  return join(configRoot(options), 'antigravity-cli', 'settings.json');
}

/**
 * The hooks are global to every agy run on this machine. On POSIX hosts agy runs
 * the command through a shell, so a cheap parameter-expansion guard skips the
 * Node start-up unless a gateway policy (or inbox) is present. Windows shells cannot be
 * assumed, so the hook invokes Node directly and the hook itself stays neutral
 * without a policy.
 */
function antigravityHookDefinition(platform: NodeJS.Platform = process.platform) {
  const command = hookCommand(new URL('./permission-hook.ts', import.meta.url), platform);
  const inbox = hookCommand(new URL('./inbox-hook.ts', import.meta.url), platform);
  const question = hookCommand(new URL('./question-hook.ts', import.meta.url), platform);
  return {
    PreToolUse: [
      {
        matcher: '*',
        hooks: [
          {
            type: 'command',
            command:
              platform === 'win32'
                ? command
                : `if [ -n "\${MULTI_ANTIGRAVITY_POLICY+x}\${MULTI_ANTIGRAVITY_DENY+x}" ]; then ${command}; fi`,
            // A `schedule` call waits here while Claude Code sets the timer (claude-calls.ts).
            timeout: 60,
          },
        ],
      },
    ],
    // agy answers its own question box at once in the background; this one waits for the
    // person's answer in Claude's (`question-hook.ts`), up to six hours.
    PostToolUse: [
      {
        matcher: 'ask_question',
        hooks: [
          {
            type: 'command',
            command:
              platform === 'win32'
                ? question
                : `if [ -n "\${MULTI_ANTIGRAVITY_CALLS+x}" ]; then ${question}; fi`,
            timeout: 6 * 60 * 60,
          },
        ],
      },
    ],
    // Before each model call: what the main agent sent the running turn (`inbox-hook.ts`).
    // Unlike the tool events, agy takes this event's handlers as a flat list; a grouped
    // entry fails the whole file, the permission hook with it (agy 1.5.23).
    PreInvocation: [
      {
        type: 'command',
        command:
          platform === 'win32'
            ? inbox
            : `if [ -n "\${MULTI_ANTIGRAVITY_INBOX+x}" ]; then ${inbox}; fi`,
        timeout: 10,
      },
    ],
  };
}

async function readHooks(file: string): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Invalid Antigravity hooks file');
    }
    return value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return {};
    }
    throw error;
  }
}

/** Install one stable hook; each originating CLI process carries its own policy. */
export async function installAntigravityHook(
  file = antigravityHookFile(),
  options: AntigravityPathOptions = {},
): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  // Every launch reinstalls the hook, so a concurrent launch holds this briefly.
  const unlock = await lockStateFile(`${file}.multi-lock`, { waitMs: hookLockWaitMs });
  try {
    const hooks = await readHooks(file);
    const platform = options.platform ?? process.platform;
    hooks[namespace] = antigravityHookDefinition(platform);
    await atomicWriteFile(file, `${JSON.stringify(hooks, null, 2)}\n`, { mode: 0o600, platform });
  } finally {
    await unlock();
  }
}

/**
 * The hook is one global entry that points at this copy of the plugin. A launch from another
 * copy (an update, a checkout, a second install) leaves it pointing elsewhere, so every
 * native run repairs it first rather than refusing until someone reruns the setup.
 */
export async function ensureAntigravityHooks(
  files: {
    globalFile?: string;
    settingsFile?: string;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    homedir?: string;
  } = {},
): Promise<void> {
  const options = files;
  const platform = options.platform ?? process.platform;
  const globalFile = files.globalFile ?? antigravityHookFile(options);
  const hooks = await readHooks(globalFile);
  if (JSON.stringify(hooks[namespace]) !== JSON.stringify(antigravityHookDefinition(platform))) {
    await installAntigravityHook(globalFile, options);
  }
}

export function hookCommand(file: URL, platform: NodeJS.Platform = process.platform): string {
  return [process.execPath, fileURLToPath(file)]
    .map((value) => {
      if (platform !== 'win32') {
        return `'${value.replaceAll("'", "'\\''")}'`;
      }
      if (/["%\r\n!]/.test(value)) {
        throw new Error('Unsupported characters in hook path');
      }
      return `"${value}"`;
    })
    .join(' ');
}
