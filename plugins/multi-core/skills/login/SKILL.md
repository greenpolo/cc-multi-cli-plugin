---
name: login
description: Sign in to a Multi provider (openai, cursor, antigravity, grok, zen).
disable-model-invocation: true
allowed-tools: Bash
---

The user's argument names the provider (`openai`, `cursor`, `antigravity`, `grok` or
`zen`), optionally followed by that provider's options. Ask if none was given. The
command is, with this plugin's root (Node 24.12 or newer):

```sh
node "${CLAUDE_PLUGIN_ROOT}/plugins/multi-core/src/account.ts" login <provider> [options]
```

On Windows PowerShell use `"$env:CLAUDE_PLUGIN_ROOT/plugins/multi-core/src/account.ts"`,
and in cmd `"%CLAUDE_PLUGIN_ROOT%\plugins\multi-core\src\account.ts"`.

- `openai`: runs the official Codex login (`--device-auth` for a device code).
- `cursor`: runs the official Cursor SDK browser sign-in and prints its link.
- `antigravity`: complete the official `agy` login first; this installs Multi's
  scoped permission hook.
- `grok` and `zen` need the user's own terminal: Grok Build owns its sign-in, and
  Zen asks for an API key with hidden entry (`--replace` saves a new one). Give the
  user the exact command above, with the plugin root filled in, to run there.

Run the others yourself. Never accept, request, read or print credentials in chat;
logins stay with each provider. Afterwards, tell the user to run `/reload-plugins`
or start a new session so the provider's models appear.

The same script lists a provider's catalog: `account.ts --cursor-models`,
`--antigravity-models`, `--grok-models` or `--zen-models`.
