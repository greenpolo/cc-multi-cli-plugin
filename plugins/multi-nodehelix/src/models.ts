export interface NodeHelixModel {
  id: string;
  label: string;
  description: string;
  contextWindow: number;
  maxOutputTokens: number;
  images: boolean;
  documents: boolean;
  reasoning: boolean;
}

interface NodeHelixModelOption extends NodeHelixModel {
  model: string;
}

// Tool-capable chat models from https://nodehelix.io/pricing.json.
// Image, video, and non-tool chat entries are omitted because Claude Code sessions require tools.
export const NODEHELIX_MODELS: readonly NodeHelixModel[] = Object.freeze([
  {
    id: 'deepseek-v4.1-flash',
    label: 'DeepSeek V4.1 Flash',
    description: 'NodeHelix · Anthropic Messages',
    contextWindow: 1_024_000,
    maxOutputTokens: 32_768,
    images: true,
    documents: false,
    reasoning: false,
  },
  {
    id: 'deepseek-v4.1-flash-economy',
    label: 'DeepSeek V4.1 Flash Economy',
    description: 'NodeHelix · Anthropic Messages',
    contextWindow: 1_024_000,
    maxOutputTokens: 32_768,
    images: true,
    documents: false,
    reasoning: false,
  },
  {
    id: 'deepseek-v4-pro',
    label: 'DeepSeek V4 Pro',
    description: 'NodeHelix · Anthropic Messages',
    contextWindow: 1_024_000,
    maxOutputTokens: 32_768,
    images: false,
    documents: false,
    reasoning: true,
  },
  {
    id: 'deepseek-v4-flash',
    label: 'DeepSeek V4 Flash',
    description: 'NodeHelix · Anthropic Messages',
    contextWindow: 1_048_576,
    maxOutputTokens: 32_768,
    images: false,
    documents: false,
    reasoning: false,
  },
  {
    id: 'glm-5.4',
    label: 'GLM 5.4',
    description: 'NodeHelix · Anthropic Messages',
    contextWindow: 1_024_000,
    maxOutputTokens: 32_768,
    images: true,
    documents: false,
    reasoning: true,
  },
  {
    id: 'glm-5.3-flash',
    label: 'GLM 5.3 Flash',
    description: 'NodeHelix · Anthropic Messages',
    contextWindow: 1_024_000,
    maxOutputTokens: 32_768,
    images: true,
    documents: false,
    reasoning: false,
  },
  {
    id: 'glm-5.2',
    label: 'GLM 5.2',
    description: 'NodeHelix · Anthropic Messages',
    contextWindow: 1_024_000,
    maxOutputTokens: 32_768,
    images: false,
    documents: false,
    reasoning: true,
  },
  {
    id: 'seed-2.0-code',
    label: 'Seed 2.0 Code',
    description: 'NodeHelix · Anthropic Messages',
    contextWindow: 262_144,
    maxOutputTokens: 32_768,
    images: true,
    documents: false,
    reasoning: false,
  },
  {
    id: 'seed-2.1-turbo',
    label: 'Seed 2.1 Turbo',
    description: 'NodeHelix · Anthropic Messages',
    contextWindow: 256_000,
    maxOutputTokens: 32_768,
    images: true,
    documents: false,
    reasoning: false,
  },
  {
    id: 'seed-2.0-pro',
    label: 'Seed 2.0 Pro',
    description: 'NodeHelix · Anthropic Messages',
    contextWindow: 256_000,
    maxOutputTokens: 32_768,
    images: true,
    documents: false,
    reasoning: false,
  },
]);

// Curated default picker; other supported models remain explicitly selectable.
const DEFAULT_NODEHELIX_MODELS = [
  'deepseek-v4.1-flash',
  'deepseek-v4-pro',
  'glm-5.4',
  'glm-5.3-flash',
  'seed-2.0-code',
];

const modelById = new Map(NODEHELIX_MODELS.map((model) => [model.id, model]));

function route(id: string): string {
  return `multi/nodehelix/${id}`;
}

/** Build picker rows, optionally intersected with a model ID list. */
export function nodeHelixModelOptions(availableIds?: readonly string[]): NodeHelixModelOption[] {
  const available = availableIds === undefined ? undefined : new Set(availableIds);
  return NODEHELIX_MODELS.filter((model) => available?.has(model.id) ?? true).map((model) => ({
    ...model,
    model: route(model.id),
  }));
}

/** The NodeHelix model the Agent tool's guidance lists first. */
export const NODEHELIX_DEFAULT_WORKER_MODEL = DEFAULT_NODEHELIX_MODELS[0];

export function nodeHelixModel(id: string): NodeHelixModel | undefined {
  return modelById.get(id);
}

/** Restrict NodeHelix rows without hiding other providers. */
export function nodeHelixPickerOptions(selection: string | undefined): NodeHelixModelOption[] {
  if (selection === undefined) {
    return nodeHelixModelOptions(DEFAULT_NODEHELIX_MODELS);
  }
  return [
    ...new Set(
      selection
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ].map((id) => {
    const option = nodeHelixModelOptions([id])[0];
    if (!option) {
      throw new Error(`MULTI_NODEHELIX_MODELS: unknown NodeHelix model: ${id}`);
    }
    return option;
  });
}
