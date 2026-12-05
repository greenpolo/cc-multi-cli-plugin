import { providerManifests } from '../providers/provider.ts';

type UsageProvider = string;
interface ProviderUsageRow {
  id: UsageProvider;
  name: string;
  status: 'ready' | 'unavailable' | 'disabled' | 'error';
  summary: string;
  details: string[];
  url?: string;
}
export interface ProviderUsageView {
  updatedAt: string;
  providers: ProviderUsageRow[];
}
export interface ProviderUsageOptions {
  enabled: readonly string[];
  /** Each connected provider's own account reader, keyed by provider name. */
  readers?: Readonly<Record<string, ProviderUsageReader | undefined>>;
  now?: () => number;
}
export type ProviderUsageReader = (session: string) => Promise<{
  summary: string;
  details: string[];
  status?: ProviderUsageRow['status'];
}>;
/** Read-only account lookups are cached and coalesced independently of model requests. */
export class ProviderUsageDashboard {
  private readonly cache = new Map<string, { expires: number; view: ProviderUsageView }>();
  private readonly pending = new Map<string, Promise<ProviderUsageView>>();
  private readonly now: () => number;
  private readonly options: ProviderUsageOptions;
  constructor(options: ProviderUsageOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  async read(session: string, refresh = false): Promise<ProviderUsageView> {
    const active = this.pending.get(session);
    if (active) {
      return active;
    }
    const saved = this.cache.get(session);
    if (!refresh && saved && saved.expires > this.now()) {
      return saved.view;
    }
    const request = this.collect(session);
    this.pending.set(session, request);
    try {
      const view = await request;
      if (this.cache.size >= 32) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) {
          this.cache.delete(oldest);
        }
      }
      this.cache.set(session, { expires: this.now() + 30000, view });
      return view;
    } finally {
      this.pending.delete(session);
    }
  }

  private async collect(session: string): Promise<ProviderUsageView> {
    const rows = await Promise.all(
      providerManifests().map(async ({ name, usage }): Promise<ProviderUsageRow> => {
        const row: ProviderUsageRow = {
          id: name,
          name: usage.name,
          ...(usage.url ? { url: usage.url } : {}),
          status: 'unavailable',
          summary: 'Account usage unavailable',
          details: usage.unavailable,
        };
        if (!this.options.enabled.includes(name)) {
          return {
            ...row,
            status: 'disabled',
            summary: 'Plugin not enabled',
            details: [],
          };
        }
        const reader = this.options.readers?.[name];
        if (!reader) {
          return row;
        }
        try {
          const data = await reader(session);
          return { ...row, status: 'ready', ...data };
        } catch {
          return {
            ...row,
            status: 'error',
            summary: 'Could not read the quota',
            details: [
              'Could not read the quota. Check the provider login or connection.',
              ...row.details,
            ],
          };
        }
      }),
    );
    return { updatedAt: new Date(this.now()).toISOString(), providers: rows };
  }
}
