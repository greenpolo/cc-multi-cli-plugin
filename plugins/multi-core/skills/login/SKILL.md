---
name: login
description: Sign in to a Multi provider (OpenAI, Antigravity, Grok Build, Zen), or see which are signed in.
disable-model-invocation: true
allowed-tools: Bash
---

The user's argument names the provider (`openai`, `antigravity`, `grok` or `zen`),
optionally followed by its options. Paths below use this plugin's root (Node 24.12 or
newer); on Windows PowerShell write `$env:CLAUDE_PLUGIN_ROOT`, and in cmd
`%CLAUDE_PLUGIN_ROOT%` with backslashes.

With no argument, run the check and show its lines, then ask which provider to sign in to:

```sh
node "${CLAUDE_PLUGIN_ROOT}/plugins/multi-core/src/setup.ts"
```

- `openai`: run the official Codex login (`--device-auth` for a device code), saving it
  where Multi can read it:

  ```sh
  node "${CLAUDE_PLUGIN_ROOT}/plugins/multi-core/src/account.ts" login openai [--device-auth]
  ```

- `antigravity`, `grok`, `zen`: these sign in with their own tool, in the user's own
  terminal, which you do not run for them. Tell the user the step:
  Antigravity: install `agy`, run it and sign in with Google.
  Grok Build: install Grok Build, then run `grok login`.
  Zen: run `opencode auth login` and choose OpenCode Zen, or set `OPENCODE_API_KEY`.
  Each needs its Multi plugin too (`/plugin install multi-<name>@cc-multi-cli-plugin`).

Never accept, request, read or print credentials in chat; logins stay with each
provider. Afterwards, run the check above to confirm the provider is ready, then tell
the user to start a new session so its models appear in `/model`.

The same script lists a provider's catalog: `account.ts --grok-models`,
`--antigravity-models` or `--zen-models`.
