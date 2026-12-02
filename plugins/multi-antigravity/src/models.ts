import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { nativeSpelling } from '../../multi-core/src/kit/adapter.ts';
import { executableInvocation, resolveExecutable } from '../../multi-core/src/kit/util.ts';
import { antigravityEnvironment } from './cli.ts';

export interface AntigravityModel {
  id: string;
  model: string;
  label: string;
  effort?: 'low' | 'medium' | 'high';
}

function parseAntigravityModels(output: string): AntigravityModel[] {
  const models = new Map<string, AntigravityModel>();
  for (const line of output.split('\n')) {
    const match = /^([a-z0-9][a-z0-9.-]*)\t([^\t\r\n]+)\r?$/.exec(line);
    if (!match) {
      continue;
    }
    const [, id, label] = match;
    models.set(id, {
      id,
      model: `multi/antigravity/${id}`,
      label: `Antigravity · ${label}`,
    });
  }
  if (!models.size) {
    throw new Error('Antigravity returned no recognized model catalog; run agy models.');
  }
  return [...models.values()];
}

export interface AntigravityModelDiscoveryOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  executable?: string;
  execFile?: typeof execFile;
  exists?: (filename: string) => boolean;
}

export async function discoverAntigravityModels(
  options: AntigravityModelDiscoveryOptions = {},
): Promise<AntigravityModel[]> {
  const platform = options.platform ?? process.platform;
  const environment = antigravityEnvironment({ ...options.env, NO_COLOR: '1' });
  const invocation = executableInvocation(
    resolveExecutable('agy', {
      platform,
      env: environment,
      configuredPath: options.executable,
      exists: options.exists,
    }),
    ['models'],
    platform,
    environment,
  );
  const { stdout } = await promisify(options.execFile ?? execFile)(
    invocation.command,
    invocation.args,
    {
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      env: environment,
      ...invocation.options,
    },
  );
  return parseAntigravityModels(stdout);
}

/** agy's effort suffixes. Each groups behind one row; Claude's effort picks the variant. */
const EFFORT_SUFFIX = /-(low|medium|high|xhigh)$/;

/**
 * What `/model` lists by default: one row per model. agy's Orchestrator presets wait for
 * the full catalog (`/multi-core:setup all`).
 */
export function antigravityDefaultRows(rows: readonly AntigravityModel[]): AntigravityModel[] {
  return rows.filter(({ id }) => !id.includes('-orchestrator'));
}

/** Group only suffix variants with no independently advertised base identity. */
export function antigravityPickerOptions(models: readonly AntigravityModel[]): AntigravityModel[] {
  const nativeIds = new Set(models.map(({ id }) => id));
  const rows = new Map<string, AntigravityModel>();
  for (const option of models) {
    const base = option.id.replace(EFFORT_SUFFIX, '');
    if (base === option.id || nativeIds.has(base)) {
      rows.set(option.id, option);
    } else if (!rows.has(base)) {
      rows.set(base, {
        id: base,
        model: `multi/antigravity/${base}`,
        label: option.label.replace(/(?:\s*[-·]\s*|\s+|\s*\()(low|medium|high|xhigh)\)?$/i, ''),
      });
    }
  }
  return [...rows.values()];
}

/**
 * The model a `Antigravity` worker runs when the Agent call names none: the newest
 * Gemini generation, a Pro model before a Flash of the same version. `agy models` marks no
 * default and lists in its own order, so the version decides.
 */
export function antigravityDefaultWorkerModel(ids: readonly string[]): string | undefined {
  let best: { id: string; rank: number[] } | undefined;
  for (const id of ids) {
    const match = /^gemini-(\d+)(?:\.(\d+))?(?:-|$)/.exec(id);
    // A worker runs at medium unless its effort says otherwise, so xhigh is never the default.
    if (!match || id.endsWith('-xhigh')) {
      continue;
    }
    // Pro before Flash, Flash before Flash-Lite; equal ranks fall to the greater id so the
    // pick never depends on the order `agy models` lists.
    const rank = [Number(match[1]), Number(match[2] ?? 0), modelTier(id)];
    const order = best ? compareRank(rank, best.rank) : 1;
    if (!best || order > 0 || (order === 0 && id > best.id)) {
      best = { id, rank };
    }
  }
  return best?.id;
}

function modelTier(id: string): number {
  if (id.includes('-pro')) {
    return 2;
  }
  return id.includes('-lite') ? 0 : 1;
}

function compareRank(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < left.length; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

function defaultVariant(models: readonly AntigravityModel[], base: string) {
  for (const effort of ['medium', 'high', 'low']) {
    const variant = models.find(({ id }) => id === `${base}-${effort}`);
    if (variant) {
      return variant;
    }
  }
  throw new Error('Antigravity base route has no advertised native variant.');
}

/** Resolve advertised variants; let agy validate effort for models without suffixes. */
export function selectAntigravityModel(
  models: readonly AntigravityModel[],
  model: string | undefined,
  effort?: unknown,
): AntigravityModel {
  const requested = nativeSpelling(model);
  const native = models.find((option) => option.model === requested);
  const row =
    native ?? antigravityPickerOptions(models).find((option) => option.model === requested);
  if (!row) {
    throw new Error('Unknown Antigravity model; run agy models for native selections.');
  }
  const selected = native ?? defaultVariant(models, row.id);
  if (effort === undefined) {
    return selected;
  }
  const level = effort === 'low' || effort === 'medium' || effort === 'high' ? effort : 'xhigh';
  const base = selected.id.replace(EFFORT_SUFFIX, '');
  if (base === selected.id) {
    // agy's own effort levels top out at high.
    return { ...selected, effort: level === 'xhigh' ? 'high' : level };
  }
  // Claude's xhigh and max take agy's xhigh variant, else high; a model without the
  // variant runs at its default rather than failing.
  const variant = (id: string) => models.find((option) => option.id === `${base}-${id}`);
  return (level === 'xhigh' ? (variant('xhigh') ?? variant('high')) : variant(level)) ?? selected;
}
