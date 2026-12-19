/**
 * The providers as the hooks know them. Hooks run inside Claude Code and cannot read a
 * provider folder's `provider.json`, so this is the one copy of each name, label and kind
 * outside those manifests; `npm run check:providers` fails when the two disagree.
 */
export const PROVIDERS: Readonly<Record<string, { label: string; harness: boolean }>> = {
  openai: { label: 'OpenAI', harness: false },
  antigravity: { label: 'Antigravity', harness: true },
  grok: { label: 'Grok', harness: true },
  zen: { label: 'Zen', harness: false },
  nodehelix: { label: 'NodeHelix', harness: false },
};

function providerOf(model: string | undefined) {
  return PROVIDERS[/^multi\/([a-z]+)\//.exec(model ?? '')?.[1] ?? ''];
}

/** The provider's display name, else undefined. */
export function providerLabel(name: string): string | undefined {
  return Object.hasOwn(PROVIDERS, name) ? PROVIDERS[name]?.label : undefined;
}

/** The display name of a Multi model's provider (`Antigravity`), else undefined. */
export function modelProviderLabel(model: string | undefined): string | undefined {
  return providerOf(model)?.label;
}

/**
 * The provider a worker type Multi once registered belongs to: its provider's label
 * (`Grok`), or before 0.5 `multi-grok`. Multi registers no agent types now; a
 * resumed transcript still names these.
 */
export function workerProvider(type: unknown): string | undefined {
  // A desktop session's worker types are registered by this mod, so Claude Code names
  // them with its plugin prefix (`multi-core:OpenAI`).
  const name = typeof type === 'string' ? type.replace(/^multi-core:/, '') : type;
  return Object.keys(PROVIDERS).find(
    (provider) => name === PROVIDERS[provider]?.label || name === `multi-${provider}`,
  );
}

/** These providers execute tools outside Claude Code and need policy translation. */
export function isHarnessProvider(name: string): boolean {
  return PROVIDERS[name]?.harness ?? false;
}

/** These providers execute tools outside Claude Code and need policy translation. */
export function isHarnessModel(model: string | undefined): boolean {
  return providerOf(model)?.harness ?? false;
}

/** Any Multi model: a harness, or a provider whose tool loop Claude Code runs. */
export function isMultiModel(model: string | undefined): boolean {
  return Boolean(model?.startsWith('multi/'));
}
