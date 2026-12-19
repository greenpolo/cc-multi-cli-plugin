# NodeHelix

NodeHelix models use direct Anthropic Messages API requests while Claude Code owns tools, permissions, and history.

## Setup

1. Install the core and NodeHelix plugins. See [docs/installation.md](installation.md).
2. Create an API key at [nodehelix.io/dashboard/ai](https://nodehelix.io/dashboard/ai) and set `NODEHELIX_API_KEY` in Claude Code's environment.
3. Start a new session so NodeHelix models and workers load.

Multi reads `NODEHELIX_API_KEY` directly from the environment and stores no NodeHelix credentials on disk. See the [NodeHelix documentation](https://nodehelix.io/docs) for account and wallet details.

## Models

Use `/model multi/nodehelix/<model-id>`. The default picker includes DeepSeek V4.1 Flash,
DeepSeek V4 Pro, GLM 5.4, GLM 5.3 Flash, and Seed 2.0 Code. The table below lists the full
supported tool-capable catalog; other rows require explicit selection via `--models` or
`MULTI_NODEHELIX_MODELS`.

| Model ID | Context window | Max output | Vision | Reasoning |
| --- | --- | --- | --- | --- |
| `deepseek-v4.1-flash` | 1,024,000 | 32,768 | Yes | No |
| `deepseek-v4.1-flash-economy` | 1,024,000 | 32,768 | Yes | No |
| `deepseek-v4-pro` | 1,024,000 | 32,768 | No | Yes |
| `deepseek-v4-flash` | 1,048,576 | 32,768 | No | No |
| `glm-5.4` | 1,024,000 | 32,768 | Yes | Yes |
| `glm-5.3-flash` | 1,024,000 | 32,768 | Yes | No |
| `glm-5.2` | 1,024,000 | 32,768 | No | Yes |
| `seed-2.0-code` | 262,144 | 32,768 | Yes | No |
| `seed-2.1-turbo` | 256,000 | 32,768 | Yes | No |
| `seed-2.0-pro` | 256,000 | 32,768 | Yes | No |

Workers: any agent type runs on one of the NodeHelix rows the session's `/model` picker
shows (the curated defaults unless `--models` selects others) when the Agent call passes
`model: <id>` (for example `model: seed-2.0-code` or the full `multi/nodehelix/deepseek-v4.1-flash`
when another provider offers the same short ID). `/effort` is not applicable to NodeHelix
models; reasoning models use native thinking blocks.

## Execution

Claude Code executes tools and applies its permission mode. Multi adds no reviewer: outside Plan, tools run under Claude's rules alone. Plan refuses actions. Core supplies evaluated verdicts without a model call, so NodeHelix tool calls do not spend Claude quota on a local classifier.

## Caching and continuation

Requests go to `https://nodehelix.io/api/v1/messages` in Anthropic Messages format, preserving `cache_control` markers on system prompts, tools, and conversation blocks. Cache reads, writes, and fresh input are reported separately from upstream usage.

Visible conversation history transfers when switching models. NodeHelix thinking signatures stay scoped to their NodeHelix model and are stripped before reaching Anthropic or other providers. Compaction or a model switch can make the next request cold.

## Billing and limits

NodeHelix bills from a prepaid IDR wallet with no separate quota endpoint; `/quota` directs you to [nodehelix.io/dashboard/ai](https://nodehelix.io/dashboard/ai).

The gateway rejects unknown models, unsupported media, PDF attachments, and structured `output_format` requests. Output limits above a model's catalog maximum are clamped to 32,768 tokens. Token counts for `/v1/messages/count_tokens` are local estimates.
