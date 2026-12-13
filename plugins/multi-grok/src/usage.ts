import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { executableInvocation, resolveExecutable } from '../../multi-core/src/kit/util.ts';
import { grokEnvironment } from './cli.ts';

/**
 * The account's quota as grok itself reports it (`grok usage`, grok 2.0.15):
 *
 *   Plan: Pro
 *   Monthly limit: 1%
 *   Next reset: December 11, 21:22
 *
 * Signed out, it fails and says to run `grok login`. Multi never reads grok's sign-in.
 */
export function formatGrokUsage(output: string): {
  summary: string;
  details: string[];
  status?: 'ready' | 'unavailable' | 'error';
} {
  const field = (name: string) => new RegExp(`^\\s*${name}:\\s*(.+?)\\s*$`, 'im').exec(output)?.[1];
  const plan = field('Plan');
  const used = field('Monthly limit');
  const reset = field('Next reset');
  if (!plan && !used) {
    return {
      summary: 'Signed out',
      details: ['Run grok login in your own terminal, then start a new session.'],
      status: 'unavailable',
    };
  }
  return {
    summary: [
      plan ? `${plan} plan` : undefined,
      used ? `${used} of the monthly limit used` : undefined,
    ]
      .filter(Boolean)
      .join(' · '),
    details: reset ? [`Resets ${reset}.`] : [],
  };
}

export async function readGrokUsage(
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const env = grokEnvironment(options.env);
  const invocation = executableInvocation(
    resolveExecutable('grok', { platform, env }),
    ['usage'],
    platform,
    env,
  );
  try {
    const { stdout } = await promisify(execFile)(invocation.command, invocation.args, {
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      env,
      ...invocation.options,
    });
    return stdout;
  } catch (error) {
    // Signed out, grok exits with an error and its advice; that is the answer too.
    const output = error && typeof error === 'object' && 'stdout' in error ? error.stdout : '';
    return typeof output === 'string' ? output : '';
  }
}
