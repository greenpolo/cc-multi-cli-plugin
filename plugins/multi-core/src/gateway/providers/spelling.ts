// Kept apart from provider.ts, which reads every manifest when it loads, so a provider's
// per-tool-call hook process can use it cheaply.

/** Claude's context tag is display metadata, never part of a native model ID. */
export function nativeSpelling(model: string | undefined): string | undefined {
  return model?.replace(/\[1m\]$/i, '');
}
