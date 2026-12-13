# OpenAI

OpenAI models provide direct Responses requests while Claude Code runs the tool loop.

## Setup

1. Install the core and OpenAI plugins. See [docs/installation.md](installation.md).
2. Run `/multi-core:login openai`.
3. Complete the official Codex ChatGPT login in your browser.
4. Start a new session so the model picker and workers load.

Codex stores the ChatGPT login in its `auth.json`. Credential renewal is CLI-owned. The gateway asks Codex to renew an expiring login and retries one HTTP authentication rejection. Run `codex login` when renewal fails.

## Models and effort

Use `/model multi/openai/<model-id>` or choose a row in `/model`. Use `/effort <value>` for the main session.

Models: `gpt-6.2-sol`, `gpt-6.3-astra`, `gpt-6.1-terra`,
`gpt-6-luna`.

## Workers

Any agent type runs on one of these when the Agent call passes `model: <id>` (for
example `model: gpt-6-luna`). An unknown id or an effort-suffixed name such as
`gpt-6-luna-high` refuses the spawn, naming the available models. Effort is never part
of the model name: the worker runs at the Agent call's `effort`, else the session's. Workers appear as native subagent entries with model activity,
elapsed time, progress, and completion status. Cancelling the Claude request
aborts the OpenAI request and worker activity.

## Instruction profile

OpenAI requests append a short Claude Code compatibility note from
`plugins/multi-openai/src/instructions.md`. It identifies the host's tools,
permission and compaction boundaries without adding personal preferences or
planning, delegation, or writing-style defaults. It also asks GPT to enter Plan
mode only when asked, to finish the task instead of ending on an offer to do the
next step, to answer a question or a chat message without starting work, and to
say what it did not run or verify. Claude's existing instructions
stay intact. The note applies to OpenAI inference and token counting, not other
providers.

`npm run test:live:openai-instructions` checks it with at most three paid requests.

## Prompt caching and continuation

The gateway sends an opaque cache key scoped by Claude session, worker, and model. A recognized session keeps the key stable across gateway restarts; an unrecognized session gets gateway-local affinity. This is a routing hint and does not guarantee cache hits.

Deferred tools use OpenAI's own tool search, run by Claude Code's `ToolSearch`. The tool list is the same on every request of a session, so loading a tool does not make OpenAI reread the conversation uncached.

On continuation, visible conversation context is forwarded to OpenAI. Provider-owned reasoning state stays with OpenAI and is excluded when switching providers. OpenAI requests use Claude Code's tool loop, so Claude tool history remains part of the request context.

## Limits

The gateway rejects unsupported content, media, schemas, tool choices, provider-hosted tools, and arbitrary model or effort IDs. OpenAI document input supports base64 PDFs and plain text; URL documents and provider file IDs fail. Token counts are local estimates. OpenAI requests have no implicit gateway deadline, while client cancellation and explicit time limits apply.

Multi adds no reviewer: an OpenAI tool use runs under Claude's mode and rules alone, with no extra model call, and Plan refuses actions other than reads and web lookups. A spent Codex window is reported with OpenAI's own usage-limit message and reset time. See [docs/permissions.md](permissions.md) and [ARCHITECTURE.md](../ARCHITECTURE.md).
