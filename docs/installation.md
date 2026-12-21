# Installing Multi

## Requirements

- Claude Code 2.1.287 or newer, where Claude Mods (the function hooks Multi runs on) are on
  by default.
- Node 24.12 or newer on `PATH`. Each gateway records the Node it ran on, so a Claude
  desktop app session whose `PATH` holds no Node still finds it once a terminal session has
  run.
- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` also blocks Multi's calls to its local gateway,
  so a session with it set runs as plain Claude and says so. Set `DISABLE_AUTOUPDATER`,
  `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `DISABLE_BUG_COMMAND` and
  `DISABLE_FEEDBACK_COMMAND` instead.
- A proxy (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`) and a caller-set `ANTHROPIC_BASE_URL` are
  honored for Claude's own traffic: the gateway forwards it through the proxy to that base URL.
- Remote Control works in a session signed in to claude.ai. There the gateway is Claude Code's
  local HTTPS proxy instead of its base URL, and Claude Code trusts a certificate Multi makes
  for this installation. Your own `HTTPS_PROXY`, `NO_PROXY` and `NODE_EXTRA_CA_CERTS` still
  apply, and the commands Claude runs see them unchanged. With an API key, another provider,
  your own `ANTHROPIC_BASE_URL`, or `MULTI_GATEWAY_TRANSPORT=base-url`, the gateway is the base
  URL and Claude Code turns Remote Control off.
- OpenAI: the official Codex CLI (`codex`) and a ChatGPT login.
- OpenCode Zen: a Zen API key in OpenCode's auth store or `OPENCODE_API_KEY`.
- Antigravity: the official `agy` CLI and its native login.
- Grok Build (formerly Cursor): the official `grok` CLI and its own login (`grok login`).

## Install

In Claude Code, add the marketplace and install the providers you want:

```text
/plugin marketplace add greenpolo/cc-multi-cli-plugin
/plugin install multi-openai@cc-multi-cli-plugin
/plugin install multi-zen@cc-multi-cli-plugin
/plugin install multi-antigravity@cc-multi-cli-plugin
/plugin install multi-grok@cc-multi-cli-plugin
/reload-plugins
```

Each provider pulls in `multi-core`. There is no launch command: when a session starts (or
`/reload-plugins` loads the plugin), Multi's mod starts that session's gateway and points
Claude at it. The gateway ends with the session. Every terminal session, Claude desktop
app session and background session starts its own.

`claude -p` and Agent SDK runs stay plain Claude, since scripts and tools run them far more
often than they use a worker; set `MULTI_SERVE=1` to serve one.

### What the first session writes

The first session writes two entries to Claude's user settings (`~/.claude/settings.json`,
or the one under `CLAUDE_CONFIG_DIR`), and `/multi-core:uninstall` restores both:

- `modelPicker`: the connected providers' `/model` rows. Each session refreshes them.
- `env.NODE_EXTRA_CA_CERTS`: your own extra certificates (if any) plus one Multi makes for
  this installation (valid 397 days, renewed in its last 30; its key stays in Multi's data
  directory, readable only by you). Claude reads this once, when a session starts, so the
  session that writes it runs through `ANTHROPIC_BASE_URL` with Remote Control off and a
  one-line notice; every later session keeps Remote Control. It is written only for a
  claude.ai login with no base URL or provider of your own.

Releases before 0.5 installed a `claude-multi` command, a `multi` helper and a marked PATH
block in your shell profile. The first session of this release removes them.

## Choose the models

`/multi-core:setup --models <selection>` chooses the external rows in `/model` and their
workers: `all` for the full connected catalog, `none`, comma-separated full IDs, or
`+<ids>` to add models to the saved selection. Claude's own models always stay listed. The
selection persists; `/reload-plugins` or a new session shows it. Setting `MULTI_MODELS` in
the environment overrides it for one session.

```text
/multi-core:setup --models multi/openai/gpt-6.3-astra,multi/zen/kimi-k3
```

By default the picker shows all six OpenAI models, five Zen models, the models
`agy` advertises, and three Grok Build rows. To add one model to that, run
`/multi-core:setup --models +multi/zen/glm-5.2`; `/multi-core:login --grok-models`
(or `--zen-models`, `--antigravity-models`) prints the IDs.

Any agent type, built-in or your own, runs on one of these models when the Agent tool's
`model` parameter names it, as a short id (`kimi-k3`) or the full `multi/zen/kimi-k3`
id; the provider that owns the model runs the worker. A model absent from the selection
is refused when a worker requests it; add it to `--models` and reload to make it
selectable.

## Connect accounts

| Provider | Command | Account or credential |
| --- | --- | --- |
| OpenAI | `/multi-core:login openai` | Codex's official ChatGPT login |
| OpenCode Zen | `opencode auth login` (choose OpenCode Zen) | A Zen API key in OpenCode's store, or `OPENCODE_API_KEY` |
| Antigravity | `agy`'s own sign-in | The official `agy` login |
| Grok Build | `grok login` | The official Grok Build (formerly Cursor) login |

Every login belongs to the provider; Multi reads it and finds `codex`, `agy` and `grok` on
your `PATH`. Run Antigravity's, Zen's and Grok's sign-in in your own terminal. A session
names each enabled provider that brought no models, and the command to fix it, when it
starts. `/multi-core:setup` (or `/multi-core:login` with no provider) checks every provider
the same way at any time, and says when Multi itself could not start. After signing in,
start a new session so the provider's models and workers are discovered.

A provider that fails to connect never stops the others: its rows are left out and the
session names the reason. If Multi itself cannot start, the session runs as plain Claude
and its status line says why until the session ends; `/model` rows a previous session
wrote then show "Not available".

## Update

Use Claude's normal marketplace and plugin update commands, then `/reload-plugins`, and
run `/multi-core:setup` to check that every provider is ready.

## Uninstall

Run `/multi-core:uninstall` before removing the plugins. It restores the `modelPicker`
and `env.NODE_EXTRA_CA_CERTS` entries in Claude's user settings, deletes Multi's
certificate and state, removes Antigravity's hook, and keeps provider logins. Then remove
the provider and core plugins through `/plugin` and start a new session.

## For agents

1. Check Node, Claude Code, the platform, and the requested providers.
2. Install the selected plugins at user scope through Claude's plugin manager, then
   `/reload-plugins`.
3. Run `/multi-core:setup` (its script, `plugins/multi-core/src/setup.ts`, with no
   arguments) and report its lines as they are. Do not report success while it names a
   step or says Multi could not start.
4. Hand browser sign-in to the human. Have the human enter Zen keys in a separate
   terminal. Never accept credentials in chat or an agent tool session. Run the check again.
5. Ask which external models to show in `/model` (curated defaults; full IDs are in the
   provider docs) and run `/multi-core:setup --models` if the human wants a change.
6. Ask the human to start a new session and check `/model`; that session also turns on
   Remote Control.

## Run from a checkout

```sh
npm install
claude --plugin-dir /path/to/checkout
```

`--plugin-dir` loads the checkout's `multi-core` plugin and its mod, which starts the
gateway. With no provider plugins installed, every provider whose login is present
connects except Antigravity, whose permission hook is global to the machine: set
`MULTI_ANTIGRAVITY=1` to include it, or `MULTI_ENABLED_PROVIDERS=openai,zen` to choose.
You can also install the plugins from the checkout with `/plugin marketplace add
/path/to/checkout` followed by the plugin installs above.
