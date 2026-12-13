import os from 'node:os';
import path from 'node:path';
import { mergePermissions, type ProviderAdapter } from '../../multi-core/src/kit/adapter.ts';
import { resolveExecutable } from '../../multi-core/src/kit/util.ts';
import { GROK_TOOLS } from './acp.ts';
import { GrokHarness } from './harness.ts';
import { prepareGrokHome } from './home.ts';
import {
  discoverGrokModels,
  type GrokModel,
  grokDefaultWorkerModel,
  grokPickerOptions,
} from './models.ts';
import { grokPermissionPolicy } from './permissions.ts';
import { grokUsageReader } from './usage-adapter.ts';

const stateDirectory = path.join(os.homedir(), '.grok', 'multi-harness');

/** grok's home folder of Multi's own (`home.ts`), prepared once per gateway. */
let home: Promise<NodeJS.ProcessEnv> | undefined;
const grokHome = () => {
  home ??= prepareGrokHome(stateDirectory).then((prepared) => prepared.env);
  return home;
};

const adapter: ProviderAdapter = {
  async connect({ env, explicit, harnessSettings }) {
    let models: GrokModel[] = [];
    try {
      resolveExecutable('grok');
      models = await discoverGrokModels({ env, home: await grokHome() });
    } catch (error) {
      // Silent when the plugin is merely present: only an enabled provider reports.
      if (explicit) {
        console.error(
          `Grok choices unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (!models.length) {
      return undefined;
    }
    const harness = new GrokHarness(models, {
      stateDirectory,
      env: grokHome,
      checkPermissions: async (cwd, context) =>
        grokPermissionPolicy(mergePermissions(context, await harnessSettings(cwd))),
    });
    return {
      rows: () =>
        grokPickerOptions(models, env.MULTI_GROK_MODELS).map(({ model, label, efforts }) => ({
          model,
          label: `Grok Build - ${label}`,
          description: 'Grok Build subscription; native grok CLI',
          adjustableEffort: efforts.length > 0,
        })),
      worker: { defaultId: () => grokDefaultWorkerModel(models) },
      harness,
      displayTools: GROK_TOOLS,
      // Offered Claude Code's Agent, grok's own spawn_subagent starts Claude subagents.
      claudeTools: true,
      usage: grokUsageReader(grokHome),
    };
  },
  commands: {
    '--grok-models': {
      help: 'list every Grok Build model the account has (grok login required)',
      async run() {
        const models = await discoverGrokModels({ env: process.env, home: await grokHome() });
        console.log(JSON.stringify(models, null, 2));
      },
    },
  },
  environment: {
    MULTI_GROK_MODELS:
      'comma-separated Grok Build model IDs to show in /model (default: Auto and the newest Grok and Composer)',
  },
};

export default adapter;
