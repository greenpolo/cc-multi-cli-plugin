---
name: setup
description: Check that Multi works, see which providers are ready and what each still needs, or choose which external models /model lists.
disable-model-invocation: true
allowed-tools: Bash
---

Multi starts by itself with every Claude Code session. This command checks it and,
if asked, chooses which external models `/model` lists.

Run it with this plugin's root (requires Node 24.12 or newer on PATH):

```sh
node "${CLAUDE_PLUGIN_ROOT}/plugins/multi-core/src/setup.ts"
```

On Windows PowerShell use `"$env:CLAUDE_PLUGIN_ROOT/plugins/multi-core/src/setup.ts"`,
and in cmd `"%CLAUDE_PLUGIN_ROOT%\plugins\multi-core\src\setup.ts"`.

With no arguments it connects every provider as a session start does, in this folder,
and prints one line per provider: ready with its model count, plugin not installed, or
the next step (sign in, or install its CLI) and the reason. "Multi could not start"
means no session's gateway starts until that is fixed. Show the lines as they are and
do not claim more: only a new session proves Multi runs. If `node` is missing or older
than 24.12, say that this is why Multi is off.

A provider that signs in with its own tool needs the user to run that tool themselves,
in their own terminal (`agy` for Antigravity, `grok login` for Grok Build,
`opencode auth login` for Zen). OpenAI signs in with `/multi-core:login openai`.

Only when the user's arguments name models, or the user asks to change them, add
`--models <value>`:

- `all`: the full connected catalog.
- `none`: no external rows; Claude's own models always stay listed.
- `<id,id,...>`: only these full IDs, such as `multi/openai/gpt-6.3-astra` (see the
  provider docs).
- `+<id,id,...>`: the curated defaults plus these.

The new selection shows after `/reload-plugins` or in a new session.
