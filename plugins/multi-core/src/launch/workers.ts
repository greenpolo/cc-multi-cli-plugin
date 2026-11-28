// The models a session's workers run on: Agent types stay Claude Code's own.

import { buildWorkerCatalog, type WorkerCatalog } from '../gateway/providers/worker-catalog.ts';
import type { ConnectedProviders } from './providers.ts';

/** The workers resolve their models from the session's picker rows. */
export function workerCatalog(
  pickerModels: readonly { model: string }[],
  providers: ConnectedProviders,
): WorkerCatalog {
  return buildWorkerCatalog(
    pickerModels,
    Object.fromEntries(Object.entries(providers).map(([name, { worker }]) => [name, worker])),
  );
}
