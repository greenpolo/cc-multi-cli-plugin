import type { EngineInterface, Register } from 'claude-code';
import { atom, read, update } from 'claude-code';
import type { MultiCoreDisplayTools, MultiCorePolicy } from '../types/multi-core.d.ts';
import { register as registerCompaction } from './compact.ts';
import { isActive, postJson, type Wire } from './gateway.ts';
import { register as registerLifecycle } from './lifecycle.ts';
import { type PromptSnapshot, recordPrompt, snapshotKey } from './policy.ts';
import { isHarnessModel, modelProviderLabel } from './provider.ts';
import {
  callDisplayRow,
  isDisplayTool,
  type RowsClient,
  register as registerRows,
  syncDisplayTools,
} from './rows.ts';
import { HANDSHAKE_MS, nodeOf, noticeText, readHandshake, stopServed } from './serve.ts';
import { defined } from './state.ts';
import { unsupportedNotice } from './unsupported.ts';
import { register as registerUsage } from './usage.ts';
import { register as registerWorkers } from './workers.ts';

const modKeys = atom(
  { plugin: 'multi-core', key: 'modKeys' } as const,
  {} as Record<string, string>,
);
/**
 * The gateway URL this process's mod started. It lives in `$.state`, not the environment,
 * so a `claude` this session starts (which inherits the environment) never takes the
 * parent's gateway for its own.
 */
const servedGateway = atom({ plugin: 'multi-core', key: 'servedGateway' } as const, '');

const wire = ($: EngineInterface): Wire => ({
  url: () => $.env.get('MULTI_MOD_GATEWAY_URL'),
  token: () => $.env.get('MULTI_GATEWAY_TOKEN'),
  fetch: (url, init) => $.http.fetch(url, init),
  sleep: (ms, signal) => $.clock.sleep(ms, { signal }),
  keys: { read: () => read($, modKeys), save: (change) => update($, modKeys, change) },
});

// State values are named where they are read: the engine's scan reads an atom's plugin and key
// from this file's own source, not across an import.
const policy = atom({ plugin: 'multi-core', key: 'policy' } as const, {} as MultiCorePolicy);
const displayTools = atom(
  { plugin: 'multi-core', key: 'displayTools' } as const,
  { registered: [] } as MultiCoreDisplayTools,
);

const settledRows = atom(
  { plugin: 'multi-core', key: 'settledRows' } as const,
  {} as Record<string, Record<string, unknown>>,
);

const rowsClient = ($: EngineInterface): RowsClient => ({
  wire: wire($),
  sessionId: () => $.session.id(),
  held: () => read($, displayTools),
  save: (change) => update($, displayTools, change),
  register: (tool) => $.tool.register(tool),
});

type PromptEvent = {
  session_id: string;
  cwd: string;
  permission_mode?: string;
};

// Claude Code 2.1.272 loads exactly one entry from hooks.json `modules`; compose here.
// What the hooks keep lives in `$.state` (`state.ts`), so a hot reload loses none of it.
export const register: Register = (on, options) => {
  registerUsage(on, options);
  registerLifecycle(on, options);
  registerCompaction(on, options);
  registerWorkers(on, options);
  registerRows(on);
  // One hook for every tool call (a module hooks an event once without a matcher): a
  // display row is answered here; other calls continue through the engine.
  on('tool.call', async ($, event, next) => {
    if (isDisplayTool(event.tool)) {
      return callDisplayRow(
        rowsClient($),
        event,
        (change) => update($, settledRows, change),
        next.signal,
      );
    }
    return next(event);
  });
  on('session.start', async ($, event, next) => {
    await serveSession($);
    if (await isActive(wire($))) {
      await $.command.register({
        name: 'quota',
        description: "Show the quota of the model you're using",
        immediate: true,
      });
      await greet($, await $.session.id(), await $.session.cwd());
    }
    return next(event);
  });
  on('classic.UserPromptSubmit', async ($, event, next) => {
    await recordSnapshot($, event);
    return next(event);
  });
  // Every slash command, built-ins included (they fire no prompt hook): one that does
  // nothing on the main Multi model still runs, with one line that says so.
  on('command.run', async ($, event, next) => {
    await warnUnsupported($, event.command);
    return next(event);
  });
  on('classic.SessionStart', async ($, event, next) => {
    if (typeof event.permission_mode === 'string') {
      await recordSnapshot($, event);
    }
    return next(event);
  });
};

/**
 * Every interactive session starts its own gateway (src/serve.ts) and points Claude at it
 * through the variables its handshake names. Variables a session inherited (a `claude`
 * started inside another Multi session) or left by a gateway this mod started before a hot
 * reload go back to the user's own first, so the new gateway never routes through a dead or
 * foreign one. Print and SDK runs (`claude -p`, the Agent SDK) are served only with
 * `MULTI_SERVE=1`. Any failure leaves plain Claude with a one-line notice that stays in the
 * status line.
 */
async function serveSession($: EngineInterface): Promise<void> {
  if (await $.env.get('MULTI_MOD_GATEWAY_URL')) {
    stopServed();
    await restoreSession($);
  }
  if (!(await wanted($))) {
    return;
  }
  const stream = $.process.spawn({
    argv: [
      await installedNode($),
      // Node honors HTTP(S)_PROXY only when started to: the gateway needs the user's proxy.
      '--use-env-proxy',
      `${$.plugin.root}/plugins/multi-core/src/serve.ts`,
    ],
    cwd: await $.session.cwd(),
  });
  const waiting = new AbortController();
  const late = $.clock.sleep(HANDSHAKE_MS, { signal: waiting.signal }).then(() => {
    throw new Error(`the gateway did not start within ${HANDSHAKE_MS / 1000} s`);
  });
  late.catch(() => undefined);
  try {
    const handshake = await Promise.race([
      readHandshake(stream, (text) => $.ui.log(text, { to: 'debug' })),
      late,
    ]);
    for (const [name, value] of Object.entries(handshake.env)) {
      await setVariable($, name, value || undefined);
    }
    // A new gateway knows neither this session's key nor its permission snapshot.
    await update($, servedGateway, () => handshake.env.MULTI_MOD_GATEWAY_URL ?? '');
    await update($, modKeys, () => ({}));
    await update($, policy, () => ({}));
    $.ui.status(undefined);
    if (handshake.notice) {
      $.ui.toast(noticeText(handshake.notice));
    }
  } catch (error) {
    stopServed();
    await restoreSession($);
    // A toast is gone in seconds; the status line stays, so Multi rows that answer
    // "Not available" in /model have a reason on screen.
    const off = noticeText(
      `Multi is off in this session (/multi-core:setup checks why): ${failureReason(error)}`,
    );
    $.ui.toast(off);
    $.ui.status(off);
  } finally {
    waiting.abort();
  }
}

/** Why the gateway did not start; a missing or old Node is named as such. */
function failureReason(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return /ENOENT|bad option|--use-env-proxy/.test(reason)
    ? `${reason} (Multi needs Node 24.12 or newer on PATH)`
    : reason;
}

/** Whether this session should start a gateway; says why not when the user can fix it. */
async function wanted($: EngineInterface): Promise<boolean> {
  const entrypoint = (await $.env.get('CLAUDE_CODE_ENTRYPOINT')) ?? '';
  if (entrypoint.startsWith('sdk') && (await $.env.get('MULTI_SERVE')) !== '1') {
    return false;
  }
  if (await $.env.get('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC')) {
    // The flag also blocks this mod's calls to its local gateway.
    $.ui.toast(
      'Multi is off: CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC blocks its local gateway. Set DISABLE_AUTOUPDATER, DISABLE_TELEMETRY, DISABLE_ERROR_REPORTING, DISABLE_BUG_COMMAND and DISABLE_FEEDBACK_COMMAND instead.',
    );
    return false;
  }
  return true;
}

/** The Node an earlier gateway recorded, which a desktop app's own PATH may not hold. */
async function installedNode($: EngineInterface): Promise<string> {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'));
  try {
    return nodeOf(home ? await $.fs.read(`${home}/.local/share/multi-cli/state.json`) : undefined);
  } catch {
    return nodeOf(undefined);
  }
}

/**
 * Sets one variable the handshake names (src/launch/handshake.ts `SESSION_VARIABLES`). The
 * engine admits only names spelled in this module, so each is spelled here; any other
 * name is ignored.
 */
async function setVariable($: EngineInterface, name: string, value: string | undefined) {
  switch (name) {
    case 'ANTHROPIC_BASE_URL':
      return $.env.set('ANTHROPIC_BASE_URL', value);
    case 'ANTHROPIC_CUSTOM_HEADERS':
      return $.env.set('ANTHROPIC_CUSTOM_HEADERS', value);
    case 'ENABLE_TOOL_SEARCH':
      return $.env.set('ENABLE_TOOL_SEARCH', value);
    case 'HTTPS_PROXY':
      return $.env.set('HTTPS_PROXY', value);
    case 'https_proxy':
      return $.env.set('https_proxy', value);
    case 'NO_PROXY':
      return $.env.set('NO_PROXY', value);
    case 'no_proxy':
      return $.env.set('no_proxy', value);
    case 'CLAUDE_ENV_FILE':
      return $.env.set('CLAUDE_ENV_FILE', value);
    case 'MULTI_GATEWAY_TOKEN':
      return $.env.set('MULTI_GATEWAY_TOKEN', value);
    case 'MULTI_MOD_GATEWAY_URL':
      return $.env.set('MULTI_MOD_GATEWAY_URL', value);
    default:
      return setOriginal($, name, value);
  }
}

/** The user's own values the gateway's variables replaced, for nested Claude runs. */
async function setOriginal($: EngineInterface, name: string, value: string | undefined) {
  switch (name) {
    case 'MULTI_ORIG_ANTHROPIC_BASE_URL':
      return $.env.set('MULTI_ORIG_ANTHROPIC_BASE_URL', value);
    case 'MULTI_ORIG_ANTHROPIC_CUSTOM_HEADERS':
      return $.env.set('MULTI_ORIG_ANTHROPIC_CUSTOM_HEADERS', value);
    case 'MULTI_ORIG_HTTPS_PROXY':
      return $.env.set('MULTI_ORIG_HTTPS_PROXY', value);
    case 'MULTI_ORIG_https_proxy':
      return $.env.set('MULTI_ORIG_https_proxy', value);
    case 'MULTI_ORIG_NO_PROXY':
      return $.env.set('MULTI_ORIG_NO_PROXY', value);
    case 'MULTI_ORIG_no_proxy':
      return $.env.set('MULTI_ORIG_no_proxy', value);
    case 'MULTI_ORIG_NODE_EXTRA_CA_CERTS':
      return $.env.set('MULTI_ORIG_NODE_EXTRA_CA_CERTS', value);
    case 'MULTI_ORIG_CLAUDE_ENV_FILE':
      return $.env.set('MULTI_ORIG_CLAUDE_ENV_FILE', value);
    default:
      return {};
  }
}

/** The session goes back to the user's own values: no gateway is set. */
async function restoreSession($: EngineInterface) {
  await $.env.set('ANTHROPIC_BASE_URL', await $.env.get('MULTI_ORIG_ANTHROPIC_BASE_URL'));
  await $.env.set(
    'ANTHROPIC_CUSTOM_HEADERS',
    await $.env.get('MULTI_ORIG_ANTHROPIC_CUSTOM_HEADERS'),
  );
  await $.env.set('HTTPS_PROXY', await $.env.get('MULTI_ORIG_HTTPS_PROXY'));
  await $.env.set('https_proxy', await $.env.get('MULTI_ORIG_https_proxy'));
  await $.env.set('NO_PROXY', await $.env.get('MULTI_ORIG_NO_PROXY'));
  await $.env.set('no_proxy', await $.env.get('MULTI_ORIG_no_proxy'));
  await $.env.set('CLAUDE_ENV_FILE', await $.env.get('MULTI_ORIG_CLAUDE_ENV_FILE'));
  await $.env.set('MULTI_GATEWAY_TOKEN', undefined);
  await $.env.set('MULTI_MOD_GATEWAY_URL', undefined);
  await update($, servedGateway, () => '');
}

/**
 * The gateway's first record of a session. `/clear` ends a session and starts another in the process without a
 * `session.start`, and `session.end` made the gateway forget the first, so the next
 * prompt greets it again before recording its snapshot.
 */
async function greet($: EngineInterface, sessionId: string, cwd: string) {
  await postJson(wire($), '/multi/mod/session', {
    sessionId,
    cwd,
    model: await $.session.model(),
    event: 'start',
  });
  // The new record has no snapshot yet: the next prompt posts it again.
  await update($, policy, (held) => defined({ ...held, handshake: sessionId, posted: undefined }));
}

/**
 * Records the prompt-boundary snapshot: the permission mode and workspace every
 * provider reads. It is posted only when it differs from the one the gateway holds, so
 * an unchanged prompt costs no round trip.
 */
async function recordSnapshot($: EngineInterface, event: PromptEvent) {
  if (!(await isActive(wire($)))) {
    return;
  }
  const held = await read($, policy);
  if (held.handshake !== event.session_id) {
    await greet($, event.session_id, event.cwd);
  }
  const prompt = snapshotOf(event);
  const model = await $.session.model();
  const key = snapshotKey(prompt, model);
  let posted = (await read($, policy)).posted;
  if (posted !== key) {
    posted = (await recordPrompt(wire($), prompt, model)) ? key : undefined;
  }
  await update($, policy, (latest) => defined<MultiCorePolicy>({ ...latest, prompt, posted }));
  if (isHarnessModel(model)) {
    // The display rows of this prompt's native run anchor only once their tools exist.
    await syncDisplayTools(rowsClient($));
  }
}

/** One line when the person runs a Claude Code command the main model cannot honor. */
async function warnUnsupported($: EngineInterface, command: string) {
  const model = await $.session.model();
  const notice = unsupportedNotice(command, model, modelProviderLabel(model) ?? 'this model');
  if (notice) {
    $.ui.toast(noticeText(notice));
  }
}

function snapshotOf(event: PromptEvent): PromptSnapshot {
  return defined({
    sessionId: event.session_id,
    cwd: event.cwd,
    permissionMode: event.permission_mode,
  });
}
