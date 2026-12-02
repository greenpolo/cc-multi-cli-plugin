// What a session takes from its gateway: the mod starts the gateway (serve.ts) and reads one
// line from it, the handshake, then sets the session's environment.

import { readInstallation } from '../install/installation.ts';
import type { OpenGateway } from './gateway.ts';

/**
 * The variables a session takes from the gateway. The mod sets each by name and no other,
 * so this list and the mod's (hooks/register.ts) are the same. `NODE_EXTRA_CA_CERTS` is not
 * among them: Claude Code reads it once, at its own start.
 */
const SESSION_VARIABLES = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ENABLE_TOOL_SEARCH',
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
  'CLAUDE_ENV_FILE',
  'MULTI_GATEWAY_TOKEN',
  'MULTI_MOD_GATEWAY_URL',
  'MULTI_ORIG_ANTHROPIC_BASE_URL',
  'MULTI_ORIG_ANTHROPIC_CUSTOM_HEADERS',
  'MULTI_ORIG_HTTPS_PROXY',
  'MULTI_ORIG_https_proxy',
  'MULTI_ORIG_NO_PROXY',
  'MULTI_ORIG_no_proxy',
  'MULTI_ORIG_NODE_EXTRA_CA_CERTS',
  'MULTI_ORIG_CLAUDE_ENV_FILE',
] as const;

/** The one line serve.ts writes once its gateway listens. */
export interface Handshake {
  /** The session's variables, by name; an empty string unsets one. */
  env: Record<string, string>;
  /** Whether Claude reaches the gateway as its HTTPS proxy, which keeps Remote Control. */
  frontDoor: boolean;
  /** One line for the person, when something they can fix is off. */
  notice?: string;
}

/** What the gateway sets that differs from the session's own environment. */
export function handshake(gateway: OpenGateway, notice: string | undefined): Handshake {
  const env: Record<string, string> = {};
  for (const name of SESSION_VARIABLES) {
    const value = gateway.environment[name];
    if (value !== undefined && value !== process.env[name]) {
      env[name] = value;
    }
  }
  return {
    env,
    frontDoor: gateway.frontDoor,
    ...(notice ? { notice } : {}),
  };
}

/** The saved `/model` selection: `MULTI_MODELS`, or what `/multi-core:setup` recorded. */
export async function savedModels(): Promise<string | undefined> {
  if (process.env.MULTI_MODELS !== undefined) {
    return process.env.MULTI_MODELS;
  }
  try {
    return (await readInstallation()).models;
  } catch {
    return undefined;
  }
}
