// The variables that point a session's Claude Code at its gateway: the gateway's address and
// token, how Claude reaches it (its HTTPS proxy, or ANTHROPIC_BASE_URL), and the script that
// gives the commands Claude runs the user's own environment back.

import { rememberOriginalEnvironment, withLoopbackNoProxy } from '../install/process.ts';

export function gatewayEnvironment(
  origin: NodeJS.ProcessEnv,
  port: number,
  token: string,
  frontDoor: boolean,
  commandEnvFile: string,
): NodeJS.ProcessEnv {
  const gatewayUrl = `http://127.0.0.1:${port}`;
  return {
    // What a nested Claude run gets back in place of the gateway (install/process.ts).
    ...rememberOriginalEnvironment(origin),
    ...(frontDoor ? frontDoorTransport(origin, gatewayUrl) : baseUrlTransport(origin, gatewayUrl)),
    CLAUDE_ENV_FILE: commandEnvFile,
    // Claude Code then names each request's class in a header, so the gateway can tell its
    // side requests (the next-prompt suggestion, summaries) from a turn of the conversation
    // (server/request.ts: isClaudeSideRequest). A first-party session sends them anyway.
    CLAUDE_CODE_GATEWAY_HINT_HEADERS: origin.CLAUDE_CODE_GATEWAY_HINT_HEADERS ?? '1',
    MULTI_GATEWAY_TOKEN: token,
    MULTI_MOD_GATEWAY_URL: gatewayUrl,
    ANTHROPIC_CUSTOM_HEADERS: [origin.ANTHROPIC_CUSTOM_HEADERS, `x-multi-gateway-token: ${token}`]
      .filter(Boolean)
      .join('\n'),
  };
}

function baseUrlTransport(origin: NodeJS.ProcessEnv, gatewayUrl: string) {
  return {
    ANTHROPIC_BASE_URL: gatewayUrl,
    // A custom base URL makes Claude Code skip on-demand tool loading unless it is told
    // otherwise, and a gateway base URL is always custom. Claude's own default against
    // Anthropic is to defer tools always, which is what 'true' says; the user's own
    // setting is kept. 'auto' would instead load every tool once a 1M window makes them
    // under 10%.
    ENABLE_TOOL_SEARCH: origin.ENABLE_TOOL_SEARCH ?? 'true',
  };
}

/**
 * The gateway as Claude Code's HTTPS proxy (gateway/server/front-door.ts): the base URL stays
 * Anthropic's, so Claude Code stays first-party and keeps Remote Control. Loopback stays
 * direct, for the mod's control-plane calls.
 */
function frontDoorTransport(origin: NodeJS.ProcessEnv, gatewayUrl: string) {
  const direct = withLoopbackNoProxy({
    HTTPS_PROXY: gatewayUrl,
    NO_PROXY: origin.NO_PROXY ?? origin.no_proxy,
  });
  return {
    HTTPS_PROXY: gatewayUrl,
    https_proxy: gatewayUrl,
    NO_PROXY: direct.NO_PROXY,
    no_proxy: direct.no_proxy,
  };
}
