// Whether the session reaches the gateway as its HTTPS proxy (the front door,
// gateway/server/front-door.ts) or through ANTHROPIC_BASE_URL, and the script that gives the
// commands Claude runs the user's own environment back.
//
// The front door keeps Claude Code first-party, which is what Remote Control requires, so it
// is used whenever Claude could use Remote Control at all: a claude.ai login, no API key, no
// other provider or base URL of the user's own. Everything else keeps ANTHROPIC_BASE_URL.

import { writeFile } from 'node:fs/promises';
import type http from 'node:http';
import path from 'node:path';
import { bypassesProxy, FRONT_DOOR_HOST, openFrontDoor } from '../gateway/server/front-door.ts';
import type { ServerCertificate } from '../gateway/server/self-signed.ts';

/** The variables a gateway sets for Claude Code and takes back for its commands. */
const SESSION_VARIABLES = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ENABLE_TOOL_SEARCH',
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'CLAUDE_ENV_FILE',
] as const;
/** What a command never inherits: the gateway's address, credential, and remembered values. */
const GATEWAY_ONLY = ['MULTI_GATEWAY_TOKEN', 'MULTI_MOD_GATEWAY_URL'] as const;

const enabled = (value: string | undefined) =>
  value !== undefined && !['', '0', 'false'].includes(value.trim().toLowerCase());

/** Whether the front door can serve a session with this environment and login. */
export function frontDoorWanted(env: NodeJS.ProcessEnv, anthropic = true): boolean {
  return baseUrlReason(env, anthropic) === undefined;
}

/** Why the session keeps ANTHROPIC_BASE_URL, or undefined when the front door can serve it. */
function baseUrlReason(env: NodeJS.ProcessEnv, anthropic: boolean): string | undefined {
  if (env.MULTI_GATEWAY_TRANSPORT === 'base-url') {
    return 'MULTI_GATEWAY_TRANSPORT=base-url';
  }
  if (!anthropic || env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) {
    return 'no claude.ai login';
  }
  if (ownBaseUrl(env.ANTHROPIC_BASE_URL) || env.ANTHROPIC_UNIX_SOCKET) {
    return 'a base URL of your own';
  }
  if (Object.keys(env).some((name) => name.startsWith('CLAUDE_CODE_USE_') && enabled(env[name]))) {
    return 'another provider';
  }
  if (bypassesProxy(FRONT_DOOR_HOST, env.NO_PROXY ?? env.no_proxy)) {
    return `NO_PROXY exempts ${FRONT_DOOR_HOST}`;
  }
  return undefined;
}

/**
 * A base URL the user chose. The Claude desktop app sets Anthropic's own address for every
 * session it starts, which is the default, not a provider of the user's own.
 */
function ownBaseUrl(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  try {
    const url = new URL(value);
    return !(url.protocol === 'https:' && url.host === FRONT_DOOR_HOST && url.pathname === '/');
  } catch {
    return true;
  }
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * A script Claude Code runs ahead of each Bash command: the user's own values of the
 * variables the gateway set, none of its own, so a command (a nested `claude` among them)
 * never meets this session's gateway; then the user's own CLAUDE_ENV_FILE, if any.
 */
function commandEnvScript(origin: NodeJS.ProcessEnv): string {
  const lines = SESSION_VARIABLES.map((name) => {
    const value = origin[name];
    return value === undefined ? `unset ${name}` : `export ${name}=${quote(value)}`;
  });
  lines.push(...GATEWAY_ONLY.map((name) => `unset ${name}`));
  lines.push(...SESSION_VARIABLES.map((name) => `unset MULTI_ORIG_${name}`));
  if (origin.CLAUDE_ENV_FILE) {
    lines.push(`[ -f ${quote(origin.CLAUDE_ENV_FILE)} ] && . ${quote(origin.CLAUDE_ENV_FILE)}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Write the command script (CLAUDE_ENV_FILE) into the gateway's private folder. */
export async function writeCommandEnv(settingsDir: string, origin: NodeJS.ProcessEnv) {
  const file = path.join(settingsDir, 'command-env.sh');
  await writeFile(file, commandEnvScript(origin), { mode: 0o600 });
  return file;
}

/**
 * Open the front door on the gateway's server with the installed certificate Claude trusts
 * (launch/certificate.ts), or explain on stderr why the session keeps ANTHROPIC_BASE_URL.
 * Only a failure is reported: the plain reasons (an API key, a provider of the user's own)
 * are expected and say nothing.
 */
export function prepareFrontDoor(
  server: http.Server,
  origin: NodeJS.ProcessEnv,
  certificate: ServerCertificate,
): boolean {
  if (baseUrlReason(origin, true) !== undefined) {
    return false;
  }
  try {
    openFrontDoor(server, certificate, origin);
    return true;
  } catch (error) {
    process.stderr.write(
      `Multi: Remote Control stays off for this session; the gateway could not be set up as its proxy (${error instanceof Error ? error.message : String(error)}).\n`,
    );
    return false;
  }
}
