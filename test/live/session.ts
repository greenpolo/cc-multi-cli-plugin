// Starts plain Claude Code with this checkout's plugin, as a Multi session: the mod starts the
// gateway at session start. Print runs are served only when asked (`MULTI_SERVE=1`).

import { type ChildProcessWithoutNullStreams, type SpawnOptions, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  executableInvocation,
  resolveExecutable,
} from '../../plugins/multi-core/src/gateway/util/executable.ts';

export const pluginRoot = fileURLToPath(new URL('../..', import.meta.url));

export function multiSpawn(
  args: readonly string[],
  options: SpawnOptions & { env: NodeJS.ProcessEnv },
) {
  const env = { ...options.env, MULTI_SERVE: '1' };
  const invocation = executableInvocation(
    resolveExecutable('claude', { env }),
    [...args, '--plugin-dir', pluginRoot],
    process.platform,
    env,
  );
  // Every caller pipes the streams it reads.
  return spawn(invocation.command, invocation.args, {
    ...options,
    env,
    ...invocation.options,
  }) as ChildProcessWithoutNullStreams;
}
