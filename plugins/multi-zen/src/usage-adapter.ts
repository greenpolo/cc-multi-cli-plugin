import type { ProviderUsageReader } from '../../multi-core/src/kit/adapter.ts';
import { formatZenQuota, readZenQuota } from './usage.ts';

/** Provider-owned account usage reader injected into the core Mods dashboard. */
export function zenUsageReader(apiKey: string): ProviderUsageReader {
  return async () => formatZenQuota(await readZenQuota({ apiKey }));
}
