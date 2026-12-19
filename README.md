![multi-cli — plugin for claude code](docs/assets/banner.svg)

# cc-multi-cli-plugin

**One Claude Code session. Your models. Their native tools.**

[![CI](https://github.com/greenpolo/cc-multi-cli-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/greenpolo/cc-multi-cli-plugin/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/greenpolo/cc-multi-cli-plugin?include_prereleases&sort=semver&label=release)](https://github.com/greenpolo/cc-multi-cli-plugin/releases)
[![Built for Claude Code](https://img.shields.io/badge/built_for-Claude_Code-d97757)](https://docs.anthropic.com/en/docs/claude-code)
[![Node 24.12+](https://img.shields.io/badge/Node-%E2%89%A524.12-555)](#install)
[![Linux · macOS · Windows](https://img.shields.io/badge/platforms-Linux_%C2%B7_macOS_%C2%B7_Windows-555)](docs/platform-support.md)
[![Stars](https://img.shields.io/github/stars/greenpolo/cc-multi-cli-plugin?style=social)](https://github.com/greenpolo/cc-multi-cli-plugin/stargazers)

Multi brings external models and coding harnesses into one Claude Code session through the `/model` picker and provider workers started from the Agent tool, with each provider's own login and permissions. Providers are OpenAI (ChatGPT via Codex login), OpenCode Zen (API key), NodeHelix (API key), Antigravity (official CLI), and Grok Build (official CLI; formerly Cursor).

[Quick start](#install) · [Providers](#providers) · [Documentation](#documentation) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

![Illustration of Fable 5.2 coordinating GPT-6.2 Sol, Grok 4.7, and Gemini 4 Neon workers](docs/assets/multi-provider-workers.svg)

*Illustration of the multi-provider workflow, redrawn from a live terminal capture; not a recording of a mixed-provider run. [Asset provenance](docs/assets/README.md#multi-provider-worker-showcase).*

## Why Multi?

- **Choose your model in place.** Switch through `/model` and select supported reasoning effort with `/effort`.
- **Delegate to provider workers.** Any agent type, Claude's built-ins or your own, runs on a provider model the Agent tool names (`model: "gemini-4-neon"`), keeping its own instructions and tools; native actions appear as tool rows under the harness's own tool names.
- **Keep native execution.** OpenAI, Zen, and NodeHelix use Claude Code's tools; Antigravity and Grok Build run their own CLI tools.
- **Claude Code features keep working.** With Gemini or Grok as the main agent, plans land in Claude's own plan menu, `/compact` compacts the CLI's context too, and the CLI can start Claude subagents.
- **Carry your session forward.** Resume saved sessions, and keep Remote Control when signed in to claude.ai.
- **Just Claude Code.** Install the plugins and run `claude` as usual, in the terminal or the Claude desktop app's Code tab.
- **Stay in control.** Claude's permission mode and explicit tool restrictions govern provider dispatch.

## Install

In Claude Code, add the marketplace and install the providers you want:

```text
/plugin marketplace add greenpolo/cc-multi-cli-plugin
/plugin install multi-openai@cc-multi-cli-plugin
/plugin install multi-zen@cc-multi-cli-plugin
/plugin install multi-nodehelix@cc-multi-cli-plugin
/plugin install multi-antigravity@cc-multi-cli-plugin
/plugin install multi-grok@cc-multi-cli-plugin
/reload-plugins
```

Install any subset; each provider pulls in the shared `multi-core` plugin. Multi starts in
that same session: there is no separate command or setup step. Sign in to the providers you
installed with `/multi-core:login <provider>`:

### Providers

| Plugin | Sign in | What it gives you |
| --- | --- | --- |
| `multi-openai` | `/multi-core:login openai` | [ChatGPT models through Codex](docs/openai.md) |
| `multi-zen` | `opencode auth login` (OpenCode Zen) or `OPENCODE_API_KEY` | [OpenCode Zen models with an API key](docs/zen.md) |
| `multi-antigravity` | `agy`'s own sign-in | [Antigravity models and workers through `agy`](docs/antigravity.md) |
| `multi-grok` | `grok login` | [Grok Build (formerly Cursor) models and workers through `grok`](docs/grok.md) |
| `multi-nodehelix` | `NODEHELIX_API_KEY` | [NodeHelix direct API models with an API key](docs/nodehelix.md) |

Remote Control stays on when you are signed in to claude.ai. Claude reads the certificate
that allows it only when a session starts, so the first session after installing runs
without Remote Control and says so; every later session has it. Trim the `/model` rows with
`/multi-core:setup --models <ids>`. Before removing the plugins, run `/multi-core:uninstall`.
Details: [installation](docs/installation.md).

<details>
<summary>Installing with a coding agent</summary>

Paste this into any coding agent:

> Install cc-multi-cli-plugin by following https://github.com/greenpolo/cc-multi-cli-plugin/blob/main/docs/installation.md#for-agents. Ask which providers I want and which models to show in `/model` (curated provider defaults). Hand browser logins and API-key entry to me, and never ask for credentials in chat.

</details>

## Use

Run `claude`. `/model` lists the external models next to Claude's; `/effort` sets effort where the model supports it. Any agent type runs on a provider model when the Agent tool's `model` parameter names one, as a subagent with live progress, elapsed time and cancellation. Claude's permission mode governs every provider; see [permissions](docs/permissions.md). `claude --resume <session-id>` resumes a saved session.

Type `/quota` to see the quota of the provider model you are using (agy's own
`/quota`, for an Antigravity model). Set `MULTI_RECEIPTS_FILE` before
starting Claude to append JSONL receipts. See [usage and receipts](docs/usage.md).

## Documentation

- [Installation](docs/installation.md), [usage and receipts](docs/usage.md), [permissions](docs/permissions.md)
- Providers: [OpenAI](docs/openai.md) · [OpenCode Zen](docs/zen.md) · [NodeHelix](docs/nodehelix.md) · [Antigravity](docs/antigravity.md) · [Grok](docs/grok.md)
- [Platform support](docs/platform-support.md) (Linux, macOS, Windows; WSL uses the Linux paths)
- Contributors: [architecture](ARCHITECTURE.md), [Claude Mods reference](docs/claude-mods.md)

<details>
<summary>Where do tools run?</summary>

OpenAI, Zen, and NodeHelix use Claude Code's tool execution loop. Antigravity and Grok Build use their real CLIs. Native harness actions are displayed in the session and are never replayed as executable Claude tool calls. See [architecture](ARCHITECTURE.md) and [permissions](docs/permissions.md) for the boundaries.

</details>

## Contributing

Bug reports, provider improvements, and documentation fixes are welcome. Read the
[contributing guide](CONTRIBUTING.md) for local setup and checks, or open a
[bug report](https://github.com/greenpolo/cc-multi-cli-plugin/issues/new?template=bug_report.yml) or
[feature request](https://github.com/greenpolo/cc-multi-cli-plugin/issues/new?template=feature_request.yml).

CI runs `npm run check` on Linux, macOS, and Windows.

## License

Apache 2.0. See [NOTICE](NOTICE) for upstream credits.
