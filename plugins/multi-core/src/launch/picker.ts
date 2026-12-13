// The `/model` rows a session offers.

import { readFile } from 'node:fs/promises';
import { nativeSpelling } from '../gateway/providers/spelling.ts';
import type { ConnectedProviders } from './providers.ts';

/** One `/model` entry the launched session offers. */
interface ModelOption {
  behavesAs?: string;
  model: string;
  label: string;
  description: string;
  /** Not a picker field: written as the row's `modelSettings` auto-compact window. */
  contextWindow?: number;
}

export interface LaunchSettings {
  modelPicker: { options: ModelOption[] };
  permissions?: Record<string, unknown>;
  [key: string]: unknown;
}

export async function mergeSettings(args: string[], settings: LaunchSettings) {
  // Keep one --settings argument, preserving explicit caller settings and our picker.
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--settings' && !args[i].startsWith('--settings=')) {
      continue;
    }
    const inline = args[i].startsWith('--settings=');
    const value = inline ? args[i].slice(11) : args[i + 1];
    if (!value) {
      throw new Error('--settings requires a JSON object or file');
    }
    const extra = await readSettings(value);
    const picker = settings.modelPicker;
    Object.assign(settings, extra);
    settings.modelPicker = {
      ...picker,
      ...extra.modelPicker,
      options: [...picker.options, ...(extra.modelPicker?.options ?? [])],
    };
    args.splice(i, inline ? 1 : 2);
    i--;
  }
}

export function filterPicker(
  settings: LaunchSettings,
  selection: string | undefined,
  defaultModels: readonly string[] = [],
) {
  if (selection === undefined) {
    return;
  }
  if (selection === 'all') {
    return;
  }
  const additive = selection.startsWith('+');
  const models = [
    ...new Set(
      (additive ? `${defaultModels.join(',')},${selection.slice(1)}` : selection)
        .split(',')
        .map((model) => model.trim())
        .filter(Boolean),
    ),
  ];
  const available = new Map(settings.modelPicker.options.map((option) => [option.model, option]));
  const chosen = new Set<ModelOption>();
  for (const model of models) {
    // A tagged row stays selectable by its plain provider ID and the reverse: a selection
    // saved while the tag was on must still resolve once MULTI_DISABLE_1M_CONTEXT turns it off.
    const native = nativeSpelling(model) ?? model;
    const option = available.get(model) ?? available.get(`${native}[1m]`) ?? available.get(native);
    if (option) {
      chosen.add(option);
    } else {
      // A provider that is signed out or offline today must not turn Multi off.
      process.stderr.write(
        `Multi: /model leaves out ${model}: no connected provider offers it in this session.\n`,
      );
    }
  }
  settings.modelPicker.options = [...chosen];
}

async function readSettings(value: string) {
  const extra = JSON.parse(
    value.trimStart().startsWith('{') ? value : await readFile(value, 'utf8'),
  );
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) {
    throw new Error('Invalid --settings object');
  }
  return extra;
}

/** Client compatibility only, not provider equivalence. Both 200K profiles cap any window
 * at 200K. A row with a larger known window takes a native 1M profile, and its
 * `modelSettings` auto-compact window (install/installation.ts) brings Claude Code's window
 * down to the provider's own; Claude Code caps an auto-compact window at the profile's.
 * Provider validation remains authoritative for every requested effort value. */
function pickerProfile(adjustableEffort: boolean, contextWindow: number | undefined): string {
  if (contextWindow !== undefined && contextWindow > 200_000) {
    return 'claude-sonnet-5';
  }
  return adjustableEffort ? 'claude-sonnet-4-6' : 'claude-haiku-4-5';
}

/** Every connected provider's `/model` rows, in provider order. */
export function pickerSettings(providers: ConnectedProviders, fullCatalog = false): LaunchSettings {
  return {
    modelPicker: {
      options: Object.values(providers).flatMap((provider) =>
        provider
          .rows(fullCatalog)
          .map(({ model, label, description, adjustableEffort, contextWindow }) => ({
            model,
            label,
            description,
            behavesAs: pickerProfile(adjustableEffort, contextWindow),
            ...(contextWindow === undefined ? {} : { contextWindow }),
          })),
      ),
    },
  };
}
