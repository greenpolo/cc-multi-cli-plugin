#!/usr/bin/env node
// `/multi-core:setup`: with no arguments, check what a session's gateway (serve.ts) would
// connect, provider by provider, and say what each one still needs. With `--models`, choose
// the external models `/model` lists. Nothing else needs setting up: each session's gateway
// starts when Claude starts.
import { loadProviders } from './gateway/providers/adapter.ts';
import { saveModels } from './install/installation.ts';
import { pluginInventoryOrEmpty } from './launch/claude.ts';
import { savedModels } from './launch/handshake.ts';
import {
  closeHarnesses,
  connectProviders,
  enabledProviders,
  enableInstalledProviders,
  nextStep,
} from './launch/providers.ts';

const USAGE = 'Usage: setup.ts [--models all|none|<id,id,...>|+<id,id,...>]';

function describeModels(models: string) {
  if (models === '') {
    return '/model hides external rows; Claude models remain available.';
  }
  if (models === 'all') {
    return '/model shows the full connected model catalog.';
  }
  if (models.startsWith('+')) {
    return `/model shows the curated defaults plus: ${models.slice(1).split(',').join(', ')}.`;
  }
  return `/model shows only: ${models.split(',').join(', ')}.`;
}

/**
 * Connects every provider as a session start does, in this folder, and prints one line per
 * provider: ready with its model count, not installed, or the step it still needs. A failure
 * here is the failure that keeps a session's gateway from starting.
 */
async function check() {
  const selection = await savedModels();
  if (selection !== undefined) {
    process.env.MULTI_MODELS = selection;
  }
  const args: string[] = [];
  const inventory = await pluginInventoryOrEmpty(process.cwd(), args);
  enableInstalledProviders(inventory.providers);
  const loaded = await loadProviders();
  const connection = await connectProviders(loaded, { args }).catch((error: unknown) => {
    throw new Error(
      `Multi could not start: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  const enabled = enabledProviders();
  const lines = loaded.map(({ manifest }) => {
    if (enabled && !enabled.includes(manifest.name)) {
      return `${manifest.label}: plugin not installed (/plugin install multi-${manifest.name}@cc-multi-cli-plugin to add it).`;
    }
    const count = connection.providers[manifest.name]?.rows(false).length ?? 0;
    if (count) {
      return `${manifest.label}: ready, ${count} model${count === 1 ? '' : 's'} in /model.`;
    }
    return `${manifest.label}: no models yet. Next: ${nextStep({ manifest, reason: connection.failures[manifest.name] })}.`;
  });
  await closeHarnesses(connection.providers);
  console.log(
    [
      ...lines,
      'Multi starts with every Claude Code session. After signing in or installing anything above, start a new session.',
    ].join('\n'),
  );
}

async function main() {
  const [flag, value, ...rest] = process.argv.slice(2);
  if (flag === undefined) {
    await check();
    return;
  }
  if (flag !== '--models' || value === undefined || rest.length) {
    throw new Error(USAGE);
  }
  const saved = await saveModels(value);
  console.log(`${describeModels(saved)} Run /reload-plugins or start a new session to see it.`);
}

void main().then(
  () => process.exit(),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
