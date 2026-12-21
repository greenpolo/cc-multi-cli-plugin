# Grok Build

Run the official Grok Build CLI (`grok`) as a native coding agent inside Claude Code.
Grok Build is what Cursor became on 2026-11-30: one `grok` CLI, signed in with your
Grok Build (formerly Cursor) subscription, runs Grok, Composer and the other models your
plan has. The former `multi-cursor` plugin is gone; `multi/cursor/...` models now say to
pick a Grok Build model instead.

## Setup

Install the plugin as described in [docs/installation.md](installation.md), then run
`grok login` in your own terminal and start a new session; Multi finds `grok` on your
`PATH`. A session whose `grok` is missing or signed out says so when it starts.
`/multi-core:login --grok-models` prints every model your account has.

Multi never reads or uses grok's credentials: only the real `grok` CLI talks to Grok
Build. `XAI_API_KEY` and `GROK_CODE_XAI_API_KEY` are removed from every run, since an
API key would move billing from the subscription to metered credit.

`/quota` shows what `grok usage` prints: your plan, the monthly limit used and the next
reset.

## Models

The picker reads the models grok itself offers when it starts. By default it shows
three rows, labelled `Grok Build - <name>`: Auto (`default`), the newest Grok (such as
`grok-4.8`) and the newest Composer (such as `composer-2.5`), read from your account's
list, so a new release shows without a Multi update. Every other model your account has stays reachable as
`multi/grok/<id>`. `MULTI_GROK_MODELS` sets the rows to a comma-separated list of IDs.

`/effort` sets the model's reasoning effort where the model offers one; an effort the
model lacks runs at the nearest lower one it offers.

Workers: any agent type runs on a Grok Build model when the Agent call passes `model:
<id>`. The worker runs at the Agent call's `effort`, else the session's.

## How a conversation runs

Multi keeps one `grok agent stdio` process open per conversation and talks to it over
the Agent Client Protocol (ACP), grok's own protocol for editors. A follow-up goes to
the same grok, so its context stays warm; model, effort and Plan changes are applied to
that grok without a restart. An idle grok closes after ten minutes, and the next turn
resumes its session in a new one. Esc cancels the running turn in grok.

Grok runs with its own home folder, which Multi keeps in `~/.grok/multi-harness/home`.
Without it grok would also load Claude Code's plugins, skills, hooks and `CLAUDE.md`
files on top of the ones Claude Code already handles. Your grok sign-in, settings and
sessions stay in the real `~/.grok`, your Cursor setup (rules, MCP servers, skills) is
linked from the real `~/.cursor` (all but its `plans` folder), and shell commands grok runs still see your real home
folder. grok's own memory and self-update are off in these runs.

## Claude subagents

With a Grok model as the main agent, Claude Code's agent types (yours and the built-ins)
are grok subagents named `claude-<type>`. When grok starts one with its own
`spawn_subagent`, Multi starts the real Claude Code subagent with grok's prompt, as its own
Agent call (its row, permissions and transcript are Claude Code's), and hands the agent's
answer back to grok as the subagent's result. grok's own subagents stay grok's. Workers,
Plan and compaction turns start no Claude subagents.

This uses grok's own home-level hooks and agents (`~/.grok/multi-harness/home/.claude`).
With them on, grok also runs a project's own Claude hooks and agents, but only in a folder
you trusted in grok itself, as grok does outside Multi.

## Execution and permissions

Claude's permission mode and tool rules apply to each turn; nothing is written to your
grok configuration.

| Claude mode | Grok turn |
| --- | --- |
| Plan | grok's own Plan mode |
| Any other mode | grok runs every action without asking (Bypass) |

In Plan, grok writes its plan and asks to have it approved. Multi declines grok's own
approval and shows the plan in Claude Code's plan menu instead, written to Claude's plan
file, so you approve or revise it as you would Claude's. Approving leaves Plan and grok
builds the plan; feedback reaches grok as your next message, still in Plan. grok's plan
copy stays in Multi's own folder, not in your `~/.cursor/plans`.

Every compaction, a `/compact` you type or Claude Code's automatic one, writes Claude's
summary and then runs grok's own `/compact` with any instructions you typed, so both sides
shrink and Claude Code does not compact again on the next turn.

A custom agent type runs with its body as grok's system prompt, as a Claude subagent runs
on its type's body; a built-in type keeps grok's own prompt.

A Claude rule that leaves a tool out (a deny rule, or an explicit tool list without it)
is applied to grok's matching tools: grok asks Multi before each tool call and Multi
refuses the ones Claude's rules leave out. `Read` covers `read_file` and `list_dir`,
`Bash` covers `run_terminal_command`, `Write` and `Edit` cover `write`, `search_replace`
and `Delete`, and `WebFetch`/`WebSearch` cover grok's web tools. Grok's other tools
(subagents, MCP, media, to-dos, plan approval) stay available unless an explicit tool
list leaves them out. Claude's `mcp__` deny rules have no grok form and are named in a
one-line notice.

Each tool call is a row under grok's own tool name (`read_file`,
`run_terminal_command`, ...) with its input and output, in the `/model` Grok session or
inside the Grok worker's transcript; refusals show as errored rows. Rows are never
replayed as executable Claude tools. Multi adds no reviewer.

## What the provider is sent

The conversation is flattened into one prompt behind a fixed preamble. Claude's own
`system` is never forwarded, and four of its system reminders are dropped: the deferred
tool catalogue, the MCP server catalogue, the skill catalogue, and the subagent
catalogue. They name capabilities this provider cannot call.

Every other reminder is forwarded, because it is addressed to whoever answers the turn:
the project's `CLAUDE.md` and your own, the environment block, Auto Mode notices, hook
output, and recalled memories. A block Multi does not recognise is forwarded rather
than dropped.

## Continuation, caching and failures

State is isolated by Claude session, worker, provider, and canonical workspace. The
grok session is recorded before the turn starts, so a crash resumes it instead of
starting a fresh one. Follow-ups send only the newest turn; outer history changes
produce a notice and continue on grok's record. Native state is never rewound.

One turn runs at a time per worker and workspace. A resent copy of the running request
reattaches to the running turn. A completed identical request replays its saved output.
A turn that ends without finishing is never assumed complete: the next request resumes
with an interruption notice. Token counts come from grok's own per-turn usage, with
cached input reported as cache reads.

## Paths per OS

| OS | grok's own files | Multi's records and grok home |
| --- | --- | --- |
| Linux and macOS | `~/.grok/` | `~/.grok/multi-harness/` |
| Windows | `%USERPROFILE%\.grok\` | `%USERPROFILE%\.grok\multi-harness\` |

Multi never rewrites grok's session files.

## Limits

Grok Build's CLI is young: its protocol and tool names can change between releases.
grok's interactive question tool has no answer path in this bridge. A Claude subagent
runs in the foreground for grok even when grok asked for a background one. A short answer
reaches grok with no model call of grok's own; a longer one costs one short call of grok's
own child, whose output Multi replaces with the answer. Images, PDF
attachments, strict output schemas, explicit tool choice and stop sequences are not
supported.
