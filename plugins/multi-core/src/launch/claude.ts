// The plugins Claude has enabled here, for the workers they define and the providers they turn on.

import {
  type PluginPermissionInventory,
  pluginPermissions,
} from '../gateway/providers/agent-definitions.ts';

/** A plugin inventory that cannot be read means no plugin workers, not no session. */
export async function pluginInventoryOrEmpty(cwd: string, args: readonly string[]) {
  try {
    return await pluginPermissions(cwd, args);
  } catch (error) {
    process.stderr.write(
      `Multi: could not list Claude plugins (${error instanceof Error ? error.message.split('\n', 1)[0] : String(error)}); plugin-provided workers are unavailable.\n`,
    );
    return { permissions: {} } satisfies PluginPermissionInventory;
  }
}
