#!/usr/bin/env node
// `/multi-core:login <provider>`: a provider's own sign-in, or one of its commands
// (`--cursor-models`). Browser links are emitted by the provider-owned login process. Never
// read tokens.
import { loadProvider, loadProviders } from './gateway/providers/adapter.ts';
import { providerManifest, providerManifests } from './gateway/providers/provider.ts';
import { run } from './install/process.ts';
import { handleCommand } from './launch/providers.ts';

async function usage(): Promise<string> {
  const names: string[] = [];
  for (const manifest of providerManifests()) {
    if ((await loadProvider(manifest)).adapter.account) {
      names.push(manifest.name);
    }
  }
  return `Usage: account.ts login ${names.join('|')} | --<provider command>`;
}

async function main() {
  const [command, provider, ...args] = process.argv.slice(2);
  if (command?.startsWith('--')) {
    if (await handleCommand(command, loadProviders())) {
      return 0;
    }
    throw new Error(await usage());
  }
  const manifest = providerManifest(provider);
  if (command !== 'login' || !manifest) {
    throw new Error(await usage());
  }
  const { account } = (await loadProvider(manifest)).adapter;
  if (!account) {
    throw new Error(
      `${manifest.label} signs in with its own tool, not Multi${manifest.signIn ? `: ${manifest.signIn}` : ''}.`,
    );
  }
  return account.run(args, {
    run,
    command: async (flag) => ((await handleCommand(flag, loadProviders())) ? 0 : 1),
  });
}

void main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
