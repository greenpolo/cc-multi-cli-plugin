import type { ProviderAdapter } from '../../multi-core/src/kit/adapter.ts';
import { readZenKey, validateZenKey } from './auth.ts';
import { prepareZenRequest, zenSignaturePrefixes } from './gateway-request.ts';
import {
  ZEN_DEFAULT_WORKER_MODEL,
  ZEN_MODELS,
  zenModelOptions,
  zenPickerOptions,
} from './models.ts';
import { zenUsageReader } from './usage-adapter.ts';

const adapter: ProviderAdapter = {
  signaturePrefixes: zenSignaturePrefixes,
  async connect({ env }) {
    const apiKey = await readZenKey();
    if (!apiKey) {
      return undefined;
    }
    validateZenKey(apiKey);
    return {
      rows: (fullCatalog) =>
        (fullCatalog ? zenModelOptions() : zenPickerOptions(env.MULTI_ZEN_MODELS)).map(
          ({ model, label, efforts }) => ({
            model,
            label: `Zen · ${label}`,
            description: `Zen API billing · Claude tools${efforts ? '' : ' · native reasoning; /effort not applicable'}`,
            adjustableEffort: Boolean(efforts?.length),
          }),
        ),
      worker: { defaultId: () => ZEN_DEFAULT_WORKER_MODEL },
      prepare: (input) => prepareZenRequest(input, apiKey),
      usage: zenUsageReader(apiKey),
    };
  },
  commands: {
    '--zen-models': {
      help: 'list supported Zen models and capabilities',
      async run() {
        console.log(JSON.stringify(ZEN_MODELS, null, 2));
      },
    },
  },
  environment: {
    OPENCODE_API_KEY: 'Zen key (or use OpenCode /connect)',
    MULTI_ZEN_MODELS: 'comma-separated Zen model IDs to show, leaving other providers unchanged',
  },
};

export default adapter;
