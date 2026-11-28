export const MODELS = {
  'openai-sol': 'gpt-6.2-sol',
  'openai-astra': 'gpt-6.2-astra',
  'openai-sol-6.1': 'gpt-6.1-sol',
  'openai-astra-6': 'gpt-6-astra',
  'openai-terra': 'gpt-6.1-terra',
  'openai-luna': 'gpt-6-luna',
};

/** The OpenAI model the Agent tool's guidance lists first. */
export const OPENAI_DEFAULT_WORKER_MODEL = MODELS['openai-sol'];
