import type { ProviderUsageReader } from '../../multi-core/src/kit/adapter.ts';
import { formatGrokUsage, readGrokUsage } from './usage.ts';

/** Provider-owned account usage reader injected into the core Mods dashboard. */
export function grokUsageReader(env: () => Promise<NodeJS.ProcessEnv>): ProviderUsageReader {
  return async () => formatGrokUsage(await readGrokUsage({ env: await env() }));
}
