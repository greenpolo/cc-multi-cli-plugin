# Usage and receipts

Type `/quota` to see your account quota, the same command agy answers. With a
provider model as the main agent, `/quota` shows that provider's quota: for an
Antigravity model, agy's own quota groups (Gemini, Claude and GPT), the percent
left in each window, when it resets in your local time, and your AI credits. With a
Claude model, it shows every signed-in provider's quota; Claude's own limits stay
under Claude Code's `/usage`.

| Provider | Quota shown |
| --- | --- |
| OpenAI / Codex | Native account quota windows, percent used, reset times, plan and credits when reported |
| OpenCode Zen | Go subscription quota windows and resets when entitled; prepaid balance and billed API spend require the billing console |
| Antigravity | Native account quota groups, percent left, reset times, and AI credit balance when reported |
| Grok Build | What `grok usage` prints: plan, percent of the monthly limit used, and the next reset |
| NodeHelix | No separate quota endpoint; prepaid IDR wallet balance and usage are on [nodehelix.io/dashboard/ai](https://nodehelix.io/dashboard/ai) |

`/quota` makes read-only account lookups, never a model call, and always asks the
provider afresh. A provider that cannot be reached says so; the others still show.

Runtime totals cover requests observed by this session's gateway; a new session or
`/reload-plugins` starts a new in-memory view. Claude subscription passthrough is not included in these totals.

## Saving receipts

Set `MULTI_RECEIPTS_FILE` to an existing directory's file path before starting Claude:

```sh
MULTI_RECEIPTS_FILE="$PWD/usage.jsonl" claude
```

In PowerShell:

```powershell
$env:MULTI_RECEIPTS_FILE = Join-Path $PWD "usage.jsonl"
claude
```

The gateway appends one JSON line when a worker invocation or main turn finishes.
Each receipt includes a schema version, unique receipt ID, session and agent IDs,
invocation ID when available, timestamps, outcome, request count, and usage entries
grouped by provider, model, effort, endpoint or native transport, and count source.
Model or effort changes remain separate entries. Native SDK/CLI transports are
identified as `agy` and `grok`; their upstream URLs are not known to Multi.

Receipts contain no prompts, responses, tool arguments, or credentials. File errors
are reported on stderr without failing inference. A normal shutdown drains queued
writes and marks unfinished invocations incomplete. Abrupt process termination can
lose pending records; this is a local accounting aid, not an exactly-once billing
ledger. Use separate files per concurrent session when collecting a fleet.

## Understanding the numbers

`source` distinguishes provider counts, local estimates, mixed counts, and missing
usage information. Failed or cancelled runs can have incomplete usage; zero recorded
tokens does not prove no tokens were consumed. Replaying a saved response does not
add another request's usage. Cache reads and writes remain separate from uncached
input. Reported reasoning tokens are informational and must not be added again to
output totals.

Grok Build reports each turn's own counts. Antigravity differences its native
cumulative counters across continuations. Estimates remain a fallback when native
counts are unavailable. These runtime counts do not establish a monetary charge.

Codex quota comes from its native
[`account/rateLimits/read` interface](https://developers.openai.com/codex/app-server/).
Grok Build quota is what `grok usage` prints, read from the CLI itself.

Zen Go quota comes from `/zen/go/v1/usage` using the same API key as inference.
Go subscription allowance and the prepaid Zen wallet are different account data.
An account without Go entitlement has no Go quota to display; this does not mean
its prepaid balance is zero.

Antigravity quota comes from two read-only native CLI invocations, run at once:
`agy -p /usage --output-format json` and `agy -p /credits --output-format json`.
A window agy has not started yet shows no reset time.
These use the same native login as workers and do not run model inference or send
commands into an active worker. Credits remain credits, with no assumed dollar
conversion. A failed credit lookup does not hide a successful quota lookup.
The third-party `antigravity-auth` package and its separate credential store are
not needed. See Google's [headless CLI documentation](https://antigravity.google/docs/cli/headless/).

Quota percentages and credit balances are not API dollar charges. Account snapshots
include activity outside this session. Changes between snapshots cannot establish
an individual worker's charge, especially when several workers share an account.
