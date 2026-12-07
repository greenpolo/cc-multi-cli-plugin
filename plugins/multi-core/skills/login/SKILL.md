---
name: login
description: Sign in to OpenAI (Codex) or Cursor for Multi, or list a provider's models.
disable-model-invocation: true
allowed-tools: Bash
---

The user's argument names the provider (`openai` or `cursor`), optionally followed by
its options. Ask if none was given. Run, with this plugin's root (Node 24.12 or newer):

```sh
node "${CLAUDE_PLUGIN_ROOT}/plugins/multi-core/src/account.ts" login <provider> [options]
```

On Windows PowerShell use `"$env:CLAUDE_PLUGIN_ROOT/plugins/multi-core/src/account.ts"`,
and in cmd `"%CLAUDE_PLUGIN_ROOT%\plugins\multi-core\src\account.ts"`.

- `openai`: runs the official Codex login (`--device-auth` for a device code), saving it
  where Multi can read it.
- `cursor`: runs the official Cursor SDK browser sign-in and prints its link.

The other providers use their own sign-in, which the user runs in their own terminal:
`grok login` for Grok, `agy`'s sign-in for Antigravity, and `opencode auth login`
(choose OpenCode Zen) or `OPENCODE_API_KEY` for Zen. Tell the user that command rather
than running it.

Never accept, request, read or print credentials in chat; logins stay with each
provider. Afterwards, tell the user to start a new session so the provider's models
appear.

The same script lists a provider's catalog: `account.ts --cursor-models`,
`--antigravity-models`, `--grok-models` or `--zen-models`.
