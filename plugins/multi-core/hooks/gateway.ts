import type { HttpInit, HttpResponse, SessionMessage } from 'claude-code';

/**
 * The one client for the authenticated loopback `/multi/mod/*` control plane.
 *
 * Every hook reaches the gateway through `getJson` or `postJson`: the method is
 * explicit, a body is bounded in bytes, and the wait is bounded by `$.clock` (a hooks
 * module has no timers). `undefined` means the gateway is dormant, unreachable, slow or
 * answered something that is not JSON; a refused reply (any non-2xx status) comes back
 * with `refused` set and the gateway's reason, never with its body, so a caller that
 * checks only `accepted` still fails closed.
 */
const maxBody = 32000;
const defaultTimeoutMs = 1500;

export type GatewayResponse = {
  refused?: true;
  httpStatus?: number;
  error?: string;
  accepted?: boolean;
  generation?: number | string;
  status?: string;
  stale?: boolean;
  isOffered?: boolean;
  execution?: 'claude' | 'harness';
  known?: boolean;
  model?: string;
  allow?: boolean;
  messages?: readonly SessionMessage[];
  [field: string]: unknown;
};

export type GatewayOptions = {
  /** How long to wait; 0 waits on the gateway's own bound (a held long poll). */
  timeoutMs?: number;
  /** Ends the wait early, as `next.signal` ends a hook's with its dispatch. */
  signal?: AbortSignal;
};

/**
 * What the client needs of the engine, as four calls and the session keys. The engine follows `$` only into
 * functions of the file that hooks, never across an import, and wants each `$.env.get`
 * name and `$.noun.event(...)` spelled at its call site, so each hooks file builds this
 * from its own `$` and hands it here:
 *
 *     const wire = ($: EngineInterface): Wire => ({
 *       url: () => $.env.get('MULTI_MOD_GATEWAY_URL'),
 *       token: () => $.env.get('MULTI_GATEWAY_TOKEN'),
 *       fetch: (url, init) => $.http.fetch(url, init),
 *       sleep: (ms, signal) => $.clock.sleep(ms, { signal }),
 *       keys: { read: () => read($, modKeys), save: (change) => update($, modKeys, change) },
 *     });
 */
export type Wire = {
  /**
   * The per-session keys the gateway issued, held in `$.state` so a hot reload keeps them. The
   * gateway refuses a session's token-only POSTs once its key has been echoed, so a lost key
   * would lock the mod out of that session.
   */
  keys: ModKeys;
  url: () => Promise<string | undefined>;
  token: () => Promise<string | undefined>;
  fetch: (url: string, init: HttpInit) => Promise<HttpResponse>;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
};

export type ModKeys = {
  read: () => Promise<Readonly<Record<string, string>>>;
  save: (change: (held: Record<string, string>) => Record<string, string>) => Promise<unknown>;
};

/** Sent on every request that names a session once the gateway has issued that session's key. */
const keyHeader = 'x-multi-mod-key';
const maxKeys = 256;

/** Forgets the key of an ended session. */
export async function forgetKey(wire: Wire, sessionId: string): Promise<void> {
  await wire.keys.save((held) => {
    const { [sessionId]: _ended, ...others } = held;
    return others;
  });
}

async function rememberKey(wire: Wire, sessionId: string, key: string): Promise<void> {
  await wire.keys.save((held) => {
    const { [sessionId]: _replaced, ...others } = held;
    return Object.fromEntries([...Object.entries(others).slice(-(maxKeys - 1)), [sessionId, key]]);
  });
}

type Environment = { base: string; token: string };

async function environment(wire: Wire): Promise<Environment | undefined> {
  const base = await wire.url();
  const token = await wire.token();
  return base && token ? { base, token } : undefined;
}

/** Whether this session was launched with the gateway's Mod control plane. */
export async function isActive(wire: Wire): Promise<boolean> {
  return (await environment(wire)) !== undefined;
}

export function getJson<T extends GatewayResponse = GatewayResponse>(
  wire: Wire,
  route: string,
  query: Record<string, string> = {},
  options: GatewayOptions = {},
): Promise<T | undefined> {
  const search = new URLSearchParams(query).toString();
  return send<T>(
    wire,
    'GET',
    search ? `${route}?${search}` : route,
    undefined,
    options,
    query.sessionId,
  );
}

export function postJson<T extends GatewayResponse = GatewayResponse>(
  wire: Wire,
  route: string,
  payload: object,
  options: GatewayOptions = {},
): Promise<T | undefined> {
  const { sessionId } = payload as { sessionId?: unknown };
  return send<T>(
    wire,
    'POST',
    route,
    JSON.stringify(payload),
    options,
    typeof sessionId === 'string' ? sessionId : undefined,
  );
}

/** The reply only when the gateway accepted the request. */
export function accepted<T extends GatewayResponse>(reply: T | undefined): T | undefined {
  return reply && !reply.refused ? reply : undefined;
}

async function send<T extends GatewayResponse>(
  wire: Wire,
  method: 'GET' | 'POST',
  route: string,
  body: string | undefined,
  options: GatewayOptions,
  sessionId: string | undefined,
): Promise<T | undefined> {
  const env = await environment(wire);
  if (!env || (body !== undefined && new TextEncoder().encode(body).length > maxBody)) {
    return undefined;
  }
  const waiting = new AbortController();
  const cancel = () => waiting.abort();
  options.signal?.addEventListener('abort', cancel, { once: true });
  try {
    const key = sessionId ? (await wire.keys.read())[sessionId] : undefined;
    const fetched = wire.fetch(`${env.base}${route}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-multi-gateway-token': env.token,
        ...(key ? { [keyHeader]: key } : {}),
      },
      ...(body === undefined ? {} : { body }),
    });
    // A late failure of a fetch that lost the race to its deadline is not reported.
    fetched.catch(() => undefined);
    const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    const result = await Promise.race([
      fetched,
      timeoutMs > 0 ? deadline(wire, timeoutMs, waiting.signal) : ended(waiting.signal),
    ]);
    const issued = result.headers?.[keyHeader];
    if (sessionId && issued && issued !== key) {
      await rememberKey(wire, sessionId, issued);
    }
    return result.ok ? (JSON.parse(result.text) as T) : (refusal(result) as T);
  } catch {
    return undefined;
  } finally {
    options.signal?.removeEventListener('abort', cancel);
    waiting.abort();
  }
}

/** Rejects once the caller's signal ends a wait that has no deadline of its own. */
function ended(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('gateway request ended')), {
      once: true,
    });
  });
}

async function deadline(wire: Wire, ms: number, signal: AbortSignal): Promise<never> {
  await wire.sleep(ms, signal);
  throw new Error('gateway request timeout');
}

function refusal(result: { text: string; status: number }): GatewayResponse {
  let reason: string | undefined;
  try {
    const parsed: unknown = JSON.parse(result.text);
    if (parsed && typeof parsed === 'object') {
      const value = (parsed as { error?: unknown }).error;
      reason = typeof value === 'string' && value ? value : undefined;
    }
  } catch {
    // A non-JSON body still names the status below.
  }
  const detail = result.text.trim().slice(0, 200);
  return {
    refused: true,
    httpStatus: result.status,
    error: reason ?? (detail ? `gateway ${result.status}: ${detail}` : `gateway ${result.status}`),
  };
}
