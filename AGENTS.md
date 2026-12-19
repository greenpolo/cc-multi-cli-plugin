# Contributor guide

## Orientation

Read [ARCHITECTURE.md](ARCHITECTURE.md) and [README.md](README.md) first. Setup
and provider details live in [docs/installation.md](docs/installation.md),
[docs/openai.md](docs/openai.md),
[docs/zen.md](docs/zen.md), [docs/nodehelix.md](docs/nodehelix.md), [docs/antigravity.md](docs/antigravity.md), [docs/grok.md](docs/grok.md),
[docs/permissions.md](docs/permissions.md), and [docs/platform-support.md](docs/platform-support.md).
Claude Code function-hook UI and extensibility rules live in
[docs/claude-mods.md](docs/claude-mods.md).
`.agent/` is gitignored scratch space. It is never authoritative.

## Code map

| Path | Responsibility |
| --- | --- |
| `plugins/multi-<name>/provider.json` | A provider's manifest: name, label, kind (`direct` or `harness`), order, and usage text. Core reads these and names no provider. |
| `plugins/multi-<name>/src/adapter.ts` | A provider's adapter: sign-in, models, runtime, its own commands, and account verb, loaded by core through `gateway/providers/adapter.ts`. |
| `plugins/multi-core/src/kit/` | The only files provider folders import core through: `adapter.ts` (adapter contract, request types, permission readers; kept light for Antigravity's per-tool-call hook), `util.ts` (Node-only helpers), `direct.ts` (direct-provider translation), `harness.ts` (shared harness runtime). |
| `plugins/multi-core/src/serve.ts`, `launch/` | A session's gateway, which the mod starts at session start (`serve.ts`). `launch/` holds the gateway start (`gateway.ts`), the provider connection and provider commands (`providers.ts`), the `/model` picker (`picker.ts`), the worker model catalog (`workers.ts`), Claude's plugin inventory (`claude.ts`), the session environment (`environment.ts`), the handshake (`handshake.ts`), the transport choice and command environment script (`front-door.ts`), and the installed front-door certificate (`certificate.ts`). |
| `plugins/multi-core/src/gateway/server/` | Routes requests and manages sessions (`server.ts`, which alone finalises served replies and terminal events); request admission and identity (`request.ts`); replies and failures (`reply.ts`); Anthropic passthrough (`anthropic.ts`); the front door as Claude Code's HTTPS proxy, so Remote Control stays on (`front-door.ts`, `self-signed.ts`, with `launch/front-door.ts`); the provider door, the gateway as the HTTPS proxy of a CLI it starts (`provider-door.ts`); shared protocol types (`messages.ts`); the core verdict contract (`verdicts.ts`: Plan checks, no model calls), and a native run served step by step (`steps.ts`). |
| `plugins/multi-core/src/gateway/mod/` | Claude Mods control-plane routes (`routes.ts`, `bridge.ts`), the per-session mod key (`keys.ts`), native action display rows (`display-rows.ts`), receipts, and usage (`usage.ts`, `provider-usage.ts`). |
| `plugins/multi-core/src/gateway/providers/` | The provider table read from the manifests (`provider.ts`: `providerOf`); `nativeSpelling` (`spelling.ts`); the adapter contract and loader (`adapter.ts`); Claude Code's agent definitions and the models any of them can run on (`agent-definitions.ts`, `worker-catalog.ts`, `worker-models.ts`); one permission record per session (`mode-hook.ts`); and what a native run takes from Claude's settings (`harness-settings.ts`: `readHarnessSettings`, `mergePermissions`, `nativeMode`, `nativeRules`). |
| `plugins/multi-core/src/gateway/direct/` | The contract through which direct providers build their own requests (`request.ts`), Responses translation and SSE reader (`responses.ts`), conversation normalization, tool aliases, and token estimates. |
| `plugins/multi-core/src/gateway/harness/` | Shared by Antigravity and Grok: the harness contract (`native-harness.ts`), session store, exchange registry, response builder, completion, notices, hand-back, and failure classifier; and, for Antigravity and Grok, the CLI harness base (`cli.ts`), process runner (`process.ts`), and text prompt preparation. |
| `plugins/multi-core/src/gateway/claude-tools/` | Claude Code's subagent tools as a harness calls them for its CLI (`offer.ts`: `Agent`, `SendMessage`, `TaskStop`, and the agent types), and Claude Code's `<task-notification>` reader (`notices.ts`). |
| `plugins/multi-core/src/gateway/util/` | No Multi logic: executables and child processes, atomic writes, the state lock, bounded maps, outbound fetch, `settleOrAbort`, and the `isRecord` guard. |
| `plugins/multi-core/hooks/` | Claude Mods function hooks; `gateway.ts` is the single gateway client, state lives in `$.state`, timing in `$.clock`. `provider.ts` is the hooks' own provider table, checked against the manifests by `npm run check:providers`. `serve.ts` reads the handshake of the gateway the mod starts for each session. |
| `plugins/multi-core/src/account.ts`, `setup.ts`, `uninstall.ts`, `install/` | The `/multi-core:login`, `setup` and `uninstall` scripts, and what Multi keeps outside the plugin (`installation.ts`: state, Claude settings entries, the old launcher's removal). |
| `plugins/multi-openai/src/` | Codex authentication, models, request construction (`gateway-request.ts`), and instructions. |
| `plugins/multi-zen/src/` | Zen API-key authentication, catalogs, request construction (`gateway-request.ts`), and translations. |
| `plugins/multi-nodehelix/src/` | NodeHelix API-key authentication, catalog, request construction (`gateway-request.ts`), and Anthropic Messages translation. |
| `plugins/multi-antigravity/src/` | `agy` CLI harness, models, hooks, requests, permissions, and the Claude stand-in subagents (`stand-ins.ts`). |
| `plugins/multi-grok/src/` | Grok Build (formerly Cursor) harness: one `grok agent stdio` per conversation over ACP (`acp.ts`), grok's home folder of Multi's own (`home.ts`), Claude subagents through grok's own hooks (`subagents.ts`, `grok-hook.ts`), models, requests, permissions, and quota. |
| `test/live/` | The tests: opt-in checks against real CLIs and provider services. There are no offline tests. |
| `scripts/` | Development utilities: banner generation, release versioning (`versioning.ts`), the release CLIs, and the provider-table check. |
| `.github/workflows/ci.yml` | Runs `npm run check` on Node 24 across Linux, macOS, and Windows. |
| `.github/workflows/release.yml` | Tags `v<version>` and publishes its GitHub release when a new version reaches `main`. |
| `package.json`, `biome.json`, `knip.json` | Scripts, lint rules, and entry/project analysis. |

Keep everything about one provider in its folder: core imports no provider code and
names no provider, so adding or removing a provider touches its folder and the hooks'
table in `plugins/multi-core/hooks/provider.ts`. Keep shared protocol
types and cross-provider helpers in `plugins/multi-core/src/gateway/`. A provider
imports core only through `plugins/multi-core/src/kit/`; add an export there when a
provider needs one. Inside core, prefer direct module imports. Platform-dependent code
accepts an explicit `platform` option so every branch is unit-testable on Linux.

## Current execution contracts

These describe the implemented provider boundaries to preserve during ordinary
changes. Provider limitations are not permanent bans on requested new features;
changes to those boundaries need corresponding implementation and verification.

- Claude's permission mode controls every provider at prompt boundaries.
- Each provider owns its login, execution state, and credentials.
- Never refuse a native run over its permission mode or a Claude setting the harness
  cannot enforce: Plan runs as the CLI's own Plan (it need not be strictly
  read-only; a plan agent may write plan or research files), any other mode runs as
  Bypass, and what was skipped is named in a one-line notice.
- Fail explicitly on unknown models or ambiguous ownership.
- Multi adds no model calls of its own: no reviewer, guardian or classifier on top of a provider. Claude's mode and rules decide; plan mode refuses direct-model actions.
- A native run opens with a notice only where it differs from Claude (Plan limits, a mode
  or rule it cannot carry); a run that behaves as Claude would says nothing.
- Never replay external tool events as executable Claude tools. The only tool uses a
  native run adds are its harness's calls to Claude Code tools that carry out one of the
  CLI's own (`claude-tools/`: `Agent`, `SendMessage`, `TaskStop` for its subagent tools,
  `AskUserQuestion` for its question box, `ScheduleWakeup` and `CronCreate` for its timers),
  each only where Claude Code offers it: Claude Code runs them and the answer returns to the
  harness. A CLI's own subagent tools stay its own; Claude Code's agents reach it as its own
  subagent types (Antigravity's stand-ins,
  Grok's `claude-<type>` agents).
- Native state is never rewound, and uncertain actions are never rerun blindly.
- A native CLI keeps its own MCP servers, subagents and tools; none is hard-blocked. Outside Plan they follow Claude's deny rules and explicit tool lists. Claude's plugins are never copied into a CLI.
- New bridges isolate session, worker, provider, and workspace state.
- Do not use Fast models in development or live tests.
- Keep paid probes bounded and reuse existing usage records when possible.

## Claude Code extensibility requirement

Use Claude Mods function hooks for Claude Code harness UI or extensibility changes,
as explicitly requested by the maintainer. Read [docs/claude-mods.md](docs/claude-mods.md)
before changing that surface. Reuse the authenticated `/multi/mod/*` control plane
when gateway data or actions are needed; local rendering changes need no new route.

## Verification

Run `npm run check`. It checks the generated banner, version consistency, the hooks'
provider table, Biome lint, Knip, and strict type checking. Use Node 24.12 or newer and
avoid `DEP0190` warnings.

There are no offline tests. A test earns its place by telling us something about a real
CLI or provider service, so the tests are the live checks below, run on a machine where
the provider is signed in. For Claude Mods hook or surface changes, also run
`npm run typecheck:mod`: it type-checks the hooks against `.claude-plugin/types/`
(Claude Code writes them when it loads the plugin; they are gitignored).

| Command | Check | Login needed |
| --- | --- | --- |
| `npm run test:live:compaction` | Claude/OpenAI compaction and resume | Claude and Codex login |
| `npm run test:live:zen` | Zen tools, cache, and resume | Zen API key |
| `npm run test:live:openai-instructions` | Requested planning/delegation and Plan restrictions (three-request budget) | Codex login |
| `npm run test:live:auto-mode` | Native Auto mode | Provider login under test |
| `npm run test:live:permissions` | Native permissions | Claude and provider login |
| `npm run test:live:antigravity` | Antigravity CLI harness | `agy` login |
| `npm run test:live:antigravity-agent` | A custom agent's body replaces agy's system prompt | `agy` login |
| `npm run test:live:antigravity-stream` | One agy kept open per conversation: per-turn rules without a restart, `/compact` mid-conversation, a stopped turn, and resume in a new agy | `agy` login |
| `npm run test:live:antigravity-plan` | Plan through agy's `/plan` delivered as Claude's `ExitPlanMode`, the approved build, and Claude's `/compact` running agy's `/compact` | `agy` login |
| `npm run test:live:antigravity-translations` | agy's question box and timer carried out by Claude Code's AskUserQuestion and ScheduleWakeup, `/btw` answered outside the conversation, and a Claude skill read from its file | `agy` login |
| `npm run test:live:streaming` | An Antigravity run reaches Claude Code step by step as it happens (`--worker`: a worker's last message reaches its parent) | `agy` login (`--worker`: also Claude) |
| `npm run test:live:claude-tools` | The streaming check plus a Gemini main agent starting, messaging and killing Claude subagents with agy's own subagent tools (`--subagent`, `--subagent-steer`, `--subagent-kill`; add `-- --long` for a subagent that runs past agy's 10-minute limit on a silent model call) | `agy` and Claude login |
| `npm run test:live:antigravity-queue` | agy alone: whether a line written to a running stream-json agy reaches that turn, with and without `queuedMessages: send-immediately` (on 1.5.23 it waits for the turn to end) | `agy` login |
| `npm run test:live:side-requests` | Claude Code's next-prompt suggestion on an Antigravity model gets an empty answer without reaching agy, and the next turn sees no history change | `agy` login |
| `npm run test:live:steering` | A Claude main agent redirects a background Antigravity worker mid-run with SendMessage | `agy` and Claude login |
| `npm run test:live:grok` | Grok Build over ACP: a native write, replay, a follow-up in the same grok, a shell command Claude's rules refuse, shell commands seeing the real home, Esc, and resume in a new grok | Grok Build login |
| `npm run test:live:grok-plan` | Grok Build's Plan through Claude's `ExitPlanMode` (no file written, no plan left in `~/.cursor/plans`), the approved build, a typed `/compact` running grok's own `/compact`, and a custom agent body as grok's system prompt | Grok Build login |
| `npm run test:live:grok-subagents` | A Grok main agent's own `spawn_subagent` of `claude-Explore` starts Claude Code's Agent with grok's prompt and grok reports the agent's answer (the test answers for Claude Code); a turn without Claude Code's Agent starts nothing | Grok Build login |
| `npm run test:live:session` | A plain `claude` session served by the mod: an OpenAI worker, the front door (Remote Control path) once a session installed its certificate, a Bash command without the gateway's variables, and the gateway ending with the session | Claude and Codex login |
| `npm run test:live:desktop` | The same in a desktop app session (the app's bundled Claude Code and environment) | Claude and Codex login |
| `npm run test:live:install` | Plugin installation, a session gateway's first run (handshake, `/model` rows, certificate, old launcher removed) and uninstall | None |

The definition of done is passing relevant checks, no `DEP0190` warnings, and an
updated `CHANGELOG.md` for user-facing changes.

### Releasing

`package.json` owns the version. Release on a branch with
`npm run release -- <version> --summary "<one line>"`: it refuses a version that
is not semver or not greater than the current one, sets every manifest version,
`package-lock.json`, the `~<version>` multi-core pins and the Codex client version,
and renames `## Unreleased` to `## <version> — <date>`. The summary becomes the line
under that heading; omit `--summary` if `## Unreleased` already opens with a
one-line paragraph. No empty `## Unreleased` is left, matching earlier releases; the
next user-facing change adds it back above the newest release. Never edit versions
by hand: `npm run check:versions` (part of `npm run check`) fails when any field,
pin, or the CHANGELOG section disagrees with `package.json`.

Merging to `main` runs `.github/workflows/release.yml`. If tag `v<version>` does
not exist, it creates the tag and a GitHub release titled `v<version> — <summary>`,
with the rest of that CHANGELOG section as notes. A run whose tag exists does
nothing, so rerun it from the Actions tab (`workflow_dispatch`) after a failure.

## Code style

Biome requires braces, one variable declaration per statement, no nested ternaries,
no parameter reassignment, no explicit `any`, no non-null assertions, and cognitive
complexity of 15 or less. Do not disable rules, add blanket suppressions, or raise
limits. Explain any narrow suppression beside the constrained code. Use clear
state ownership and keep protocol constraints explicit.
