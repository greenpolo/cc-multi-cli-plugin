import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import type { Effort } from '../../multi-core/src/kit/adapter.ts';
import {
  executableInvocation,
  isRecord,
  resolveExecutable,
} from '../../multi-core/src/kit/util.ts';
import { GrokAgent } from './acp.ts';
import { grokEnvironment } from './cli.ts';

/** Claude's effort scale, lowest first; a model offers some of these. */
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly Effort[];

/**
 * The rows `/model` shows when `MULTI_GROK_MODELS` picks none: Auto, Grok's newest and
 * Composer's newest (the model Cursor made), read from the account's own list so a new
 * release such as Grok 4.8 shows without a Multi update. Every other model the account
 * has stays reachable as `multi/grok/<id>`; a full list of ~57 rows would bury the picker,
 * and short ids such as `gemini-…` or `gpt-…` would collide with the providers that own
 * those models.
 */
const DEFAULT_FAMILIES = [/^grok-(\d+(?:\.\d+)*)$/, /^composer-(\d+(?:\.\d+)*)$/];

/** `4.10` sorts after `4.9`: each dotted part compares as a number. */
function newer(a: string, b: string): boolean {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) {
      return difference > 0;
    }
  }
  return false;
}

/** The newest plain release of each default family the account lists, after Auto. */
function defaultRows(models: readonly GrokModel[]): string[] {
  const newest = DEFAULT_FAMILIES.flatMap((family) => {
    let best: { id: string; version: string } | undefined;
    for (const { id } of models) {
      const version = family.exec(id)?.[1];
      if (version && (!best || newer(version, best.version))) {
        best = { id, version };
      }
    }
    return best ? [best.id] : [];
  });
  return [...(models.some((model) => model.id === 'default') ? ['default'] : []), ...newest];
}

export interface GrokModel {
  id: string;
  model: string;
  label: string;
  default: boolean;
  /** The efforts the model takes, as Claude spells them; empty when it takes none. */
  efforts: Effort[];
}

export interface GrokSelection {
  model: GrokModel;
  effort?: Effort;
}

function route(id: string): string {
  return `multi/grok/${id}`;
}

function modelEntry(value: unknown, current: unknown): GrokModel | undefined {
  if (!isRecord(value) || typeof value.modelId !== 'string' || !value.modelId) {
    return undefined;
  }
  const meta = isRecord(value._meta) ? value._meta : {};
  const offered = Array.isArray(meta.reasoningEfforts) ? meta.reasoningEfforts : [];
  const ids = new Set(offered.map((entry) => (isRecord(entry) ? entry.id : undefined)));
  return {
    id: value.modelId,
    model: route(value.modelId),
    label: typeof value.name === 'string' && value.name ? value.name : value.modelId,
    default: value.modelId === current,
    efforts: meta.supportsReasoningEffort === false ? [] : EFFORTS.filter((e) => ids.has(e)),
  };
}

/** The models in ACP `initialize`'s answer (`_meta.modelState`). */
function parseGrokModels(answer: unknown): GrokModel[] {
  const meta = isRecord(answer) && isRecord(answer._meta) ? answer._meta : {};
  const state = isRecord(meta.modelState) ? meta.modelState : {};
  const listed = Array.isArray(state.availableModels) ? state.availableModels : [];
  const models = listed.flatMap((entry) => modelEntry(entry, state.currentModelId) ?? []);
  if (!models.length) {
    throw new Error('Grok listed no models; run grok login, then start a new session.');
  }
  return models;
}

export interface GrokModelDiscoveryOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execFile?: typeof execFile;
}

/** Signed in: `grok whoami` says "Logged in as …", signed out "Not logged in". */
async function signedIn(options: GrokModelDiscoveryOptions, env: NodeJS.ProcessEnv) {
  const platform = options.platform ?? process.platform;
  const invocation = executableInvocation(
    resolveExecutable('grok', { platform, env }),
    ['whoami'],
    platform,
    env,
  );
  const { stdout } = await promisify(options.execFile ?? execFile)(
    invocation.command,
    invocation.args,
    { timeout: 15000, maxBuffer: 1024 * 1024, env, ...invocation.options },
  );
  return !/not logged in/i.test(stdout);
}

/** The account's models, from grok's own ACP handshake; signed out, none. */
export async function discoverGrokModels(
  options: GrokModelDiscoveryOptions & { home: NodeJS.ProcessEnv },
): Promise<GrokModel[]> {
  const env = grokEnvironment({ ...options.env, ...options.home });
  if (!(await signedIn(options, env))) {
    throw new Error('Grok Build is signed out; run grok login, then start a new session.');
  }
  const agent = new GrokAgent(
    { cwd: os.tmpdir() },
    { identity: 'catalog', env: options.home, platform: options.platform },
  );
  try {
    return parseGrokModels(await agent.initialize());
  } finally {
    await agent.close();
  }
}

/** The model a Grok worker runs when the Agent call names none: the account's default. */
export function grokDefaultWorkerModel(models: readonly GrokModel[]): string | undefined {
  return (models.find((model) => model.default) ?? models[0])?.id;
}

export function grokPickerOptions(models: readonly GrokModel[], selection?: string): GrokModel[] {
  const wanted =
    selection === undefined
      ? defaultRows(models)
      : [
          ...new Set(
            selection
              .split(',')
              .map((id) => id.trim())
              .filter(Boolean),
          ),
        ];
  if (!wanted.length) {
    return models.filter((model) => model.default).slice(0, 1);
  }
  return wanted.map((id) => {
    const option = models.find((model) => model.id === id);
    if (!option) {
      throw new Error(`MULTI_GROK_MODELS: unknown Grok model: ${id}`);
    }
    return option;
  });
}

/**
 * The effort a model runs at: the one asked for, else the nearest it offers below it, else
 * its lowest. A model that takes no effort runs at its own.
 */
function effortFor(model: GrokModel, effort: unknown): Effort | undefined {
  const asked = EFFORTS.indexOf(effort as Effort);
  if (asked < 0 || !model.efforts.length) {
    return undefined;
  }
  const below = model.efforts.filter((offered) => EFFORTS.indexOf(offered) <= asked);
  return below.at(-1) ?? model.efforts[0];
}

export function selectGrokModel(
  models: readonly GrokModel[],
  model: string | undefined,
  effort?: unknown,
): GrokSelection {
  const row = models.find((option) => option.model === model);
  if (!row) {
    throw new Error('Unknown Grok model; pick one in /model.');
  }
  const chosen = effortFor(row, effort);
  return chosen ? { model: row, effort: chosen } : { model: row };
}
