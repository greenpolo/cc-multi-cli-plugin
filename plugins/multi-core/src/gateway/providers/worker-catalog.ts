/**
 * The models a worker can run on, per signed-in provider. Agent types are Claude Code's
 * own (its built-ins and the person's agent files); Multi adds none. An Agent call's
 * `model` names one of these, and the provider that owns it runs the worker. The list
 * is the session's picker rows, the models the person can already select with /model.
 * Effort is never part of a model name; the request's effort (the Agent call's, else the session's)
 * applies, validated by the provider.
 */

import { providerManifest, providerManifests, providerOf } from './provider.ts';

/** Claude's model aliases: the Agent tool's own values, never a provider model. */
const CLAUDE_ALIASES = new Set(['sonnet', 'opus', 'haiku', 'fable', 'inherit']);
const EFFORT_SUFFIX = /^(.+)-(low|medium|high|xhigh|max)$/;

interface WorkerModel {
  /** The id the Agent tool's `model` names: `composer-2.5`, `gemini-3.8-flash`. */
  id: string;
  /** The full model the worker runs on, as its picker row spells it. */
  model: string;
}

interface ProviderWorker {
  provider: string;
  label: string;
  models: WorkerModel[];
  /** The model listed first in the Agent tool's guidance. */
  defaultId: string;
}

/** Keyed by provider name. */
export type WorkerCatalog = Readonly<Record<string, ProviderWorker>>;

export interface ResolvedWorker {
  provider: string;
  label: string;
  id: string;
  model: string;
}

export interface WorkerDefaults {
  /** Picks the recommended id from the provider's ids, in picker order; else the first. */
  defaultId?: (ids: readonly string[]) => string | undefined;
}

function providerLabel(provider: string): string {
  return providerManifest(provider)?.label ?? provider;
}

/** `multi/<provider>/<id>` split into its provider and its decoded, untagged id. */
function parseProviderModel(model: string): { provider: string; id: string } | undefined {
  const match = /^multi\/([a-z]+)\/(.+)$/.exec(model);
  const provider = providerOf(model);
  if (!match || !provider) {
    return undefined;
  }
  const raw = match[2].replace(/\[1m\]$/i, '');
  let id: string;
  try {
    id = decodeURIComponent(raw);
  } catch {
    id = raw;
  }
  return { provider, id };
}

/**
 * Group picker rows by provider. A Cursor parameter preset (`multi/cursor/<id>/<params>`)
 * is not a worker model: its parameters, effort among them, are not part of a model name.
 */
export function buildWorkerCatalog(
  rows: readonly { model: string }[],
  defaults: Partial<Record<string, WorkerDefaults>> = {},
): WorkerCatalog {
  const grouped = byProvider(rows);
  const catalog: Record<string, ProviderWorker> = {};
  for (const { name: provider } of providerManifests()) {
    const models = withoutEffortVariants(grouped.get(provider));
    const first = models?.[0];
    if (!models || !first) {
      continue;
    }
    const ids = models.map((entry) => entry.id);
    const preferred = defaults[provider]?.defaultId?.(ids);
    catalog[provider] = {
      provider,
      label: providerLabel(provider),
      models,
      defaultId: preferred && ids.includes(preferred) ? preferred : first.id,
    };
  }
  return catalog;
}

function byProvider(rows: readonly { model: string }[]): Map<string, WorkerModel[]> {
  const grouped = new Map<string, WorkerModel[]>();
  for (const { model } of rows) {
    const parsed = parseProviderModel(model);
    if (!parsed || parsed.id.includes('/')) {
      continue;
    }
    const models = grouped.get(parsed.provider) ?? [];
    if (!models.some((entry) => entry.id === parsed.id)) {
      models.push({ id: parsed.id, model });
    }
    grouped.set(parsed.provider, models);
  }
  return grouped;
}

/** A native id that only adds an effort to another listed id (`x-high` beside `x`). */
function withoutEffortVariants(models: WorkerModel[] | undefined): WorkerModel[] | undefined {
  const ids = new Set(models?.map((entry) => entry.id));
  const kept = models?.filter((entry) => {
    const base = EFFORT_SUFFIX.exec(entry.id)?.[1];
    return !(base && ids.has(base));
  });
  return kept?.length ? kept : undefined;
}

/**
 * The paragraph the Agent tool's description gains: any agent type runs on another
 * provider when `model` names one of its models. Empty when no provider is signed in.
 */
export function modelGuidance(catalog: WorkerCatalog): string {
  const lines = Object.values(catalog).map((worker) => {
    const ids = [worker.defaultId, ...worker.models.map((entry) => entry.id)];
    const runs = providerManifest(worker.provider)?.runs;
    return `- ${worker.label}${runs ? ` (${runs})` : ''}: ${[...new Set(ids)].join(', ')}`;
  });
  if (!lines.length) {
    return '';
  }
  return `\n\nAny agent type can run on another model: pass one of these as \`model\` instead of a Claude alias, and that CLI runs the agent with the type's own instructions, tools and permission mode.\n${lines.join('\n')}`;
}

function available(worker: ProviderWorker): string {
  return `${worker.label} models: ${worker.models.map((entry) => entry.id).join(', ')}.`;
}

function find(worker: ProviderWorker, id: string): WorkerModel | undefined {
  const wanted = id.toLowerCase();
  return worker.models.find((entry) => entry.id.toLowerCase() === wanted);
}

/** True for the Agent tool's own Claude values (`sonnet`, `inherit`...). */
export function isClaudeAlias(model: string): boolean {
  return CLAUDE_ALIASES.has(model.trim().toLowerCase());
}

/**
 * The provider model an Agent call names: `gemini-3.8-flash` or
 * `multi/antigravity/gemini-3.8-flash` runs the agent on the provider that owns it.
 * Anything else fails with every provider's models named.
 */
export function resolveProviderModel(catalog: WorkerCatalog, requested: string): ResolvedWorker {
  const wanted = requested.trim();
  const parsed = parseProviderModel(wanted);
  const id = parsed?.id ?? wanted;
  const owner = parsed
    ? catalog[parsed.provider]
    : Object.values(catalog).find((worker) => find(worker, wanted));
  const entry = owner && find(owner, id);
  if (!owner || !entry) {
    const variant = EFFORT_SUFFIX.exec(id);
    const hint =
      variant && Object.values(catalog).some((worker) => find(worker, variant[1]))
        ? ` Effort is not part of a model name: pass "${variant[1]}".`
        : '';
    const known = Object.values(catalog).map(available).join(' ');
    throw new Error(`No connected provider runs model "${wanted}".${hint} ${known}`.trim());
  }
  return { provider: owner.provider, label: owner.label, id: entry.id, model: entry.model };
}
