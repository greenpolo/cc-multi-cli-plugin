#!/usr/bin/env node
// `/multi-core:setup`: choose the external models `/model` lists. Nothing else needs setting
// up: each session's gateway (serve.ts) does the rest when Claude starts.
import { saveModels } from './install/installation.ts';

const USAGE = 'Usage: setup.ts --models all|none|<id,id,...>|+<id,id,...>';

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

async function main() {
  const [flag, value, ...rest] = process.argv.slice(2);
  if (flag !== '--models' || value === undefined || rest.length) {
    throw new Error(USAGE);
  }
  const saved = await saveModels(value);
  console.log(`${describeModels(saved)} Run /reload-plugins or start a new session to see it.`);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
