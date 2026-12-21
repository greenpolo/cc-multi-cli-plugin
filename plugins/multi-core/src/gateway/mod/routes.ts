import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PermissionContext, PermissionModes } from '../providers/mode-hook.ts';
import type { WorkerModels } from '../providers/worker-models.ts';
import { isRecord } from '../util/record.ts';
import type { ModBridge } from './bridge.ts';
import type { DisplayRows, RowAnswer } from './display-rows.ts';

import type { ModSessionKeys } from './keys.ts';
import type { ProviderUsageDashboard } from './provider-usage.ts';
import type { ReceiptLedger } from './receipts.ts';
import { usageRoute } from './usage.ts';

/** How long a row's call is held while its action runs, before the mod asks again. */
const rowWaitMs = 25_000;

function text(value: unknown, name: string) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw new Error(`Invalid ${name}`);
  }
  return value;
}
function reply(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
function sessionKey(sessionId: string, agentId: unknown) {
  if (agentId !== undefined && agentId !== null) {
    text(agentId, 'agentId');
  }
  return JSON.stringify([sessionId, typeof agentId === 'string' ? agentId : 'main']);
}
function method(req: IncomingMessage, expected: string) {
  if (req.method !== expected) {
    throw new Error(`Mod route requires ${expected}`);
  }
}

/** The gateway state the mod control plane reads and acts on. */
export interface ModRouteContext {
  bridge: ModBridge;
  workerModels?: WorkerModels;
  forgetSession?: (session: string) => void;
  /** Stops a native run its turn no longer continues (see server/steps.ts). */
  cancelRun?: (scope: string) => void;
  permissionModes?: PermissionModes;
  receipts?: ReceiptLedger;
  dashboard?: ProviderUsageDashboard;
  rows?: DisplayRows;
  /** The per-session keys; a detached session's key is dropped with the session. */
  keys?: ModSessionKeys;
  /** Ends the gateway its mod started (serve.ts); a gateway started in-process has none. */
  stop?: () => void;
}

export async function handleModRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  parsed: unknown,
  context: ModRouteContext,
) {
  const { bridge, receipts, dashboard, rows } = context;
  try {
    if (['/multi/mod/usage', '/multi/mod/usage/complete'].includes(url.pathname)) {
      if (!receipts) {
        throw new Error('Usage accounting is unavailable');
      }
      return reply(res, await usageRoute(req, url, parsed, receipts, dashboard));
    }
    switch (url.pathname) {
      case '/multi/mod/telemetry':
        if (req.method === 'POST') {
          return handlePostRoute(req, res, url.pathname, parsed, context);
        }
        method(req, 'GET');
        return reply(
          res,
          bridge.step(
            sessionKey(
              text(url.searchParams.get('sessionId'), 'sessionId'),
              url.searchParams.get('agentId'),
            ),
          ) ?? {},
        );
      case '/multi/mod/lifecycle':
        method(req, 'GET');
        return reply(
          res,
          bridge.status(
            sessionKey(
              text(url.searchParams.get('sessionId'), 'sessionId'),
              url.searchParams.get('agentId'),
            ),
          ) ?? {},
        );
      case '/multi/mod/display-tools':
        if (req.method === 'GET') {
          return reply(res, rows?.catalog() ?? { revision: 0, names: [] });
        }
        return displayRoute(req, res, url.pathname, parsed, rows);
      case '/multi/mod/display':
        return await displayRoute(req, res, url.pathname, parsed, rows);
      case '/multi/mod/models':
        method(req, 'GET');
        return reply(res, { guidance: context.permissionModes?.modelGuidance() ?? '' });
      case '/multi/mod/mode':
        method(req, 'GET');
        return modeRoute(
          res,
          text(url.searchParams.get('sessionId'), 'sessionId'),
          url.searchParams.get('agentId'),
          bridge,
        );
      default:
        return await handlePostRoute(req, res, url.pathname, parsed, context);
    }
  } catch (error) {
    return reply(
      res,
      { error: error instanceof Error ? error.message : 'Invalid mod request' },
      400,
    );
  }
}

async function handlePostRoute(
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  parsed: unknown,
  context: ModRouteContext,
) {
  const { bridge, permissionModes, rows, keys } = context;
  method(req, 'POST');
  if (!isRecord(parsed)) {
    throw new Error('Expected an object');
  }
  const sessionId = text(parsed.sessionId, 'sessionId');
  const key = sessionKey(sessionId, parsed.agentId);
  if (route.startsWith('/multi/mod/compact/')) {
    return compactRoute(res, route, parsed, context);
  }
  switch (route) {
    case '/multi/mod/stop':
      if (!context.stop) {
        throw new Error('This gateway was not started by a mod');
      }
      res.once('finish', context.stop);
      return reply(res, { accepted: true });
    case '/multi/mod/detach':
      context.forgetSession?.(sessionId);
      bridge.forgetSession(sessionId);
      rows?.forgetSession(sessionId);
      permissionModes?.forgetSession(sessionId);
      keys?.forget(sessionId);
      return reply(res, { accepted: true });
    case '/multi/mod/run/cancel':
      context.cancelRun?.(key);
      return reply(res, { accepted: true });
    case '/multi/mod/telemetry':
      bridge.observeStep(key, {
        model: text(parsed.model, 'model'),
        effort: telemetryEffort(parsed.effort),
      });
      return reply(res, { accepted: true });
    case '/multi/mod/session':
      return sessionRoute(res, parsed, key, bridge, permissionModes);
    case '/multi/mod/offer':
      await permissionModes?.ready(text(parsed.cwd, 'cwd'));
      return reply(res, {
        ...permissionModes?.workerSelection({ ...parsed, subagentType: parsed.agent }),
      });
    case '/multi/mod/worker-model':
      if (!permissionModes) {
        throw new Error('Worker catalog is unavailable');
      }
      await permissionModes.ready(text(parsed.cwd, 'cwd'));
      return reply(
        res,
        permissionModes.workerSelection(context.workerModels?.selection(parsed) ?? parsed),
      );
    case '/multi/mod/worker':
      return await workerRoute(res, parsed, key, permissionModes);
    default:
      throw new Error('Unknown mod route');
  }
}

/**
 * Display rows: the mod acknowledges the display tools it registered, and
 * answers a row's call with the native output only for a token this gateway
 * issued for that session and call. Any other call is refused. A call with `wait`
 * is held while the row's action still runs, up to `rowWaitMs`; the mod then asks again.
 */
async function displayRoute(
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  parsed: unknown,
  rows: DisplayRows | undefined,
) {
  method(req, 'POST');
  if (!isRecord(parsed)) {
    throw new Error('Expected an object');
  }
  const sessionId = text(parsed.sessionId, 'sessionId');
  if (!rows) {
    throw new Error('Display rows are unavailable');
  }
  if (route === '/multi/mod/display-tools') {
    return reply(res, rows.acknowledge(sessionId, parsed.registered));
  }
  let row: RowAnswer | undefined;
  if (parsed.wait === true) {
    const gone = new AbortController();
    res.once('close', () => gone.abort());
    row = await rows.wait(sessionId, parsed.token, parsed.toolUseId, rowWaitMs, gone.signal);
  } else {
    row = rows.verify(sessionId, parsed.token, parsed.toolUseId);
  }
  if (!row) {
    return reply(
      res,
      { error: 'This row was not issued by the Multi gateway for this call.' },
      403,
    );
  }
  return reply(res, row);
}
function modeRoute(res: ServerResponse, sessionId: string, agentId: unknown, bridge: ModBridge) {
  const snapshot = bridge.mode(sessionKey(sessionId, agentId));
  return snapshot ? reply(res, snapshot) : reply(res, { accepted: false, stale: true }, 409);
}
function sessionRoute(
  res: ServerResponse,
  value: Record<string, unknown>,
  key: string,
  bridge: ModBridge,
  permissionModes?: PermissionModes,
) {
  const session = JSON.parse(key)[0] as string;
  const effective = effectivePolicy(value);
  // A snapshot without a mode records nothing and never blocks Claude's prompt.
  if (permissionModes && typeof effective.permissionMode === 'string') {
    permissionModes.recordSession(session, {
      ...effective,
      permissionMode: validatedMode(effective.permissionMode),
      model: value.model === undefined ? undefined : text(value.model, 'model'),
      cwd: optionalText(value.cwd),
    });
  }
  const snapshot = bridge.recordSession(key, { effective, cwd: optionalText(value.cwd) });
  if (snapshot && value.event === 'start') {
    process.emit('multi-mod-session-start');
  }
  return snapshot
    ? reply(res, { accepted: true, ...snapshot })
    : reply(res, { accepted: false, stale: true }, 409);
}
/**
 * An Agent call announces its worker, then Claude Code reports the worker's start (with
 * its `agentId`). Neither is a gate: both only record what the worker's runs answer to.
 */
async function workerRoute(
  res: ServerResponse,
  value: Record<string, unknown>,
  key: string,
  permissionModes?: PermissionModes,
) {
  if (!permissionModes) {
    throw new Error('Native worker policy is unavailable');
  }
  const session = JSON.parse(key)[0] as string;
  await permissionModes.ready(text(value.cwd, 'cwd'));
  if (typeof value.agentId === 'string') {
    permissionModes.startWorker(
      session,
      text(value.agentId, 'agentId'),
      text(value.subagentType, 'subagentType'),
      text(value.cwd, 'cwd'),
    );
    return reply(res, {
      accepted: true,
      model: permissionModes.resolve(session, value.agentId).model,
    });
  }
  permissionModes.prepareWorker(session, value);
  return reply(res, { accepted: true });
}
function optionalText(value: unknown) {
  return value === undefined ? undefined : text(value, 'cwd');
}
function optionalGeneration(value: Record<string, unknown>) {
  if (value.generation === undefined) {
    return undefined;
  }
  if (typeof value.generation !== 'number' || !Number.isSafeInteger(value.generation)) {
    throw new Error('Invalid generation');
  }
  return value.generation;
}
function stringArray(value: unknown) {
  if (value === undefined) {
    return undefined;
  }
  if (
    !Array.isArray(value) ||
    value.length > 256 ||
    value.some((item) => typeof item !== 'string' || !item || item.length > 512)
  ) {
    throw new Error('Invalid policy tool list');
  }
  return value.slice();
}
function effectivePolicy(value: Record<string, unknown>) {
  const permissionMode =
    value.permissionMode === undefined ? undefined : text(value.permissionMode, 'permissionMode');
  return {
    permissionMode,
    tools: stringArray(value.tools),
    disallowedTools: stringArray(value.disallowedTools),
  };
}

function telemetryEffort(value: unknown): string | number | undefined {
  if (value === undefined || (typeof value === 'number' && Number.isFinite(value))) {
    return value;
  }
  return text(value, 'effort');
}

function validatedMode(value: string): PermissionContext['permissionMode'] {
  switch (value) {
    case 'default':
    case 'acceptEdits':
    case 'auto':
    case 'dontAsk':
    case 'bypassPermissions':
    case 'plan':
      return value;
    default:
      // A mode this gateway does not know runs as Claude's default does.
      return 'default';
  }
}

function compactRoute(
  res: ServerResponse,
  route: string,
  value: Record<string, unknown>,
  { bridge, permissionModes: modes }: ModRouteContext,
) {
  const session = text(value.sessionId, 'sessionId');
  if (route === '/multi/mod/compact/cancel') {
    const agentId = value.agentId === undefined ? undefined : text(value.agentId, 'agentId');
    // A cancelled compaction also disarms its permission boundary, the main loop's included.
    modes?.cancelModCompaction(session, agentId);
    return reply(res, { accepted: true });
  }
  const generation = optionalGeneration(value);
  const current = bridge.mode(sessionKey(session, undefined));
  if (!modes || !current || generation !== current.generation) {
    throw new Error('Compaction policy generation is unknown or stale');
  }
  const agent = value.agentId === undefined ? undefined : text(value.agentId, 'agentId');
  if (route !== '/multi/mod/compact/authorize') {
    throw new Error('Unknown compaction route');
  }
  // The summary turn runs without native tools. Multi prepares no summary of its own. Only a
  // compaction the user asked for also compacts the CLI's own context.
  authorizeBoundary(modes, session, agent, userCompaction(value));
  return reply(res, { allow: true });
}

function authorizeBoundary(
  modes: PermissionModes,
  session: string,
  agent: string | undefined,
  native: boolean,
) {
  if (agent) {
    modes.resolve(session, agent);
    modes.authorizeModCompaction(session, agent, native);
    return;
  }
  modes.authorizeRestoredModCompaction(session, native);
}

/** Whether the user asked for this compaction (`/compact`), not Claude's automatic one. */
function userCompaction(value: Record<string, unknown>): boolean {
  return value.trigger === 'manual';
}
