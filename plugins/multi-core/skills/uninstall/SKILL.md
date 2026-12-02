---
name: uninstall
description: Remove what Multi wrote outside its plugins, before uninstalling them.
disable-model-invocation: true
allowed-tools: Bash
---

Run, with this plugin's root:

```sh
node "${CLAUDE_PLUGIN_ROOT}/plugins/multi-core/src/uninstall.ts"
```

On Windows PowerShell use `"$env:CLAUDE_PLUGIN_ROOT/plugins/multi-core/src/uninstall.ts"`,
and in cmd `"%CLAUDE_PLUGIN_ROOT%\plugins\multi-core\src\uninstall.ts"`.

It restores Claude's user settings (the `env.NODE_EXTRA_CA_CERTS` entry and the
`multi/` rows of `modelPicker`), deletes Multi's certificate and state under
`~/.local/share/multi-cli`, removes Antigravity's `multi-cli-antigravity` hook, and
removes a `claude-multi` command an earlier release installed. Report each "Not
undone" line it prints. Provider logins stay with their providers.

Then tell the user to remove the Multi plugins with `/plugin` and start a new
session: this session keeps using Multi's gateway until it ends.
