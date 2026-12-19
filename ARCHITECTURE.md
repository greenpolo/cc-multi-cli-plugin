# Architecture

See [AGENTS.md](AGENTS.md) for contributor rules and [README.md](README.md) for
usage. Provider setup and limits are documented in [docs/installation.md](docs/installation.md),
[docs/openai.md](docs/openai.md),
[docs/zen.md](docs/zen.md), [docs/nodehelix.md](docs/nodehelix.md), [docs/antigravity.md](docs/antigravity.md), [docs/grok.md](docs/grok.md),
[docs/permissions.md](docs/permissions.md), and [docs/platform-support.md](docs/platform-support.md).

## Overview

The plugin puts external models and coding harnesses inside one Claude Code
session. Each session's gateway lists provider models in `/model`; agent types stay Claude
Code's own, and any of them runs on a provider model the Agent call names. The Node gateway routes requests, preserves Claude passthrough,
and coordinates sessions.
Claude Mods provide the in-engine control plane for model rows, worker rows,
permission state, progress, and compaction. The hooks (`plugins/multi-core/hooks/`)
reach the gateway through one client (`hooks/gateway.ts`) and keep state in
`$.state` so it survives a hot reload. The gateway mints a per-session mod key
(`mod/keys.ts`) on the mod's first request and, once the mod echoes it, refuses
`/multi/mod/*` requests carrying only the environment token, so a shell command
cannot loosen a session's permissions. Session state is dropped on `session.end`,
not when a client detaches. [The local Mods reference](docs/claude-mods.md)
is required reading for changes to Claude Code UI or extensibility. Provider adapters own their model
catalogs, authentication, and execution boundaries.

Each provider is one folder, `plugins/multi-<name>/`. Its `provider.json` manifest
states its name, label, kind (`direct`: Claude Code runs the tools; `harness`: the
provider's CLI does), display order, and usage text. Its
`src/adapter.ts` default-exports the adapter core loads: sign-in and model discovery
for a session, the harness or request builder that runs it, its own commands (such as
`--grok-models`), and its sign-in. Core reads the manifests (`gateway/providers/provider.ts`), loads the adapters
(`gateway/providers/adapter.ts`), and imports no provider code. The hooks run inside
Claude Code and cannot read those files, so they keep one small table
(`hooks/provider.ts`) that `npm run check:providers` compares with the manifests.

Providers import core only through four entry files in `src/kit/`: `adapter.ts` (the
adapter contract, Claude's request shapes and the permission readers; kept light because
Antigravity's permission hook loads it on every tool call), `util.ts` (Node-only helpers),
`direct.ts` (request translation for direct providers) and `harness.ts` (the shared
harness runtime). Core can move its own files without touching a provider folder.
Inside core, `src/gateway/` groups its files by job:

| Folder | Holds |
| --- | --- |
| `server/` | The HTTP server, request admission, replies, Anthropic passthrough, the front door, the shared message types and verdicts. |
| `mod/` | The Claude Mods control plane: routes, the per-session mod key, display rows, receipts and usage. |
| `providers/` | Provider manifests and adapters, agent definitions and the worker model catalog, and the permission record and settings readers. |
| `direct/` | Translation for providers whose models Claude Code drives (Responses, conversation, tools, token estimates). |
| `harness/` | The shared runtime of the CLI harnesses: session store, exchanges, process runner, progress, responses, notices. |
| `claude-tools/` | The Claude Code tools a harness calls for its CLI (Agent, SendMessage, TaskStop, AskUserQuestion, ScheduleWakeup, CronCreate), and the `<task-notification>` reader. |
| `util/` | Helpers with no Multi logic in them. |

```text
Claude Code session (/model, workers, prompts)
                  |
        Claude Mods control plane
                  |
             Node gateway
        /          |           \
   OpenAI       Zen       Antigravity / Grok Build
 direct API   direct API      real CLI
 Claude loop  Claude loop  provider loop
```

## Session start

There is no launcher: every Claude Code session starts its own gateway. At
`session.start` (which a `/reload-plugins` that loads the plugin also fires), the mod
(`hooks/register.ts`, `hooks/serve.ts`) starts `src/serve.ts` with `$.process.spawn` in
the session's folder, waits on `$.clock` (8 s) for its one-line handshake
(`launch/handshake.ts`: the variables to set, whether the front door is in use, and a
notice), and sets each variable with `$.env.set`. Any failure leaves plain Claude with a
one-line notice.

Before it starts one, the mod puts back the user's own values of any gateway variables
the session holds: ones a hot reload's dead gateway left, or ones inherited from the Multi
session that started this Claude. The URL of the gateway this process's mod started lives
in `$.state`, never in the environment, so a `claude` started inside a session never takes
the parent's gateway for its own and never stops it. `serve.ts` also starts from the
user's own environment (`withoutGateway`, `install/process.ts`). Print and SDK runs
(`CLAUDE_CODE_ENTRYPOINT` `sdk-*`) are served only with `MULTI_SERVE=1`, and a session with
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` (which blocks the mod's loopback calls) is not
served. The gateway runs with `--use-env-proxy`, so Node honors the user's proxy.

The gateway ends on `/multi/mod/stop`, which the mod sends at a `session.end` that is not a
`/clear` or a resume, when the Claude Code that started it is gone, or when the module
unloads; a hot reload starts a new one, whose new mod key and empty permission snapshot the
mod takes up (it clears its held key and posts the snapshot again).

Claude Code reads `NODE_EXTRA_CA_CERTS` once, at its start, before any mod runs, and
`$.env.set` of it changes nothing for Claude Code's own connections. So the front door
uses a certificate installed for the whole installation (`launch/certificate.ts`, P-256,
397 days, renewed in its last 30, key 0600 under Multi's data directory), which Claude
trusts because each session that could use the front door names its trust file (the
user's own extra certificates plus this one) in `env.NODE_EXTRA_CA_CERTS` of Claude's user
settings (`install/installation.ts`). A renewal keeps the previous certificate in the trust
file until it expires, and a gateway serves whichever certificate the trust file held when
its Claude started; with none, the session uses `ANTHROPIC_BASE_URL` and its notice says
Remote Control works from the next session. `/model` rows come from `modelPicker` in
Claude's user settings, which each gateway refreshes from the connected providers. A
settings hook (`settings.read`) cannot carry them: its answer reached neither the model
list nor the environment on Claude Code 2.1.330. The enabled `multi-<name>` plugins
decide which providers connect. Writes to Claude's settings and Multi's state run under
one lock (`state.lock`). `/multi-core:uninstall` restores both settings. The first session
of 0.5 removes an earlier release's launch command and shell-profile PATH block.

## Request flow

Claude Code sends Anthropic Messages traffic and provider requests to the gateway.

How Claude Code reaches the gateway depends on its login. Signed in to claude.ai, with
no API key and no provider or base URL of the user's own, the gateway is Claude Code's
HTTPS proxy (the front door, `gateway/server/front-door.ts`) and `ANTHROPIC_BASE_URL` is left
alone, so Claude Code stays first-party and keeps Remote Control. The front door ends
the TLS connection to `api.anthropic.com` with the installed certificate Claude trusts
through `NODE_EXTRA_CA_CERTS`, and hands the requests to the ordinary handler; a decrypted
request without the session token goes to Anthropic untouched. Every other host is a
byte tunnel, through the user's own proxy when one applies. Commands Claude runs get the
user's own environment back from a `CLAUDE_ENV_FILE` script (`launch/front-door.ts`), with
either transport: the user's own proxy, base URL and headers, and none of the gateway's
variables, so a `claude` a command starts never routes through this session's gateway.
A first-party Claude Code may send a turn as part of a message thread kept on Anthropic's
servers (a `thread` field; a continue carries only the new messages and no tools). Claude
models keep that; for an external model the gateway answers Anthropic's
`thread_unsupported_request` error, and Claude Code resends the turn in full and keeps that
model stateless for the session (`gateway/server/request.ts`). Any other session, or `MULTI_GATEWAY_TRANSPORT=base-url`, uses `ANTHROPIC_BASE_URL`.
The gateway passes Anthropic traffic through untouched except for a successful
`/v1/messages` reply's Agent calls naming a Multi provider worker and a string
`model`: it removes `input.model` before Claude Code sees the call, preserving
Anthropic's verdicts. In SSE only that Agent block's JSON deltas wait until its
stop frame; other frames retain their bytes. JSON replies update content-length.
Every path other than Messages and `/multi/*` is forwarded as raw bytes, and a
failed upstream connection is dropped so Claude Code's own retry runs. The gateway
also translates direct-provider requests. It honors `HTTPS_PROXY` and forwards to
a caller-set
`ANTHROPIC_BASE_URL`. Hosted-API
providers build their own requests: `gateway/direct/request.ts` defines the
contract, each direct provider's `gateway-request.ts` implements it, and the gateway
owns keepalive, events, and failure mapping. `gateway/providers/provider.ts` is the one reader
of a model ID's provider prefix. The Responses translation and SSE reader live in
`gateway/direct/responses.ts`. `/model` exposes provider model and effort rows. Any agent
type runs on one of those rows when the Agent tool's `model` parameter names it. Each run reports a visible lifecycle: row,
elapsed time, streamed progress, completion, failure, and cancellation.

## Workers

Multi registers no agent types: the Agent tool offers Claude Code's own (its built-ins,
plugin agents, `--agents`, and the person's and project's agent files). Any of them runs
on a provider when the Agent call's `model` names one of that provider's rows in the
session's `/model` picker, so `--models`, `MULTI_MODELS`, and the provider-specific
`_EXTRA_MODELS`/`_MODELS` environment variables bound them. The Agent tool's
description lists them (`/multi/mod/models`). `model` names a model as a short id
(`composer-2.5`, `gpt-6-luna`) or the full `multi/<provider>/<id>`; the gateway removes
it before Claude's Agent schema check, and a Multi mod hook resolves the recorded
selection against the catalog at spawn, setting the spawn to the full id. A Claude alias
stays with Claude Code. The gateway keeps up to 2,048 selections, keyed by session and
tool_use id, and retains them through denied or retried spawns. Only replies without
session identity use globally unique tool_use ids as a lookup fallback. Session end
clears identified records. Built replies normalize before emitting or saving content, so
streams and saved replies agree. An unknown id or an effort-suffixed name
(`gpt-6-luna-high`) refuses the spawn, naming every provider's available models.

The worker keeps its type: its tools, disallowed tools and permission mode apply as in
Claude, and a custom agent's body becomes its instructions. Direct providers (OpenAI,
Zen) get it as Claude Code's own system prompt; Antigravity runs it as an agy custom
agent, and Grok as its system prompt (ACP `systemPromptOverride`). A built-in type keeps the CLI's own prompt,
as Claude keeps its default. Effort is never part of a model name: a worker runs at the
effort Claude Code sends for it (the Agent call's `effort`, else the session's), which
Multi passes through untouched and the provider validates.

## Claude subagents in a native CLI

A CLI with its own subagent tools gets Claude Code's subagents as subagents of its own,
so its model uses the tools it was trained on: Antigravity and Grok. For Antigravity each Claude Code
agent type is an agy agent, `claude-<type>` (a "stand-in", `multi-antigravity/src/stand-ins.ts`).

1. **The provider door** (`server/provider-door.ts`). A provider that declares `door` gets
   a key per CLI process: `HTTPS_PROXY=http://<key>@127.0.0.1:<port>` and a certificate
   for the hosts it reads. CONNECT with a key to one of those hosts ends in TLS in the
   gateway; every request goes to the provider's handler, which answers it itself or
   passes it on to its host untouched (watching the reply, decoded, if it likes). Any other
   host is a byte tunnel, through the person's own proxy when one is set. A CONNECT
   without a key is the front door's. The CLI stays signed in to its own service and the
   gateway never reads its credentials.
2. **Harness tools** (`claude-tools/offer.ts`). When Claude Code sends its Agent tool, the
   harness may call `Agent`, `SendMessage` and `TaskStop` in process (`OfferedTools.call`),
   and `AskUserQuestion`, `ScheduleWakeup` and `CronCreate` where Claude Code offers them
   (`OfferedTools.offers`), each for one of the CLI's own tools (agy: `ask_question`,
   `schedule`, through its hooks and `multi-antigravity/src/claude-calls.ts`).
   A call is not run by the gateway: `StepRun.call` writes a real tool use into the run's
   reply and ends the step, Claude Code runs it as its own (its row, permission prompt,
   hooks and transcript), and the answer returns to the harness when the request that
   carries it arrives. An Agent call naming a provider's model is normalized as one from
   any other model is (`worker-models.ts`).
3. **Notices and parking** (`claude-tools/notices.ts`, `harness/mailbox.ts`). Claude Code
   reports a background agent with a `<task-notification>` in the main agent's next turn.
   The gateway hands each to the run (`RunMailbox.notify`). A harness whose CLI now waits
   only on background agents parks its run (`RunMailbox.park`): the step ends as
   `end_turn`, as a Claude main agent's turn ends while its agents work, and the run goes
   on. Claude Code's next request resumes the same run if it carries a notice the run
   takes; a person's prompt replaces it instead.

For agy: Gemini's `invoke_subagent` for a stand-in passes through and is seen; the
stand-in's first model call starts the Claude agent (`Agent`, in the background) and is
held open, with an SSE comment every 15 s past agy's 10-minute limit. The notice answers
the held call with the agent's result, and agy's own idle notice tells Gemini. agy hands a
subagent a message only between its model calls, so Gemini's `send_message` to a stand-in
ends the held call at once; the message arrives as the stand-in's next call and goes on as
`SendMessage`. Gemini's kill closes the held call, which becomes `TaskStop`. A stand-in call
for an invocation Multi did not see is refused in its answer.

Grok Build needs no door (`multi-grok/src/subagents.ts`). Each Claude Code agent type is a
grok agent file, `claude-<type>`, in Multi's home for grok. grok's own settings hooks on
`spawn_subagent` (`grok-hook.ts`, reaching a loopback endpoint of the gateway with a secret
path) do the rest: PreToolUse runs the Claude Code `Agent` with grok's prompt and waits for
its answer. A short answer refuses grok's own child with the answer as the reason (grok
shows a reason cut at about 256 characters), so no child runs; a longer one turns the child
into a one-line no-op and PostToolUse replaces its output with the whole answer. grok's
model reads the answer as the subagent's result. grok waits in the hook, so a Claude
subagent runs in the foreground for grok.

## Execution contracts per provider

| Provider | Tool execution | State ownership | Authentication |
| --- | --- | --- | --- |
| OpenAI | Claude Code tools and loop | Gateway and provider reasoning state | Codex login |
| Zen | Claude Code tools and loop | Gateway and Zen reasoning/cache state | Zen API key |
| NodeHelix | Claude Code tools and loop | Gateway and NodeHelix thinking/cache state | `NODEHELIX_API_KEY` |
| Antigravity | `agy` CLI loop | Antigravity native history and cache | `agy` login |
| Grok Build | `grok` over ACP, one per conversation | grok's native sessions on disk | `grok login` (formerly Cursor) |

Multi makes no model call of its own: no reviewer, guardian or classifier runs on
top of a provider. Claude's permission mode and rules alone decide what runs.

OpenAI and Zen are direct model integrations. Their worker hooks record prompt
identity and let Claude Code run the tool loop. Full settings translation runs
at Antigravity and Grok prompts, or when a direct-model conversation requests
a harness worker.

Antigravity and Grok are harness integrations. Their CLI executes
tools, keeps native state, and applies provider authentication. Each finished native
action becomes a display row in the harness's own reply: a tool_use block named after
the native tool (`mcp__multi-core__run_command`) with the native parameters and a
gateway-issued token, answered by the Multi mod with the native output, so the row
sits in the transcript of the `/model` session or worker that ran it. Display tools
are never model tools: they register in the engine lazily, only when a harness
prompt, worker, or step needs them, and the gateway strips them (and their
`tool_reference` blocks) from every provider's tools and history. The mod defers
them and refuses any call without an issued token. The run reaches Claude Code
step by step, as Claude's own turn does (`server/steps.ts`): each reply ends after
its rows once more text follows or the run goes quiet, and the engine's next request
streams the same run on, without a native run of its own. That request is the tool
round where Claude Code delivers what a main agent sent the run with SendMessage (to
a gateway, a `system` turn after the rows' results): the gateway lifts it out and posts it to the run's
mailbox (`harness/mailbox.ts`), and a harness that can hands it to its CLI mid-run.
Antigravity does so through agy's own `PreInvocation` hook, which adds it as a user
message before agy's next model call; what the turn ended without reading becomes the
conversation's next agy turn in the same reply. A message that arrives after a run's
outcome is fixed becomes a new turn once the run ends. Nothing is replayed or re-executed. Antigravity uses its native CLI
with Claude policy enforcement at the prompt boundary. Grok runs in its own Plan
mode or in Bypass, and grok asks Multi before each tool call (a client `pre_tool_use`
hook over ACP), which refuses the tools Claude's rules leave out. Antigravity
runs an allowlist built from the Claude grant: tools no Claude tool maps to (agy's
own subagents and messaging, scheduling, tasks, MCP) follow Claude's mode, so Plan
leaves them out and an explicit tool list can, and write tools cannot touch agy's own
hook or config files.

Both harnesses share their session store, in-flight exchange registry,
response builder, durable completion, notices, failure classifier, and the
transcript action summary from `plugins/multi-core/src/gateway/harness/`.
Grok and Antigravity additionally share a CLI harness base (`harness/cli.ts`:
the request flow around one native run), text prompt
preparation, and the native action tracker that turns native actions into display
rows. Each keeps one CLI per conversation open: Antigravity an `agy` in its stream-json
input mode (`multi-antigravity/src/stream.ts`), Grok a `grok agent stdio` spoken to over
ACP (`multi-grok/src/acp.ts`), run with a home folder of Multi's own so it loads none of
Claude Code's plugins (`multi-grok/src/home.ts`). Each provider still owns its own event
grammar, CLI arguments and usage accounting. The shared layer owns turn leases, lock lifetime,
archival before subsequent dispatch, and durable completion before terminal
events. Identical in-flight requests observe the existing exchange. A different
request for the same busy identity waits for the running turn to end and then
runs, as a message to a busy Claude agent waits.

## Permissions

Claude's permission mode controls each provider at prompt boundaries through the
UserPromptSubmit and SubagentStart hooks. Direct-model verdicts use the mode in
the request's `classifier_context.permission_mode`. The gateway keeps one record per
session (`gateway/providers/mode-hook.ts`): the mode, workspace and model of the latest prompt.
A worker adds its agent type's own tool rules and inherits the rest; a worker the
hooks did not announce inherits the session's record.

No native run is refused over its mode or over a setting its harness cannot enforce.
Plan stays read-only; every other mode runs as Bypass.
`gateway/providers/harness-settings.ts` reads what carries over from Claude's settings: bare
tool denials and tool lists. Ask rules, sandbox settings and argument-specific deny
rules have no native form, so they are skipped and named in a one-line notice at the
start of the run. Plan refuses a direct model's actions. See [docs/permissions.md](docs/permissions.md).

Native harness actions do not enter Claude's PreToolUse or PermissionRequest
admission path. Their worker admission loads the selected settings and managed
policy sources. Provider SDK/CLI events supply progress and action observations
for display through Claude Mods; Claude's classic tool hooks do not observe each
native action. Antigravity and Grok keep their own MCP servers, subagents and other
unmapped tools outside Plan, subject to Claude's deny rules and explicit tool lists;
Claude's plugins are never copied into them. Grok's announced toolset is verified
because that CLI accepts an unknown removal silently. Explicit native workspace selection is required.

The gateway is the verdict arbiter for every reply it serves, and it makes no model
call to decide. `server/verdicts.ts` owns the read-only skip list and the Plan checks: in
Plan, edits and other actions are flagged; in every other mode each tool use passes,
leaving Claude's own rules to decide.
`server/server.ts` alone finalises a `ServedReply` and emits `message_delta` and
`message_stop`. Whenever a request carries `safeguards`, its completed reply has
an available result map covering every tool id, even on empty and keepalive
failure replies. Builders cannot set results or emit terminal events. A broken
stream ends with an error without claiming completion. Failure text is filtered
so it cannot disable server verdicts in Claude Code.

Completed harness rows and handbacks pass even when the request omits the mode:
native admission already applied it. Claude's private classifier
prompts are never parsed or intercepted: Anthropic responses pass through byte
for byte. Every harness's `SubagentHandback` receives `not_flagged`: reports,
including any embedded instructions, reach the parent unchanged.

Through a base URL, the gateway turns Claude's on-demand tool discovery on (`ENABLE_TOOL_SEARCH`). OpenAI
requests use the Responses API's own client-run tool search: every deferred tool is
declared deferred from the first request, Claude Code's `ToolSearch` answers the
search, and a loaded tool joins the end of the conversation, so the tool list and the
cached prompt prefix stay the same for the whole session. Zen omits deferred tool
schemas until Claude discovers or uses them. Tool references and loaded declarations
survive later turns and provider switches.

## Isolation

Every run isolates Claude session, worker, provider, and workspace identity.
Provider credentials remain separate. Claude subscription
passthrough remains available; the plugin has no Claude token pool. External
operations retain external permissions. Each harness's `HarnessSessionStore`
keys its on-disk record on the provider-supplied identity, so session,
worker, provider, and workspace isolation holds at the shared-module layer as
well as in each provider's own state.

## State

`util/state-lock.ts` serializes native state with a portable marker-file lock that survives crashes. Durable
run IDs support terminal-result recovery. A recoverable run resumes its native
record; an uncertain run does not rerun actions blindly. Claude, OpenAI, and Zen
conversations use Claude Code's compaction without Multi's harness checks;
Antigravity and Grok compaction remains provider-owned: the summary turn runs
without native tools, and Multi prepares no summary ahead of time; on a `/compact` the user typed
(trigger `manual`), Antigravity and Grok then run the CLI's own `/compact` on the same process. A native run that ends in Plan with a plan (Antigravity's
`/plan`, Grok's declined plan approval) closes with Claude's own `ExitPlanMode` (`harness/plan-approval.ts`). Follow-ups forward the
newest turn after the last assistant response. If outer history no longer contains
the saved response, the harness emits a notice and continues on its native record;
it does not require a matching prompt hash or unique response anchor. Native state
is never rewound. Claude Code's own side requests on the session's model (its
next-prompt suggestion and summaries, each a one-off fork of the conversation) get an
empty answer without reaching the harness (`server/request.ts`: `isClaudeSideRequest`),
so none becomes a native turn. Compaction summarizes authenticated context while preserving the
native record. Cache reuse and usage accounting remain provider-owned.
The shared response builder reports a harness turn's last model call, its live
context, in the standard usage fields and the turn's consumption in `multi_usage`
([docs/claude-mods.md](docs/claude-mods.md)); each adapter supplies both.

`HarnessSessionStore` (`gateway/harness/session.ts`) owns the loading gate,
record validation, and lock lifetime. Persisted `saved` fields are separate from
live `runtime` attachments; process handles cannot enter a saved record accidentally.
`acquireLease` holds the identity through replay, recovery, and dispatch. Releasing
the lease ends the turn; shutdown releases idle records and leaves busy locks
owned until their leases finish. A lease for a busy identity waits for the running
turn to release it; only the waiting request's own cancellation ends the wait.

`ExchangeRegistry` (`gateway/harness/exchange.ts`) lets identical requests observe
one native run before a second lease is attempted. Its typed metadata remains
provider-owned. `harness/completion.ts` archives a previous reply before the next
native dispatch can replace it, then commits the new response and content-only replay events
in one atomic session write before returning to the gateway finaliser. Each serve
computes verdicts from its current request; native records carry no verdicts or
terminal events. On load the store strips old verdicts and terminal events and
saves the migrated record under its existing locks. Archives are migrated before
replay too; native IDs, pending runs and content are preserved. Provider usage and
native recovery decisions stay in the adapters.

Replies from every harness are text-only. `gateway/direct/conversation.ts` normalizes
Messages content and media for OpenAI; provider-specific reasoning decoding stays with
OpenAI.

## Platform layer

The process tree tracks and cancels child processes. Executable resolution selects
platform-appropriate commands. Managed-policy sources are admitted per platform.
Atomic writes protect settings and state. Install shims bootstrap the real Claude
executable and preserve its arguments. Grok and Antigravity spawn their native
CLI through the shared `runNativeCli` process runner
(`gateway/harness/process.ts`), which owns the spawn/kill/timeout cascade,
stdout/stderr capture, and cancellation plumbing; each provider still supplies
its own argument construction, event grammar, and environment allowlist.
Linux, WSL, macOS, and Windows support is
described in [docs/platform-support.md](docs/platform-support.md).

## Current design contracts

These summarize the current architecture, not permanent restrictions on future
features requested by the maintainer.

- Keep authentication, model catalogs, and native state with each provider.
- Keep shared Claude protocol types and cross-provider helpers in `gateway/`.
- Providers import core only through `src/kit/`; core imports no provider code.
- Never replay observed external tool events as Claude tool calls; a CLI's own call to an offered Claude Code tool is run by Claude Code, never by the gateway.
- Apply Claude permission mode and explicit capability restrictions at prompt boundaries.
- Propagate cancellation and expose progress, completion, and failure.
- Fail on ambiguous ownership or unknown models; never refuse a native run over its permission mode or an unenforceable Claude setting.
- Add no model calls of Multi's own (reviewers, guardians, classifiers); Plan refuses direct-model actions.
- Never infer billing from a model name.
- Never rewind native state or repeat uncertain actions.
- Isolate every session, worker, provider, workspace, and credential context.
