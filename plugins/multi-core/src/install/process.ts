import { spawn } from 'node:child_process';
import { executableInvocation } from '../gateway/util/executable.ts';
import { terminateProcessTree } from '../gateway/util/process-tree.ts';

export interface RunOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

/** Shell-free foreground process, including cancellation and exit status. */
export async function run(
  command: string,
  args: string[],
  options: RunOptions = {},
): Promise<number> {
  const platform = options.platform ?? process.platform;
  const environment = options.env ?? process.env;
  const invocation = executableInvocation(command, args, platform, environment);
  const child = spawn(invocation.command, invocation.args, {
    stdio: 'inherit',
    env: environment,
    detached: platform !== 'win32',
    ...invocation.options,
  });
  const terminate = () => {
    if (child.pid) {
      terminateProcessTree(child.pid, { platform });
    }
  };
  const interrupt = () => {}; // The foreground terminal signals both processes on Unix.
  process.on('SIGTERM', terminate);
  process.on('SIGINT', interrupt);
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)));
    });
  } finally {
    process.off('SIGTERM', terminate);
    process.off('SIGINT', interrupt);
  }
}

/** What the session started with, kept so a nested run can be given it back. */
const RESTORABLE = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  // Set when the gateway is Claude Code's proxy (launch/front-door.ts).
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'CLAUDE_ENV_FILE',
] as const;
const ORIGINAL_PREFIX = 'MULTI_ORIG_';

/** Remember the session's own values before the gateway replaces them. */
export function rememberOriginalEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const remembered: NodeJS.ProcessEnv = {};
  for (const name of RESTORABLE) {
    const value = env[name];
    if (value !== undefined) {
      remembered[`${ORIGINAL_PREFIX}${name}`] = value;
    }
  }
  return remembered;
}

/**
 * The environment for a Claude run that is not the Multi session: no gateway URL, no
 * gateway token, no gateway credential, and the caller's own base URL and headers
 * back. An environment that carries no gateway token is returned unchanged.
 */
export function withoutGateway(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const token = env.MULTI_GATEWAY_TOKEN;
  if (token === undefined) {
    return env;
  }
  const result: NodeJS.ProcessEnv = { ...env };
  delete result.MULTI_GATEWAY_TOKEN;
  delete result.MULTI_MOD_GATEWAY_URL;
  if (result.ANTHROPIC_AUTH_TOKEN === token) {
    delete result.ANTHROPIC_AUTH_TOKEN;
  }
  for (const name of RESTORABLE) {
    const original = env[`${ORIGINAL_PREFIX}${name}`];
    delete result[`${ORIGINAL_PREFIX}${name}`];
    if (original === undefined) {
      delete result[name];
    } else {
      result[name] = original;
    }
  }
  return result;
}

const PROXY_VARIABLES = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1'];

/**
 * With a proxy configured and NODE_USE_ENV_PROXY=1, the gateway's and hooks' own
 * requests to 127.0.0.1 would go through the proxy too. Append the loopback names to
 * NO_PROXY and no_proxy, keeping the user's entries and adding none twice.
 */
export function withLoopbackNoProxy(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!PROXY_VARIABLES.some((name) => Boolean(env[name]))) {
    return env;
  }
  const result: NodeJS.ProcessEnv = { ...env };
  for (const name of ['NO_PROXY', 'no_proxy']) {
    const entries = (env[name] ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    const missing = LOOPBACK_HOSTS.filter((host) => !entries.includes(host));
    result[name] = [...entries, ...missing].join(',');
  }
  return result;
}
