/** Real plugin-manager smoke in a temporary home. Downloads npm packages, no inference. */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isolatedEnvironment } from './environment.ts';

const execute = promisify(execFile);

const repository = fileURLToPath(new URL('../../', import.meta.url));
const directory = await mkdtemp(path.join(os.tmpdir(), 'multi-installed-'));
const source = path.join(directory, 'marketplace');
const home = path.join(directory, 'home');
console.log(`Installation artifacts: ${directory}`);
await mkdir(source);
await mkdir(home);
for (const entry of [
  '.claude-plugin',
  'plugins',
  'package.json',
  'package-lock.json',
  'LICENSE',
  'NOTICE',
]) {
  await cp(path.join(repository, entry), path.join(source, entry), { recursive: true });
}
const platform = process.platform;
const profile = path.join(home, '.bashrc');
const env = isolatedEnvironment({
  HOME: home,
  CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
  ...(platform === 'win32'
    ? {
        // npm, cmd.exe and the plugin manager need the Windows system variables;
        // without TEMP, APPDATA and PATHEXT the dependency install fails quietly.
        PSModulePath: process.env.PSModulePath ?? path.join(home, 'PowerShell', 'Modules'),
        ComSpec: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe',
        USERPROFILE: home,
      }
    : {}),
  npm_config_omit: 'dev',
});
async function native(args: string[]) {
  return execute('claude', args, {
    cwd: directory,
    env,
    timeout: 120000,
    maxBuffer: 4 * 1024 * 1024,
  });
}
await native(['plugin', 'marketplace', 'add', source]);
const installation = await native([
  'plugin',
  'install',
  'multi-zen@cc-multi-cli-plugin',
  '--scope',
  'user',
]);
console.log(installation.stdout.trim());
const listing = await native(['plugin', 'list', '--json']);
await writeFile(path.join(directory, 'installed.json'), listing.stdout);
const plugins: { id: string; enabled: boolean; installPath: string }[] = JSON.parse(listing.stdout);
const core = plugins.find((plugin) => plugin.id === 'multi-core@cc-multi-cli-plugin');
assert(core?.enabled, 'Provider installation must install and enable core');
const coreSource = path.join(core.installPath, 'plugins/multi-core/src');
await rename(source, `${source}-removed`);
const catalog = await execute(
  process.execPath,
  [path.join(coreSource, 'account.ts'), '--zen-models'],
  {
    cwd: directory,
    env,
    timeout: 30000,
  },
);
assert(JSON.parse(catalog.stdout).some((model: { id: string }) => model.id === 'kimi-k3'));
await rename(`${source}-removed`, source);

// An earlier release's launch command: the first session removes it.
const data = path.join(home, '.local', 'share', 'multi-cli');
const block = '\n# >>> multi-cli >>>\nexport PATH=/nowhere:"$PATH"\n# <<< multi-cli <<<\n';
await mkdir(path.join(data, 'bin'), { recursive: true });
await writeFile(profile, `# mine\n${block}`);
await writeFile(path.join(data, 'bin', 'claude-multi'), '#!/bin/sh\n');
await writeFile(
  path.join(data, 'state.json'),
  JSON.stringify({
    claude: '/usr/bin/claude',
    node: process.execPath,
    shellFile: profile,
    block,
    shims: ['claude-multi'],
  }),
);

// The session's gateway, as the mod starts it: the real cached serve.ts, read for its handshake.
const gateway = spawn(process.execPath, [path.join(coreSource, 'serve.ts')], {
  cwd: directory,
  env: { ...env, OPENCODE_API_KEY: 'fixture-key' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let errors = '';
gateway.stderr.on('data', (chunk) => {
  errors += chunk;
});
const line = await new Promise<string>((resolve, reject) => {
  let text = '';
  gateway.stdout.on('data', (chunk) => {
    text += chunk;
    if (text.includes('\n')) {
      resolve(text.slice(0, text.indexOf('\n')));
    }
  });
  gateway.once('exit', () => reject(new Error(`serve.ts ended: ${errors}`)));
  setTimeout(() => reject(new Error(`no handshake: ${errors}`)), 60000);
});
gateway.kill();
const handshake = JSON.parse(line) as { env: Record<string, string>; notice?: string };
assert.match(handshake.env.MULTI_MOD_GATEWAY_URL ?? '', /^http:\/\/127\.0\.0\.1:\d+$/);
assert.ok(handshake.env.CLAUDE_ENV_FILE, 'no command environment script');
assert.match(handshake.notice ?? '', /Remote Control works from your next session/);
const claudeSettings = path.join(home, '.claude', 'settings.json');
const trustFile = path.join(data, 'front-door', 'trust.pem');
const installedSettings = JSON.parse(await readFile(claudeSettings, 'utf8'));
assert.equal(installedSettings.env?.NODE_EXTRA_CA_CERTS, trustFile);
assert.match(await readFile(trustFile, 'utf8'), /BEGIN CERTIFICATE/);
const rows: string[] = installedSettings.modelPicker.options.map(
  (option: { model: string }) => option.model,
);
assert(rows.length > 0 && rows.every((model) => model.startsWith('multi/zen/')));
assert.equal(await readFile(profile, 'utf8'), '# mine\n');
await assert.rejects(access(path.join(data, 'bin', 'claude-multi')));

await execute(process.execPath, [path.join(coreSource, 'uninstall.ts')], {
  env,
  cwd: directory,
});
const restoredSettings = JSON.parse(await readFile(claudeSettings, 'utf8'));
assert.equal(restoredSettings.env?.NODE_EXTRA_CA_CERTS, undefined);
assert.equal(restoredSettings.modelPicker, undefined);
await assert.rejects(access(trustFile));
console.log(
  'PASS: core dependency, isolated cache, provider enablement, gateway handshake, /model rows, certificate, old launcher removed, uninstall restored settings. No inference requests.',
);
