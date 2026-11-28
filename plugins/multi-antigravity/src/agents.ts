import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from '../../multi-core/src/kit/util.ts';
import { type AntigravityPathOptions, antigravityConfigDirectory } from './hooks.ts';

/** agy reads its global custom agents from `~/.gemini/config/agents/<name>/agent.md`. */
export function antigravityAgentsDirectory(options: AntigravityPathOptions = {}): string {
  const join =
    (options.platform ?? process.platform) === 'win32' ? path.win32.join : path.posix.join;
  return join(antigravityConfigDirectory(options), 'agents');
}

/**
 * agy has no system-prompt flag; a custom agent's Markdown body is its system prompt and
 * `--agent <name>` selects it. A Claude agent file's body becomes one such agent, named
 * after the body's hash so identical bodies share it and a run never sees another's.
 * It lives with agy's global config, never in the person's project.
 */
export async function ensureAntigravityAgent(
  instructions: string,
  directory = antigravityAgentsDirectory(),
): Promise<string> {
  const name = `multi-${createHash('sha256').update(instructions).digest('hex').slice(0, 16)}`;
  const file = path.join(directory, name, 'agent.md');
  const content = [
    '---',
    `name: ${name}`,
    'description: A Claude Code agent definition run by Multi. Managed by Multi; do not edit.',
    // Selected only by Multi's own `--agent`: never offered to other agy runs as a subagent
    // or listed in agy's agent picker.
    'mainAgent: true',
    'subagent: false',
    'hidden: true',
    '---',
    '',
    instructions,
    '',
  ].join('\n');
  try {
    if ((await readFile(file, 'utf8')) === content) {
      return name;
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }
  }
  await mkdir(path.dirname(file), { recursive: true });
  await atomicWriteFile(file, content);
  return name;
}
