---
name: setup
description: Choose which external models Multi lists in /model.
disable-model-invocation: true
allowed-tools: Bash
---

Multi needs no setup to run: each Claude Code session starts its gateway when the
plugin is enabled. This skill only changes which external models `/model` lists.
Use the user's arguments, if any, as the `--models` value; otherwise ask which they
want:

- `all`: the full connected catalog.
- `none`: no external rows; Claude's own models always stay listed.
- `<id,id,...>`: only these full IDs, such as `multi/openai/gpt-6.2-astra` (see the
  provider docs).
- `+<id,id,...>`: the curated defaults plus these.

Run it with this plugin's root (requires Node 24.12 or newer):

```sh
node "${CLAUDE_PLUGIN_ROOT}/plugins/multi-core/src/setup.ts" --models <value>
```

On Windows PowerShell use `"$env:CLAUDE_PLUGIN_ROOT/plugins/multi-core/src/setup.ts"`,
and in cmd `"%CLAUDE_PLUGIN_ROOT%\plugins\multi-core\src\setup.ts"`.

Report the line it prints, or its failure without claiming completion. The new
selection shows after `/reload-plugins` or in a new session.
