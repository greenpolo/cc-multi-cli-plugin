import type { ProviderUsageReader } from '../../multi-core/src/kit/adapter.ts';
import { formatAntigravityQuota, readAntigravityAccountStatus } from './quota.ts';

/** Provider-owned account usage reader injected into the core Mods dashboard. */
export function antigravityUsageReader(): ProviderUsageReader {
  return async () => formatAntigravityQuota(await readAntigravityAccountStatus());
}
