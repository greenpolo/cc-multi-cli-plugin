import type { ProviderUsageReader } from '../../multi-core/src/kit/adapter.ts';
import { formatGrokQuota, readGrokAuth } from './usage.ts';

/** Provider-owned account usage reader injected into the core Mods dashboard. */
export function grokUsageReader(): ProviderUsageReader {
  return async () => formatGrokQuota(await readGrokAuth());
}
