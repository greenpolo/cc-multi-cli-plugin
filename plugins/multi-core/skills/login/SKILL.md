---
name: login
description: Sign in to OpenAI (Codex) for Multi, or list a provider's models.
disable-model-invocation: true
allowed-tools: Bash
---

The user's argument names the provider (`openai`), optionally followed by its options. Run, with this plugin's root (Node 24.12 or newer):

```sh
node "${CLAUDE_PLUGIN_ROOT}/plugins/multi-core/src/account.ts" login <provider> [options]
```

On Windows PowerShell use `"$env:CLAUDE_PLUGIN_ROOT/plugins/multi-core/src/account.ts"`,
and in cmd `"%CLAUDE_PLUGIN_ROOT%\plugins\multi-core\src\account.ts"`.

- `openai`: runs the official Codex login (`--device-auth` for a device code), saving it
  where Multi can read it.

The other providers use their own sign-in, which the user runs in their own terminal:
`grok login` for Grok Build (formerly Cursor), `agy`'s sign-in for Antigravity, `opencode auth login`
(choose OpenCode Zen) or `OPENCODE_API_KEY` for Zen, and `NODEHELIX_API_KEY` for NodeHelix. Tell the user that command rather
than running it.

Never accept, request, read or print credentials in chat; logins stay with each
provider. Afterwards, tell the user to start a new session so the provider's models
appear.

The same script lists a provider's catalog: `account.ts --grok-models`,
`--antigravity-models`, `--zen-models`, or `--nodehelix-models`.
