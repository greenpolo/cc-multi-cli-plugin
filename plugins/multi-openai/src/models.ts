export const MODELS = {
  'openai-sol': 'gpt-6.2-sol',
  'openai-astra': 'gpt-6.3-astra',
  'openai-terra': 'gpt-6.1-terra',
  'openai-luna': 'gpt-6-luna',
};

/**
 * Each model's context window as Codex sizes it (`context_window` in openai/codex
 * `codex-rs/models-manager/models.json`). Codex compacts at 90% of it; Claude Code compacts
 * about 33K below it.
 */
export const CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  'gpt-6.2-sol': 500_000,
  'gpt-6.3-astra': 272_000,
  'gpt-6.1-terra': 500_000,
  'gpt-6-luna': 272_000,
};

/** The OpenAI model the Agent tool's guidance lists first. */
export const OPENAI_DEFAULT_WORKER_MODEL = MODELS['openai-sol'];
