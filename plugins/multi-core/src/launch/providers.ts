// The providers of a session: which are enabled, which connect, what each one's native runs
// answer to, and the commands each one owns.

import {
  type ConnectedProvider,
  type LoadedProvider,
  loadProviders,
} from '../gateway/providers/adapter.ts';
import { successorOf } from '../gateway/providers/provider.ts';
import { readHarnessSettings } from '../gateway/providers/harness-settings.ts';
import type { LaunchSettings } from './picker.ts';

/** The connected providers by name, in display order. */
export type ConnectedProviders = Readonly<Record<string, ConnectedProvider>>;

/** Provider names from a comma-separated list; a name no provider folder answers to fails later. */
function providerSelection(value: string | undefined): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const names = value.split(',').filter(Boolean);
  for (const id of names) {
    if (!/^[a-z]+$/.test(id)) {
      throw new Error(`Unknown Multi provider: ${id}`);
    }
  }
  // A provider whose product became another one is read as its successor.
  return [...new Set(names.map((id) => successorOf(id)?.name ?? id))];
}

/** The providers this session may use: `MULTI_ENABLED_PROVIDERS`, else every one. */
export const enabledProviders = () => providerSelection(process.env.MULTI_ENABLED_PROVIDERS);

/** The caller's settings are known only once the picker is built; native runs read them later. */
export interface CallerSettings {
  args: string[];
  settings?: LaunchSettings;
}

/**
 * Connect every enabled provider at once: the probes are independent, and one model
 * listing alone can take 15 s.
 */
export async function connectProviders(
  loaded: readonly LoadedProvider[],
  caller: CallerSettings,
): Promise<ConnectedProviders> {
  const selected = enabledProviders();
  const unknown = selected?.find((name) => !loaded.some(({ manifest }) => manifest.name === name));
  if (unknown !== undefined) {
    throw new Error(`Unknown Multi provider: ${unknown}`);
  }
  const enabled = loaded.filter(({ manifest }) => selected?.includes(manifest.name) ?? true);
  const connected = await Promise.all(
    enabled.map(({ manifest, adapter }) =>
      adapter.connect({
        cwd: process.cwd(),
        env: process.env,
        explicit: selected?.includes(manifest.name) ?? false,
        harnessSettings: (cwd) => readHarnessSettings(cwd, caller.args, caller.settings ?? {}),
      }),
    ),
  );
  const providers: Record<string, ConnectedProvider> = {};
  for (const [index, provider] of connected.entries()) {
    if (provider) {
      providers[enabled[index].manifest.name] = provider;
    }
  }
  return providers;
}

/**
 * The providers a session was asked for (its enabled provider plugins, or
 * `MULTI_ENABLED_PROVIDERS`) that brought no models: signed out, or their CLI missing.
 */
export function providersWithoutModels(
  loaded: readonly LoadedProvider[],
  providers: ConnectedProviders,
) {
  const selected = enabledProviders();
  return loaded
    .filter(({ manifest }) => selected?.includes(manifest.name))
    .filter(({ manifest }) => !providers[manifest.name]?.rows(false).length)
    .map(({ manifest }) => manifest);
}

/** Every native harness releases its locks and child processes before the gateway exits. */
export async function closeHarnesses(providers: ConnectedProviders) {
  for (const { harness } of Object.values(providers)) {
    await harness?.close();
  }
}

function help(loaded: readonly LoadedProvider[]): string {
  const commands = loaded.flatMap(({ adapter }) => Object.entries(adapter.commands ?? {}));
  const environment = loaded.flatMap(({ adapter }) => Object.entries(adapter.environment ?? {}));
  return [
    `Usage: node plugins/multi-core/src/account.ts [${commands.map(([flag]) => flag).join(' | ')}]`,
    ...commands.map(([flag, command]) => `${flag}: ${command.help}`),
    ...environment.map(([name, text]) => `${name}: ${text}`),
    'MULTI_MODELS: comma-separated full model IDs to show in /model (unset: defaults; empty: hide external rows)',
  ].join('\n');
}

/** Run a command a provider owns, or `--help`; false when no provider owns it. */
export async function handleCommand(command: string, loaded = loadProviders()): Promise<boolean> {
  const providers = await loaded;
  if (command === '--help') {
    console.log(help(providers));
    return true;
  }
  for (const { adapter } of providers) {
    const owned = adapter.commands?.[command];
    if (owned) {
      await owned.run();
      return true;
    }
  }
  return false;
}
