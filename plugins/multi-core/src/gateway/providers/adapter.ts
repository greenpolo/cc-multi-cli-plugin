// The contract between core and a provider folder. A provider's `src/adapter.ts` default-exports
// a `ProviderAdapter`; core loads it for every `provider.json` it finds, so adding or
// removing a provider touches that provider's folder and nothing in core.

import { pathToFileURL } from 'node:url';
import type { PreparedRequest, ProviderRequestInput } from '../direct/request.ts';
import type { NativeHarness } from '../harness/native-harness.ts';
import type { ProviderUsageReader } from '../mod/provider-usage.ts';
import type { ProviderDoorHandler } from '../server/provider-door.ts';
import type { WorkerPermissions } from './agent-definitions.ts';
import { type ProviderManifest, providerDirectory, providerManifests } from './provider.ts';

/** One `/model` row a provider offers. */
interface PickerRow {
  model: string;
  label: string;
  description: string;
  /** Whether Claude Code's `/effort` applies to the row. */
  adjustableEffort: boolean;
  /**
   * The model's context window in tokens, as its own CLI sizes it. Claude Code then compacts
   * against it; without it, Claude Code assumes 200K.
   */
  contextWindow?: number;
}

/** What core hands a provider when a session launches. */
interface LaunchContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** The session's plugin selection names this provider, rather than leaving it to default. */
  explicit: boolean;
  /** The tool restrictions a native run in `cwd` takes from the user's Claude settings. */
  harnessSettings(cwd: string): Promise<WorkerPermissions>;
}

/** A provider that is signed in and usable in this session. */
export interface ConnectedProvider {
  /** The provider's `/model` rows: the curated defaults, or its whole catalog. */
  rows(fullCatalog: boolean): PickerRow[];
  /** The model the Agent tool's guidance lists first for this provider. */
  worker?: { defaultId?: (ids: readonly string[]) => string | undefined };
  /** The model a session starts on when Claude itself is signed out. */
  fallbackModel?: string;
  /** Respell a model of this provider that matches no row (a context tag, say). */
  retag?(nativeModel: string): string;
  /** `harness` providers: what runs a request, and the native tool names it can announce. */
  harness?: NativeHarness & { close(): Promise<void> };
  displayTools?: readonly string[];
  /**
   * `harness` providers: the CLI reaches the tool bridge (its config runs the relay), so
   * its runs are offered Claude Code's own tools (`claude-tools/offer.ts`).
   */
  claudeTools?: boolean;
  /**
   * `harness` providers: the hosts whose requests Multi reads when it proxies the CLI,
   * and what it does with them (`server/provider-door.ts`).
   */
  door?: ProviderDoorHandler;
  /** `direct` providers: turn one Claude request into the provider's own. */
  prepare?(input: ProviderRequestInput, model: string): PreparedRequest;
  /** `harness` providers: extra judgement of Claude's tool rules; throws to refuse. */
  checkRules?: (rules: string[] | undefined) => void;
  usage?: ProviderUsageReader;
}

/** A command a provider owns, such as `--openai-login` (`/multi-core:login`). */
interface ProviderCommand {
  help: string;
  run(): Promise<void>;
}

/** What `/multi-core:login <provider>` runs. */
interface AccountTools {
  /** Run a command attached to the terminal; resolves with its exit code. */
  run(command: string, args: string[]): Promise<number>;
  /** Run one of the provider's own commands. */
  command(flag: string): Promise<number>;
}

export interface ProviderAdapter {
  /** Sign-in state, models and runtime for this launch; undefined when not usable. */
  connect(context: LaunchContext): Promise<ConnectedProvider | undefined>;
  /**
   * Prefixes of the reasoning signatures this provider writes into Claude's history. Static,
   * so another provider's request strips them even when this one is not connected.
   */
  signaturePrefixes?: readonly string[];
  /** Launcher flags, keyed by the flag itself. */
  commands?: Readonly<Record<string, ProviderCommand>>;
  /** Environment variables the provider reads, for `--help`. */
  environment?: Readonly<Record<string, string>>;
  /** The account verb the provider answers to, and what it does. */
  account?: {
    verb: 'login' | 'connect';
    run(args: string[], tools: AccountTools): Promise<number>;
  };
}

export interface LoadedProvider {
  manifest: ProviderManifest;
  adapter: ProviderAdapter;
}

function isAdapter(value: unknown): value is ProviderAdapter {
  return (
    typeof value === 'object' &&
    value !== null &&
    'connect' in value &&
    typeof value.connect === 'function'
  );
}

/** Load one provider's adapter from its own folder. */
export async function loadProvider(manifest: ProviderManifest): Promise<LoadedProvider> {
  const file = `${providerDirectory(manifest.name)}src/adapter.ts`;
  const module: { default?: unknown } = await import(pathToFileURL(file).href);
  if (!isAdapter(module.default)) {
    throw new Error(`${file} must default-export a provider adapter`);
  }
  return { manifest, adapter: module.default };
}

/** Every provider this installation carries, in display order. */
export function loadProviders(): Promise<LoadedProvider[]> {
  return Promise.all(providerManifests().map(loadProvider));
}
