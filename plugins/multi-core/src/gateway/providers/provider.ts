// The provider table. Each provider folder (`plugins/multi-<name>/`) describes itself in a
// `provider.json` manifest; core reads those and names no provider. Every routing,
// signal and execution decision derives from `providerOf`, the one reader of a model ID's
// `multi/<provider>/` prefix.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord } from '../util/record.ts';

/** What a provider states about itself, without running any of its code. */
export interface ProviderManifest {
  /** The `<name>` of `multi/<name>/<model>` and of the `multi-<name>` plugin. */
  name: string;
  /**
   * How rows, workers and refusals name the provider. It is also the provider's Agent-tool
   * type, which Claude Code shows wherever it names an agent by type, as it shows `Explore`.
   */
  label: string;
  /** `direct`: Claude Code runs the tools. `harness`: the provider's SDK or CLI does. */
  kind: 'direct' | 'harness';
  /** Position among providers in `/model`, the worker types and `/quota`. */
  order: number;
  /** What runs a worker of this provider, for the Agent type's description. */
  runs: string;
  /** The upstream a harness bills through, reported on its completion events. */
  endpoint?: string;
  /** How to make the provider available, as `run codex login`: what a session start names
   * for an enabled provider with no models, and a request to a provider it lacks is told. */
  signIn?: string;
  usage: { name: string; url?: string; unavailable: string[] };
  /** Earlier providers this one took over (their product became this one), by name. */
  replaces?: string[];
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function parseManifest(value: unknown, file: string): ProviderManifest {
  const usage = isRecord(value) ? value.usage : undefined;
  if (
    !isRecord(value) ||
    typeof value.name !== 'string' ||
    !/^[a-z]+$/.test(value.name) ||
    typeof value.label !== 'string' ||
    (value.kind !== 'direct' && value.kind !== 'harness') ||
    typeof value.order !== 'number' ||
    typeof value.runs !== 'string' ||
    !isRecord(usage) ||
    typeof usage.name !== 'string' ||
    !strings(usage.unavailable) ||
    (value.replaces !== undefined && !strings(value.replaces))
  ) {
    throw new Error(`Invalid provider manifest ${file}`);
  }
  return value as unknown as ProviderManifest;
}

/** Every `plugins/multi-<name>/provider.json` beside core, in display order. */
function readProviderManifests(
  pluginsDirectory = fileURLToPath(new URL('../../../../', import.meta.url)),
): ProviderManifest[] {
  const manifests: ProviderManifest[] = [];
  for (const entry of readdirSync(pluginsDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('multi-')) {
      continue;
    }
    const file = path.join(pluginsDirectory, entry.name, 'provider.json');
    let source: string;
    try {
      source = readFileSync(file, 'utf8');
    } catch {
      // A folder without a manifest (core itself) is not a provider.
      continue;
    }
    const manifest = parseManifest(JSON.parse(source), file);
    if (entry.name !== `multi-${manifest.name}`) {
      throw new Error(`Provider manifest ${file} must name its own folder`);
    }
    manifests.push(manifest);
  }
  return manifests.sort((left, right) => left.order - right.order);
}

const MANIFESTS: readonly ProviderManifest[] = readProviderManifests();
const BY_NAME = new Map(MANIFESTS.map((manifest) => [manifest.name, manifest]));

/** Every provider this installation carries, in display order. */
export function providerManifests(): readonly ProviderManifest[] {
  return MANIFESTS;
}

export function providerManifest(name: string | undefined): ProviderManifest | undefined {
  return name === undefined ? undefined : BY_NAME.get(name);
}

/** The provider that took over a former one (`replaces`), if any. */
export function successorOf(name: string): ProviderManifest | undefined {
  return MANIFESTS.find((manifest) => manifest.replaces?.includes(name));
}

/** The folder a provider's code lives in, for loading its adapter. */
export function providerDirectory(name: string): string {
  return fileURLToPath(new URL(`../../../../multi-${name}/`, import.meta.url));
}

/** The provider whose `multi/<provider>/` prefix the model carries, if it is a known one. */
export function providerOf(model: unknown): string | undefined {
  if (typeof model !== 'string') {
    return undefined;
  }
  const name = /^multi\/([a-z]+)\//.exec(model)?.[1];
  return name !== undefined && BY_NAME.has(name) ? name : undefined;
}

export function isHarnessProvider(provider: string | undefined): boolean {
  return providerManifest(provider)?.kind === 'harness';
}

/** The native harness that runs the model's actions itself. */
export function harnessProvider(model: unknown): string | undefined {
  const provider = providerOf(model);
  return isHarnessProvider(provider) ? provider : undefined;
}
