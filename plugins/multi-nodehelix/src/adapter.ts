import type { ProviderAdapter } from '../../multi-core/src/kit/adapter.ts';
import { readNodeHelixKey, validateNodeHelixKey } from './auth.ts';
import { nodeHelixSignaturePrefixes, prepareNodeHelixRequest } from './gateway-request.ts';
import {
  NODEHELIX_DEFAULT_WORKER_MODEL,
  NODEHELIX_MODELS,
  nodeHelixModelOptions,
  nodeHelixPickerOptions,
} from './models.ts';

const adapter: ProviderAdapter = {
  signaturePrefixes: nodeHelixSignaturePrefixes,
  async connect({ env }) {
    const apiKey = readNodeHelixKey(env);
    if (!apiKey) {
      return undefined;
    }
    validateNodeHelixKey(apiKey);
    return {
      rows: (fullCatalog) =>
        (fullCatalog
          ? nodeHelixModelOptions()
          : nodeHelixPickerOptions(env.MULTI_NODEHELIX_MODELS)
        ).map(({ model, label, contextWindow, reasoning }) => ({
          model,
          label: `NodeHelix · ${label}`,
          description: `NodeHelix API billing · Claude tools · ${reasoning ? 'native reasoning; ' : ''}/effort not applicable`,
          adjustableEffort: false,
          contextWindow,
        })),
      worker: { defaultId: () => NODEHELIX_DEFAULT_WORKER_MODEL },
      prepare: (input) => prepareNodeHelixRequest(input, apiKey),
    };
  },
  commands: {
    '--nodehelix-models': {
      help: 'list supported NodeHelix models and capabilities',
      async run() {
        console.log(JSON.stringify(NODEHELIX_MODELS, null, 2));
      },
    },
  },
  environment: {
    NODEHELIX_API_KEY: 'NodeHelix API key (https://nodehelix.io/dashboard/ai)',
    MULTI_NODEHELIX_MODELS:
      'comma-separated NodeHelix model IDs to show, leaving other providers unchanged',
  },
};

export default adapter;
