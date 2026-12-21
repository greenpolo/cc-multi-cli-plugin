# Antigravity

Run the official `agy` CLI as a native coding worker inside Claude Code.

## Setup

Install the plugin as described in [docs/installation.md](installation.md) and sign in
with the official `agy` account flow; Multi finds `agy` on your `PATH`. There is nothing
to connect: each session installs Multi's scoped global `PreToolUse` hook. A session whose
`agy` is missing or signed out says so when it starts. From a checkout,
`MULTI_ANTIGRAVITY=1 claude --plugin-dir <checkout>` enables Antigravity without its plugin.

Every session points the hook at the copy of the plugin that is running, and each native
run repairs it if another copy changed it, so updating or switching copies needs no
second setup. `--antigravity-models` lists the catalog. The gateway uses `agy` authentication
and does not read provider tokens or call Antigravity model endpoints.

## Models

The picker reads the models advertised by `agy`. By default it lists one row per
model (for example Gemini 4 Neon, Carbon and Hydrogen, Claude Opus 5.5 and Sonnet 5.5);
agy's Orchestrator presets appear with the full catalog (`/multi-core:setup --models all`).

| Picker entry | Route |
| --- | --- |
| Advertised base family | `multi/antigravity/<base>` |
| Advertised `-low`, `-medium`, `-high`, or `-xhigh` variant | `multi/antigravity/<id>` |
| Unsuffixed advertised model | `multi/antigravity/<id>` |

Suffix variants group behind a base row when no independent base model exists.
Claude's effort picks the variant: low, medium and high take theirs, and xhigh or max
take `-xhigh` where agy advertises it, else `-high`.
The default variant order is medium, high, then low. Unknown models fail explicitly.

Workers: any agent type runs on a row above when the Agent call passes
`model: <id>` (for example `model: gemini-4-neon`), except an id that only adds an
effort suffix to another listed row (`<base>-high` beside `<base>`). Effort is never
part of the model name: the worker runs at the Agent call's `effort`, else the
session's, and Antigravity picks its advertised low/medium/high variant from it.

### Context window

Antigravity rows use Claude's 200K default window. Claude Code 2.1.334 hides a custom
`/model` row whose ID carries a `[1m]` tag, so Gemini rows no longer carry one.

## Execution and permissions

Claude's permission mode and tool rules take precedence. `agy` runs with native
permissions skipped. The namespaced global hook reads the running turn's rules from
the file `MULTI_ANTIGRAVITY_POLICY` names, which the gateway rewrites before each turn,
so a permission mode change needs no restart. Mapped tools follow Claude's rules: a denied `Bash`
denies `run_command`, and browser tools follow the `WebFetch` grant. Your `agy` setup
stays yours: its MCP servers, subagents, scheduling, messaging and other tools no
Claude tool maps to run in Auto and Bypass. An MCP call (`call_mcp_tool`) is matched
against Claude's MCP deny rules (`mcp__minecraft`, `mcp__minecraft__*`,
`mcp__minecraft__search`). Plan is an allowlist of read, search and web lookup tools,
so MCP, agents and anything `agy` adds later stay out of it; an explicit tool list (an
agent type's `tools`) admits only the mapped tools and `mcp__` entries it names. Write
tools can never target `agy`'s own config tree (`~/.gemini`), where the hook lives.
`agy` 1.5.20's model lists, searches and reads folders only with `run_command`, so
where Claude grants `Read`, `Grep` or `Glob` but not `Bash` (Plan, or an agent such as
Explore limited to those tools), the hook still runs a shell command made only of
read-only stages that those grants cover: `Get-ChildItem`/`ls`/`dir`, `Get-Content`/`cat`,
`Select-String`/`findstr`/`grep`, optionally piped to `Select-Object`, `Sort-Object` or
`Format-*`. Redirection, `;`, `&`, variables, parentheses and script blocks are refused. Each finished tool step is a row under agy's own tool name (`view_file`,
`run_command`, ...) with its native parameters and `tool_info.output`, in the
`/model` Antigravity session or inside the Antigravity worker's transcript; the
names come from agy's `init` toolset. Rows are never replayed as executable Claude
tools. `agy` does not distinguish a failed tool step: a failing command such as
`cat /nonexistent/file` ends `DONE` with the error only in its output and no exit
code, so the row shows as done and its output carries the error; Multi does not
guess failure from the text. The transcript keeps streamed text, run diagnostics,
and one closing summary of action counts, changed files, and failed steps; timing and
billing are shown by receipts, not written into the text. Claude and OpenAI parents can spawn Antigravity
workers.

Every run selects its native workspace explicitly with `--add-dir`; subprocess
cwd alone does not select it. Every Claude mode except Plan uses the native CLI,
while the hook enforces explicit Claude restrictions. Plan
also sends the turn as `/plan <message>`, agy's own plan command for that one prompt,
which only steers agy's model: with permissions
skipped it still runs shell and write tools. The hook therefore allows only
native read, search, and web lookup tools in Plan and denies every other tool,
including ones newer agy releases add. Compaction turns allow no tools. Any
other Claude mode runs as Bypass, and Claude rules with no native form are skipped
with a one-line notice; see [permissions](permissions.md).

The hook command uses a POSIX shell guard on Linux, macOS, and other Unix hosts.
Windows invokes Node directly because a shell is not assumed. Native config does
not grant permission to a run.

### Messages from the main agent

A main agent can message a running Gemini worker with Claude Code's own SendMessage, as
it does a Claude subagent. Claude Code delivers the message at the worker's next tool
round; Multi writes it to the running agy's inbox folder (one file per message), and a second global hook entry,
`PreInvocation`, hands it to agy's model as a user message before its next model call
(agy's `injectSteps`). A message the turn ended without reading becomes the next agy turn
on the same conversation, streamed into the same reply. agy's own `send_message` only
reaches agents inside the same agy, so it cannot carry a message from Claude Code. The
hook runs before every model call of any agy; without Multi's inbox variable it does
nothing (on Windows it still starts Node to find that out).

## One agy per conversation

agy runs in its stream-json input mode (`--input-format stream-json`), started the first
time a conversation (the `/model` session or a worker) uses Gemini and kept running. Each
Claude turn is one line on its input, so agy's slash commands such as `/plan` and
`/compact` can be sent on any turn; a resumed `agy -p --conversation` expands them only on
a conversation's first prompt (agy 1.5.22). Every compaction, a `/compact` the user types
or Claude Code's automatic one, runs Claude's own summary turn with tools off, then agy's
own `/compact` (with any instructions the user typed) on the same agy, so both contexts
shrink, each its own way; a failed `/compact` never fails Claude's compaction. Claude Code
reads the window's fill from agy's reported context, so an agy left uncompacted would
keep it full and Claude Code would compact again on every turn. The summary turn has just
read agy's whole context, so agy's cache is warm for its `/compact`. agy
announces itself (`init`) once per process.

## Plan mode

A Plan turn is agy's own `/plan`: Gemini explores read-only, may ask, and writes its
implementation plan into its own artifact folder
(`~/.gemini/antigravity-cli/brain/<conversation>/implementation_plan.md`), the one write
Plan admits there, as Claude's Plan admits its plan file. Claude's plan-mode reminder is
left out of that prompt, since it asks for Claude's plan file and `ExitPlanMode`, which agy
lacks. When the turn wrote a plan and Claude Code offers `ExitPlanMode`, the gateway copies
the plan into the session's Claude plan file and closes the reply with Claude's own
`ExitPlanMode`, so the user approves or keeps planning in Claude's menu, and Ctrl+G edits
the plan. Claude Code's answer reaches agy as the next turn: after approval, in the new
mode; after "keep planning", as another `/plan` with the feedback. Headless `claude -p`
offers no `ExitPlanMode`, so there the plan stays the reply's text, as it does for Claude.
agy's `ask_question` stays off in Plan; Gemini's open questions are in its plan.

The gateway replaces a running agy with one that resumes the same conversation
(`--conversation`) when the model, effort, custom agent or folder changes, after a
stopped turn or one agy reports as failed, and when it reopens one it closed after 10 idle minutes. agy has
no message that cancels a turn, so Esc stops that agy (on Windows a forced stop of its
process tree, which took about 12 seconds in the lab); a replacement waits for it to exit,
at most 20 seconds. The hook also honours an older Multi's per-run environment variables,
so a session still running an earlier release keeps its rules. Every agy closes with its session's gateway. The prompt cache is held on Google's
side, so a replacement keeps it.

## Claude subagents from a Gemini session

With Gemini selected in `/model`, each Claude Code agent type is also one of agy's own
subagent types, named `claude-<type>` (for example `claude-general-purpose`). Gemini works
with them through agy's own tools, the ones it was trained on:

- `invoke_subagent` starts one. Claude Code runs a real Claude subagent in the background
  for it (the Agent row, the subagent's transcript, your permission mode), on the Claude
  model that stands for the tier Gemini picks: `pro` is Opus, `flash` Sonnet, `flash_lite`
  Haiku, and no tier Sonnet. A `branch` workspace runs it in a worktree.
- When the Claude subagent finishes, agy's own "has gone idle" notice brings its answer to
  Gemini, with the path of Claude Code's transcript of it for the full detail.
- `send_message` reaches it mid-run as Claude Code's SendMessage, and `manage_subagents`
  lists it and kills it (Claude Code's TaskStop).

While Gemini waits only on Claude subagents, the turn ends in Claude Code as a Claude main
agent's does while its background agents work, and the next notification wakes it.

agy stays signed in to Google as usual. For these runs Multi is agy's HTTPS proxy, as it is
Claude Code's (the provider door): Gemini's requests pass through to Google untouched, and
Multi never reads agy's token. Only the stand-in subagents' model calls are answered by
Multi, with the Claude subagent's output, and never leave the machine. agy still records
the stand-ins in its own conversation, which it uploads with its telemetry as it does any
conversation. Each session writes the stand-in agents to `~/.gemini/config/agents/claude-*`;
in `agy` used on its own they do nothing but say so. Antigravity workers get no Agent tool,
as Claude's own subagents get none. Plan turns start no Claude subagents.

## Claude Code's question box, timers, /btw and skills

With Gemini as the main agent, agy's own features that Claude Code also has are carried out
by Claude Code's, so they look and act as they do with Claude:

- **Questions.** Gemini asks with agy's own `ask_question`. A background agy answers its own
  question box at once ("User Skipped"); Multi's `PostToolUse` hook on `ask_question`
  (`question-hook.ts`) instead shows the question in Claude's own question box
  (AskUserQuestion) and gives Gemini your answer in agy's own result format. Claude's box
  holds one to four questions of two to four options; a question it cannot hold keeps agy's
  own result. AskUserQuestion exists only in an interactive session, and Plan admits it.
  The hook waits up to six hours for an answer.
- **Timers and `/loop`.** Gemini sets a timer with agy's own `schedule`. In the background,
  agy's own timer would hold the turn open until it fires; instead Multi's permission hook
  hands it to Claude Code (`ScheduleWakeup` for one within the hour, at least 60 s;
  `CronCreate` for a later one or a cron schedule), and agy's model reads that Claude Code
  holds it. When it fires, its prompt arrives as a new message, as any Claude wake-up does.
- **`/btw`.** Claude Code's side question goes to a fresh agy with no tools, with the
  conversation Claude Code sends, so neither the question nor its answer joins Gemini's
  conversation. agy's own `/btw` ends a background agy with an error (agy 1.5.25).
- **Skills.** Claude Code lists its skills for its Skill tool, which agy does not have.
  The list Gemini reads names each skill's own file instead (project, user and plugin
  skills, read where they are; nothing is copied), and Gemini reads it when a skill fits,
  as it does its own skills. Skills built into Claude Code have no file and are left out.
  A skill you type as a command already carries its instructions.

Claude Code's to-do list is off by default since Claude Code 2.1.233, so agy's own step list
(`update_steps`, its `task.md`) shows only as agy's actions.

## Continuation, caching and failures

State is isolated by Claude session, worker, provider, and canonical workspace.
The gateway persists the native conversation ID and sends only the newest turn
after the last assistant message. Outer history changes produce a notice and
continue on the native conversation; native state is never rewound. Claude Code's
next-prompt suggestion and its summaries are forks of the conversation that never join
it, so Multi answers them empty without running agy: on a Gemini model the input box
shows no grey suggestion.

Completed identical requests can replay saved output. CLI usage is cumulative,
so resumed usage is differenced from the previous recorded total. Cache reuse is
best-effort.

A turn's `result` usage is the sum of every model call agy made in that turn;
each call's own usage arrives earlier on its `agent_response` step. The Messages
response therefore reports the last call's input and cache reads in its standard
fields, which Claude Code reads as the worker's live context, and the turn sums as
`multi_usage.consumed_*` with `model_calls`, which receipts
charge as spend. The resume difference applies only to the sums; the last call is
already that call's own count. Gemini on Antigravity reports no prompt caching,
so its consumed input looks large next to Claude or Codex workers. An uncertain run is never replayed. If a run reports a conversation
ID but no terminal result, the next request streams an interruption notice before
continuing. Non-success terminal results are reported as errors and are retried
by a later identical request.

One turn runs at a time per worker and workspace. A different prompt sent while
a turn is running waits for it and then runs. A resent copy of the running request
(Claude Code retrying after a dropped connection) reattaches to the running turn
instead of starting the same native actions again.

## Agent definitions and context files

A custom Claude agent (a `.claude/agents/*.md` file from you, the project or a
plugin) running as an Antigravity worker follows its file as it would in Claude:
the Markdown body replaces agy's own system prompt. agy has no system-prompt flag,
so Multi writes the body as an agy custom agent,
`~/.gemini/config/agents/multi-<hash>/agent.md`, and runs `agy --agent multi-<hash>`.
The name is a hash of the body, so identical agents share one file; nothing is written
into your project. agy gives an agent that lists no tools only read tools, so the file
lists agy's default tools and the agent works like a plain run, limited by Claude's
rules as above. agy still lists these agents in `agy agents`. The `/model` session and Claude's
built-in agent types keep agy's own prompt, as Claude keeps its default. The agent's
`tools`, `disallowedTools`, `permissionMode` and `model` follow the rules above, not
agy's agent settings.

CLAUDE.md and memory reach agy in the conversation as they reach Claude, and an
agent's `omitClaudeMd: true` leaves them out the same way. agy also reads
`GEMINI.md`, `AGENTS.md` and `.agents/rules/` from the workspace up to the repository
root on every run, custom agent or not; agy has no switch to stop it.

## Config and hook paths per OS

| OS | Global hook file | Settings file |
| --- | --- | --- |
| Linux, macOS and Windows | `~/.gemini/config/hooks.json` | `~/.gemini/antigravity-cli/settings.json` |

Custom agent bodies go in `~/.gemini/config/agents/multi-<hash>/` on every OS, and the
Claude stand-in agents in `~/.gemini/config/agents/claude-<type>/`. Earlier releases added
a tool relay entry (`claude_code`) to `~/.gemini/config/mcp_config.json`; a session now
removes it.

On Windows `~` is `%USERPROFILE%`. Earlier releases wrote the hook under
`%LOCALAPPDATA%\gemini`, which `agy` does not read, so on Windows no Claude rule
reached `agy`; `/multi-core:uninstall` removes that stale entry too.

The installed hook is named `multi-cli-antigravity`. Multi preserves other hook
entries. Every session with Antigravity enabled rewrites the entry, so it follows a plugin
update, a moved checkout or a changed Node install. `/multi-core:uninstall` removes the entry.

## Limits

The CLI accepts text and native automatic tools. Images, documents, forced tool
choices, strict output schemas, and stop sequences are unsupported. Native
compaction is owned by `agy`; Claude compaction summaries run with all mapped
native tools denied and preserve native history. Claude's tool, skill and MCP
catalogues are left out of the prompt, since agy cannot call them; the agent types stay
where the Agent tool is offered. Native counters and local prompt
estimates are reported separately.

