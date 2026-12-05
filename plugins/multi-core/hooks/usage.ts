import type { EngineInterface, Register } from 'claude-code';
import { atom, read, update } from 'claude-code';
import { accepted, type GatewayResponse, getJson, type Wire } from './gateway.ts';

/** A provider's account lookup can take a few seconds; the command's own budget is 10 s. */
const usageTimeoutMs = 8500;

const modKeys = atom(
  { plugin: 'multi-core', key: 'modKeys' } as const,
  {} as Record<string, string>,
);

const wire = ($: EngineInterface): Wire => ({
  url: () => $.env.get('MULTI_MOD_GATEWAY_URL'),
  token: () => $.env.get('MULTI_GATEWAY_TOKEN'),
  fetch: (url, init) => $.http.fetch(url, init),
  sleep: (ms, signal) => $.clock.sleep(ms, { signal }),
  keys: { read: () => read($, modKeys), save: (change) => update($, modKeys, change) },
});

type QuotaRow = { id: string; name: string; status: string; summary: string; details: string[] };
type QuotaView = GatewayResponse & { providers?: QuotaRow[] };

/**
 * `/quota`, the command agy and other CLIs answer with their account quota. The provider
 * running the main agent answers alone; on a Claude model every signed-in provider answers,
 * and Claude's own limits stay under Claude Code's `/usage`.
 */
export const register = (on: Parameters<Register>[0], _options?: Parameters<Register>[1]) => {
  on('command.run', { command: 'quota' }, async ($, event) => {
    if (event.args.trim()) {
      return { text: 'Use /quota without arguments.' };
    }
    const view = accepted(
      await getJson<QuotaView>(
        wire($),
        '/multi/mod/usage',
        { sessionId: await $.session.id(), view: 'providers', refresh: 'true' },
        { timeoutMs: usageTimeoutMs },
      ),
    );
    if (!view?.providers) {
      return { text: 'Quota is unavailable: Multi is not running in this session.' };
    }
    return { text: quotaText(view.providers, await $.session.model()) };
  });
};

function quotaText(rows: readonly QuotaRow[], model: string | undefined): string {
  const main = /^multi\/([a-z]+)\//.exec(model ?? '')?.[1];
  const own = rows.find((row) => row.id === main);
  if (own) {
    return block(own);
  }
  const shown = rows.flatMap((row) => {
    if (row.status === 'ready') {
      return [block(row)];
    }
    return row.status === 'error' ? [`${row.name}: could not read the quota`] : [];
  });
  return [
    ...shown,
    `${shown.length ? '' : 'No provider reported a quota. '}Claude's own limits are under /usage.`,
  ].join('\n\n');
}

function block(row: QuotaRow): string {
  return [`${row.name} quota`, ...(row.details.length ? row.details : [row.summary])].join('\n');
}
