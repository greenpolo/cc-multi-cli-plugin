#!/usr/bin/env node
// A session's gateway, started by the mod (hooks/register.ts) in the session's own folder and
// environment when the session starts. It writes one handshake line on stdout
// (launch/handshake.ts) and ends when the mod asks (`/multi/mod/stop`), when the Claude Code
// that started it is gone, or when it is killed.

import { loadProviders } from './gateway/providers/adapter.ts';
import type { ProviderManifest } from './gateway/providers/provider.ts';
import {
  recordNode,
  retireLauncher,
  trustFrontDoor,
  updatePickerRows,
} from './install/installation.ts';
import { withoutGateway } from './install/process.ts';
import { installCertificate, trustedCertificate, trustedNow } from './launch/certificate.ts';
import { pluginInventoryOrEmpty } from './launch/claude.ts';
import { frontDoorWanted } from './launch/front-door.ts';
import { frontDoorFor, type OpenGateway, openGateway } from './launch/gateway.ts';
import { handshake, savedModels } from './launch/handshake.ts';
import {
  type CallerSettings,
  connectProviders,
  providersWithoutModels,
} from './launch/providers.ts';

const PARENT_CHECK_MS = 2000;

/** Remote Control needs the front door, which needs Claude to trust its certificate. */
const UNTRUSTED =
  "Multi: Remote Control is off in this session because Claude does not trust Multi's gateway yet; it will from your next session.";
const INSTALLED =
  "Multi is on. It named its gateway's certificate in Claude's settings (env.NODE_EXTRA_CA_CERTS), so Remote Control works from your next session.";
const RETIRED =
  'Multi now starts with plain claude: it removed its old claude-multi command and PATH block.';

/**
 * The session's own environment: a gateway a hot reload replaced, or the one of a session
 * that started this Claude, is not this gateway's way out.
 */
function useOwnEnvironment() {
  const own = withoutGateway(process.env);
  for (const name of Object.keys(process.env)) {
    if (!(name in own)) {
      delete process.env[name];
    }
  }
  Object.assign(process.env, own);
}

/**
 * The Multi provider plugins enabled here are the providers this session connects. With
 * none (a checkout loaded with `--plugin-dir`), every provider with a login connects.
 */
function enableInstalledProviders(providers: string[] | undefined) {
  if (!providers?.length || process.env.MULTI_ENABLED_PROVIDERS !== undefined) {
    return;
  }
  process.env.MULTI_ENABLED_PROVIDERS = providers.join(',');
  // Antigravity's permission hook is global to the machine, so it runs only when enabled.
  if (providers.includes('antigravity')) {
    process.env.MULTI_ANTIGRAVITY = '1';
  }
}

async function main() {
  useOwnEnvironment();
  const cwd = process.cwd();
  const selection = await savedModels();
  if (selection !== undefined) {
    process.env.MULTI_MODELS = selection;
  }
  const args: string[] = [];
  const caller: CallerSettings = { args };
  const pluginInventory = await pluginInventoryOrEmpty(cwd, args);
  enableInstalledProviders(pluginInventory.providers);
  const loaded = loadProviders();
  const retired = await retireLauncher().catch((error: unknown) => {
    process.stderr.write(`Multi: the old claude-multi command was not removed: ${String(error)}\n`);
    return false;
  });
  const frontDoor = frontDoorWanted(process.env);
  // What Claude read at its start, before this session renews anything.
  const trustedAtStart = await trustedNow(process.env.NODE_EXTRA_CA_CERTS);
  // Each session keeps what later ones need: the certificate Claude trusts at its start.
  const installedNow = frontDoor
    ? await trustFrontDoor(process.env, installCertificate).catch((error: unknown) => {
        process.stderr.write(`Multi: Remote Control certificate not set up: ${String(error)}\n`);
        return false;
      })
    : false;
  const providers = await loaded.then((all) => connectProviders(all, caller));
  const missing = providersWithoutModels(await loaded, providers);
  // The front door serves only a certificate this Claude read at its own start.
  const trusted = frontDoor ? await trustedCertificate(trustedAtStart) : undefined;
  let gateway: OpenGateway | undefined;
  const stop = () => {
    void (gateway?.close() ?? Promise.resolve()).finally(() => process.exit(0));
  };
  gateway = await openGateway({
    args,
    caller,
    loaded,
    providers,
    pluginInventory,
    cwd,
    frontDoor: trusted ? frontDoorFor(trusted) : undefined,
    onStop: stop,
  });
  try {
    await updatePickerRows(gateway.settings.modelPicker.options);
    await recordNode(process.execPath);
  } catch (error) {
    process.stderr.write(`Multi: /model rows not updated: ${String(error)}\n`);
  }
  const notice = noticeOf(retired, frontDoor && !gateway.frontDoor, installedNow, missing);
  process.stdout.write(`${JSON.stringify(handshake(gateway, notice))}\n`);
  watchParent(process.ppid, stop);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

/** One line for the session's start; what needs the user comes first. */
function noticeOf(
  retired: boolean,
  untrusted: boolean,
  installedNow: boolean,
  missing: readonly ProviderManifest[],
) {
  const named = missing.map(({ label, signIn }) => (signIn ? `${label} (${signIn})` : label));
  const parts = named.length
    ? [`Multi has no models from ${named.join(', ')}; start a new session after.`]
    : [];
  if (untrusted) {
    parts.push(installedNow ? INSTALLED : UNTRUSTED);
  } else if (retired) {
    parts.push(RETIRED);
  }
  return parts.length ? parts.join(' ') : undefined;
}

/** No gateway outlives the Claude Code that started it, however that one ended. */
function watchParent(parent: number, stop: () => void) {
  setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch {
      stop();
    }
  }, PARENT_CHECK_MS).unref();
}

void main().catch((error: unknown) => {
  process.stderr.write(
    `Multi gateway: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
