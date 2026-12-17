// What Multi keeps outside the plugin: `~/.local/share/multi-cli/state.json`, the front door's
// certificate beside it, and three entries in Claude's user settings (`env.NODE_EXTRA_CA_CERTS`,
// the `multi/` rows of `modelPicker`, and their `modelSettings` auto-compact windows). Each session's gateway (serve.ts) writes them;
// `/multi-core:uninstall` takes them back. Releases before 0.5 also installed a launch
// command and a PATH block in a shell profile; the first session of this release removes them.

import { mkdir, readdir, readFile, rm, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile } from '../gateway/util/atomic-write.ts';
import { isRecord } from '../gateway/util/record.ts';
import { lockStateFile } from '../gateway/util/state-lock.ts';

const begin = '# >>> multi-cli >>>';
const end = '# <<< multi-cli <<<';

export interface Installation {
  /** The Node the last gateway ran on, for a desktop app whose PATH may not hold one. */
  node?: string;
  /** Saved `MULTI_MODELS` picker selection (`/multi-core:setup`); undefined keeps the defaults. */
  models?: string;
  /** What Multi changed in Claude's own settings; uninstall reverses it. */
  settings?: ClaudeChanges;
  /** A launch command and PATH block of a release before 0.5, until it is removed. */
  legacy?: LegacyLauncher;
}

/** Claude's user settings file Multi changed, and what its trust entry replaced. */
interface ClaudeChanges {
  settingsFile: string;
  /** The trust file `env.NODE_EXTRA_CA_CERTS` names while Multi is installed. */
  trustFile?: string;
  /** What `env.NODE_EXTRA_CA_CERTS` held before; absent, nothing. */
  previousExtraCerts?: string;
  /**
   * The `modelSettings.<model>.autoCompactWindow` values Multi wrote, by model. A value that
   * differs from the recorded one is the user's own (`/autocompact`), and is kept.
   */
  windows?: Record<string, number>;
}

interface LegacyLauncher {
  shellFile: string;
  block: string;
  shims: string[];
}

export function installationDirectory(homedir = os.homedir()) {
  return path.join(homedir, '.local', 'share', 'multi-cli');
}

async function optionalText(file: string) {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return '';
    }
    throw error;
  }
}

const isString = (value: unknown): value is string => typeof value === 'string';

function changesOf(value: unknown): ClaudeChanges | undefined {
  const record = value as Partial<ClaudeChanges> | undefined;
  if (!record || !isString(record.settingsFile)) {
    return undefined;
  }
  return {
    settingsFile: record.settingsFile,
    ...(isString(record.trustFile) ? { trustFile: record.trustFile } : {}),
    ...(isString(record.previousExtraCerts)
      ? { previousExtraCerts: record.previousExtraCerts }
      : {}),
    ...(isRecord(record.windows) ? { windows: windowsOf(record.windows) } : {}),
  };
}

function windowsOf(value: Record<string, unknown>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, number] =>
      Number.isSafeInteger(entry[1]),
    ),
  );
}

/** The recorded state, reading what earlier releases wrote too. */
export async function readInstallation(directory = installationDirectory()): Promise<Installation> {
  const text = await optionalText(path.join(directory, 'state.json'));
  if (!text.trim()) {
    return {};
  }
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid Multi installation state');
  }
  const settings = changesOf(value.settings) ?? changesOf(value.desktop);
  const legacy =
    value.legacy ??
    (isString(value.shellFile) && isString(value.block)
      ? { shellFile: value.shellFile, block: value.block, shims: value.shims ?? [] }
      : undefined);
  return {
    ...(isString(value.node) ? { node: value.node } : {}),
    ...(isString(value.models) ? { models: value.models } : {}),
    ...(settings ? { settings } : {}),
    ...(legacy ? { legacy } : {}),
  };
}

async function writeState(directory: string, state: Installation) {
  await atomicWriteFile(path.join(directory, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, {
    mode: 0o600,
    platform: process.platform,
  });
}

/**
 * Change the state, and anything else `change` writes, while no other session does: two
 * sessions starting at once would otherwise lose one's change to Claude's settings.
 */
async function withInstallation<T>(
  change: (state: Installation) => Promise<{ state?: Installation; result: T }>,
  directory = installationDirectory(),
): Promise<T> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // The marker is its own file: the lock creates it and removes it on release.
  const release = await lockStateFile(path.join(directory, 'state.lock'), { waitMs: 10000 });
  try {
    const { state, result } = await change(await readInstallation(directory));
    if (state) {
      await writeState(directory, state);
    }
    return result;
  } finally {
    await release();
  }
}

/** Normalize a `--models` value: `all` requests the full connected catalog. */
function normalizeModels(value: string, previous?: string): string {
  if (value.trim().toLowerCase() === 'all') {
    return 'all';
  }
  if (value.trim().toLowerCase() === 'none') {
    return '';
  }
  const additive = value.trim().startsWith('+');
  const models = (additive ? value.trim().slice(1) : value)
    .split(',')
    .map((model) => model.trim())
    .filter(Boolean);
  if (additive && models.length === 0) {
    throw new Error('Add at least one full model ID after --models +.');
  }
  // A picker row may display a context tag, so that is the spelling a user copies out of
  // /model and pastes here. Accept it and store the untagged ID, which is the stable one
  // (`nativeSpelling()` in gateway/providers/spelling.ts).
  const persisted = models.map((model) => model.replace(/\[1m\]$/i, ''));
  for (const model of persisted) {
    if (!/^multi\/[a-z]+\/[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(model)) {
      throw new Error(
        `Invalid picker model ID: ${JSON.stringify(model)}. Use full IDs such as multi/openai/gpt-6.3-astra, or all/none.`,
      );
    }
  }
  if (!additive) {
    return [...new Set(persisted)].join(',');
  }
  if (previous === 'all') {
    return 'all';
  }
  const base = previous?.startsWith('+') ? previous.slice(1) : previous;
  const combined = [...new Set([...(base ? base.split(',') : []), ...persisted])].join(',');
  return previous === undefined || previous.startsWith('+') ? `+${combined}` : combined;
}

/** Save the `/model` selection later sessions show. */
export function saveModels(models: string) {
  return withInstallation(async (state) => {
    const saved = normalizeModels(models, state.models);
    return { state: { ...state, models: saved }, result: saved };
  });
}

/** Record the Node this gateway runs on, for sessions whose PATH holds none. */
export function recordNode(node: string) {
  return withInstallation(async (state) =>
    state.node === node ? { result: undefined } : { state: { ...state, node }, result: undefined },
  );
}

/** Claude Code's user settings file. */
function claudeSettingsFile(env: NodeJS.ProcessEnv = process.env, homedir = os.homedir()) {
  return path.join(env.CLAUDE_CONFIG_DIR ?? path.join(homedir, '.claude'), 'settings.json');
}

type ClaudeSettings = Record<string, unknown> & {
  env?: Record<string, string>;
  modelPicker?: { options?: Array<{ model?: unknown }> } & Record<string, unknown>;
  modelSettings?: Record<string, unknown>;
};

async function readClaudeSettings(file: string): Promise<ClaudeSettings> {
  const text = await optionalText(file);
  if (!text.trim()) {
    return {};
  }
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${file} does not hold a settings object; refusing to change it.`);
  }
  return value as ClaudeSettings;
}

async function writeClaudeSettings(file: string, settings: ClaudeSettings) {
  await mkdir(path.dirname(file), { recursive: true });
  await atomicWriteFile(file, `${JSON.stringify(settings, null, 2)}\n`, {
    platform: process.platform,
  });
}

/**
 * Name the front door's trust file (`install`, which makes or renews the certificate given
 * the user's own extra certificates) in Claude's user settings. True when the settings did
 * not name it yet: this Claude started without trusting the gateway.
 */
export function trustFrontDoor(
  env: NodeJS.ProcessEnv,
  install: (extraCerts: string | undefined) => Promise<string>,
): Promise<boolean> {
  return withInstallation(async (state) => {
    const settingsFile = state.settings?.settingsFile ?? claudeSettingsFile(env);
    const settings = await readClaudeSettings(settingsFile);
    const named = settings.env?.NODE_EXTRA_CA_CERTS;
    const ourFile = state.settings?.trustFile;
    const own = named ?? env.NODE_EXTRA_CA_CERTS;
    // The user's own extra certificates: what the settings named before Multi's trust file.
    const previousExtraCerts =
      ourFile !== undefined && own === ourFile ? state.settings?.previousExtraCerts : own;
    const trustFile = await install(previousExtraCerts);
    const changes: ClaudeChanges = {
      settingsFile,
      trustFile,
      ...(previousExtraCerts === undefined ? {} : { previousExtraCerts }),
    };
    if (named === trustFile) {
      return { state: { ...state, settings: changes }, result: false };
    }
    settings.env = { ...settings.env, NODE_EXTRA_CA_CERTS: trustFile };
    await writeClaudeSettings(settingsFile, settings);
    return { state: { ...state, settings: changes }, result: true };
  });
}

const isMultiRow = (option: { model?: unknown }) =>
  typeof option.model === 'string' && option.model.startsWith('multi/');

/** One `/model` row as Multi offers it: `contextWindow` goes to `modelSettings`, not the row. */
interface PickerRowSetting {
  model: string;
  contextWindow?: number;
}

/**
 * Put the connected providers' rows in Claude's own `/model` picker, keeping every row of
 * the user's own, and give each row with a known context window its auto-compact window,
 * so Claude Code compacts against the provider's real window rather than one it assumes.
 * Writes only on a change.
 */
export function updatePickerRows(
  rows: ReadonlyArray<PickerRowSetting>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  return withInstallation(async (state) => {
    const changes = state.settings ?? { settingsFile: claudeSettingsFile(env) };
    const settings = await readClaudeSettings(changes.settingsFile);
    const before = JSON.stringify(settings);
    const own = (settings.modelPicker?.options ?? []).filter((option) => !isMultiRow(option));
    const options = [...own, ...rows.map(({ contextWindow: _window, ...row }) => row)];
    if (JSON.stringify(settings.modelPicker?.options ?? []) !== JSON.stringify(options)) {
      settings.modelPicker = { ...settings.modelPicker, options };
    }
    const wanted = Object.fromEntries(
      rows.flatMap(({ model, contextWindow }) =>
        contextWindow === undefined ? [] : [[model, contextWindow]],
      ),
    );
    const windows = writeWindows(settings, changes.windows ?? {}, wanted);
    const next: ClaudeChanges = { ...changes, windows };
    if (Object.keys(windows).length === 0) {
      delete next.windows;
    }
    const recorded = JSON.stringify(changes.windows ?? {}) === JSON.stringify(windows);
    const nextState = state.settings && recorded ? undefined : { ...state, settings: next };
    if (JSON.stringify(settings) === before) {
      return { state: nextState, result: false };
    }
    await writeClaudeSettings(changes.settingsFile, settings);
    return { state: nextState, result: true };
  });
}

/**
 * Set `modelSettings.<model>.autoCompactWindow` to each wanted window and take back the ones
 * Multi wrote that are no longer wanted. A window that is not the one Multi recorded is the
 * user's own and stays. Returns the windows Multi now owns.
 */
function writeWindows(
  settings: ClaudeSettings,
  ours: Readonly<Record<string, number>>,
  wanted: Readonly<Record<string, number>>,
): Record<string, number> {
  const owned: Record<string, number> = {};
  const models = settings.modelSettings ?? {};
  for (const model of new Set([...Object.keys(ours), ...Object.keys(wanted)])) {
    const entry = isRecord(models[model]) ? { ...models[model] } : {};
    const current = entry.autoCompactWindow;
    if (current !== undefined && current !== ours[model]) {
      continue;
    }
    if (wanted[model] === undefined) {
      delete entry.autoCompactWindow;
    } else {
      entry.autoCompactWindow = wanted[model];
      owned[model] = wanted[model];
    }
    if (Object.keys(entry).length === 0) {
      delete models[model];
    } else {
      models[model] = entry;
    }
  }
  if (Object.keys(models).length === 0) {
    delete settings.modelSettings;
  } else {
    settings.modelSettings = models;
  }
  return owned;
}

/** Undo `trustFrontDoor` and `updatePickerRows`, leaving the user's own settings as they were. */
async function restoreClaudeSettings(changes: ClaudeChanges) {
  const settings = await readClaudeSettings(changes.settingsFile);
  if (changes.trustFile && settings.env?.NODE_EXTRA_CA_CERTS === changes.trustFile) {
    const { NODE_EXTRA_CA_CERTS: _ours, ...env } = settings.env;
    settings.env =
      changes.previousExtraCerts === undefined
        ? env
        : { ...env, NODE_EXTRA_CA_CERTS: changes.previousExtraCerts };
    if (Object.keys(settings.env).length === 0) {
      delete settings.env;
    }
  }
  writeWindows(settings, changes.windows ?? {}, {});
  if (settings.modelPicker?.options) {
    const options = settings.modelPicker.options.filter((option) => !isMultiRow(option));
    if (options.length === 0 && Object.keys(settings.modelPicker).length === 1) {
      delete settings.modelPicker;
    } else {
      settings.modelPicker = { ...settings.modelPicker, options };
    }
  }
  await writeClaudeSettings(changes.settingsFile, settings);
}

function normalizeLineEndings(source: string) {
  return source.replaceAll('\r\n', '\n');
}

/** The shell profile without Multi's marked PATH block; unchanged when it holds none. */
function removeBlock(source: string, block: string) {
  const start = source.indexOf(begin);
  const finish = source.indexOf(end, start + begin.length);
  if (start < 0 || finish < 0) {
    return source;
  }
  const recorded = source.slice(start, finish + end.length);
  if (normalizeLineEndings(recorded) !== normalizeLineEndings(block.trim())) {
    throw new Error('the Multi block in your shell profile was edited; remove it by hand.');
  }
  const blockStart = start > 0 && source[start - 1] === '\n' ? start - 1 : start;
  const blockEnd =
    finish + end.length < source.length && source[finish + end.length] === '\n'
      ? finish + end.length + 1
      : finish + end.length;
  return `${source.slice(0, blockStart)}${source.slice(blockEnd)}`;
}

/** The files an earlier release copied beside its launch commands. */
const LEGACY_FILES = [
  'bootstrap.ts',
  'installation.ts',
  'plugins.ts',
  'process.ts',
  '../gateway/util/executable.ts',
  '../gateway/util/process-tree.ts',
  '../gateway/executable.ts',
  '../gateway/process-tree.ts',
];

/**
 * Remove an earlier release's launch command (`claude-multi`), its `multi` helper and its
 * PATH block: plain `claude` runs Multi now. True when something was removed.
 */
export function retireLauncher(directory = installationDirectory()): Promise<boolean> {
  return withInstallation(async (state) => {
    if (!state.legacy) {
      return { result: false };
    }
    const { legacy, ...rest } = state;
    const source = await optionalText(legacy.shellFile);
    if (source) {
      const stripped = removeBlock(source, legacy.block);
      if (stripped !== source) {
        await atomicWriteFile(legacy.shellFile, stripped, { platform: process.platform });
      }
    }
    for (const file of [...LEGACY_FILES, ...legacy.shims.map((shim) => path.join('bin', shim))]) {
      await rm(path.join(directory, file), { force: true });
    }
    for (const empty of [
      path.join(directory, 'bin'),
      path.join(directory, '..', 'gateway', 'util'),
      path.join(directory, '..', 'gateway'),
    ]) {
      await rmdir(empty).catch(() => undefined);
    }
    return { state: rest, result: true };
  }, directory);
}

/**
 * Remove the `multi-cli-antigravity` entry from agy's global hooks file. On Windows,
 * releases before agy's `~/.gemini` move wrote under `%LOCALAPPDATA%`, so that entry goes too.
 */
async function removeAntigravityHook(
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; homedir?: string } = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.homedir ?? os.homedir();
  const lib = platform === 'win32' ? path.win32 : path.posix;
  const roots = [lib.join(home, '.gemini')];
  if (platform === 'win32') {
    roots.push(
      lib.join(env.LOCALAPPDATA ?? env.APPDATA ?? lib.join(home, 'AppData', 'Local'), 'gemini'),
    );
  }
  let removed = false;
  for (const root of roots) {
    removed = (await removeHookEntry(lib.join(root, 'config', 'hooks.json'))) || removed;
  }
  return removed;
}

async function removeHookEntry(file: string): Promise<boolean> {
  let hooks: unknown;
  try {
    hooks = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
  if (
    !hooks ||
    typeof hooks !== 'object' ||
    Array.isArray(hooks) ||
    !('multi-cli-antigravity' in hooks)
  ) {
    return false;
  }
  const remaining = { ...hooks } as Record<string, unknown>;
  delete remaining['multi-cli-antigravity'];
  await atomicWriteFile(file, `${JSON.stringify(remaining, null, 2)}\n`, {
    mode: 0o600,
    platform: process.platform,
  });
  return true;
}

/**
 * Remove the tool relay (`claude_code`, pointing at this plugin's `claude-tools/relay.ts`)
 * from agy's global MCP servers; a server of that name that is not Multi's stays.
 */
async function removeAntigravityToolRelay(home = os.homedir()): Promise<boolean> {
  const file = path.join(home, '.gemini', 'config', 'mcp_config.json');
  let config: unknown;
  try {
    config = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
  const servers = isRecord(config) && isRecord(config.mcpServers) ? config.mcpServers : undefined;
  const relay = servers?.claude_code;
  if (
    !isRecord(config) ||
    !servers ||
    !isRecord(relay) ||
    !Array.isArray(relay.args) ||
    !relay.args.some((arg) => typeof arg === 'string' && /claude-tools[\\/]relay\.ts$/.test(arg))
  ) {
    return false;
  }
  const { claude_code: _relay, ...rest } = servers;
  await atomicWriteFile(file, `${JSON.stringify({ ...config, mcpServers: rest }, null, 2)}\n`, {
    mode: 0o600,
    platform: process.platform,
  });
  return true;
}

/**
 * Remove the agy agents Multi wrote to `~/.gemini/config/agents/`: Claude agent bodies
 * (`multi-<hash>`) and Claude Code's stand-in subagents (`claude-<type>`). Each says it is
 * managed by Multi; an agent of the same name that does not stays.
 */
async function removeAntigravityAgents(home = os.homedir()): Promise<void> {
  const directory = path.join(home, '.gemini', 'config', 'agents');
  const names = await readdir(directory).catch(() => [] as string[]);
  for (const name of names.filter((entry) => /^(?:multi|claude)-/.test(entry))) {
    const file = path.join(directory, name, 'agent.md');
    const content = await readFile(file, 'utf8').catch(() => '');
    if (content.includes('Managed by Multi; do not edit.')) {
      await rm(path.join(directory, name), { recursive: true, force: true });
    }
  }
}

/**
 * Take back everything Multi wrote outside the plugin: Claude's settings entries, the
 * certificate, Antigravity's hook, tool relay and agents, an earlier release's launch command, and the state.
 * Provider logins stay with their providers. Returns what could not be undone, one line each.
 */
export async function uninstall(directory = installationDirectory()): Promise<string[]> {
  const problems: string[] = [];
  const attempt = async (what: string, step: () => Promise<unknown>) => {
    try {
      await step();
    } catch (error) {
      problems.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  await attempt('launch command', () => retireLauncher(directory));
  const state = await readInstallation(directory);
  const changes = state.settings ?? { settingsFile: claudeSettingsFile() };
  await attempt(`Claude settings (${changes.settingsFile})`, () => restoreClaudeSettings(changes));
  await attempt('Antigravity hook', () => removeAntigravityHook());
  await attempt('Antigravity tool relay', () => removeAntigravityToolRelay());
  await attempt('Antigravity agents', () => removeAntigravityAgents());
  await rm(path.join(directory, 'front-door'), { recursive: true, force: true });
  await rm(path.join(directory, 'state.json'), { force: true });
  await rmdir(directory).catch(() => undefined);
  return problems;
}
