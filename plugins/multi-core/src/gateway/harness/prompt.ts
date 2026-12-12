import { estimateTextTokens } from '../direct/tokens.ts';
import type { ContentBlock, MessagesRequest, RequestMessage } from '../server/messages.ts';

type PromptOptions = {
  /** The subject of every error message, for example `Grok`. */
  provider: string;
  preamble: string;
  stripCatalogues?: boolean;
  /** Keeps the agent types: the CLI is offered Claude Code's Agent tool. */
  keepAgentTypes?: boolean;
  dropEmptyTurns?: boolean;
};

/**
 * Claude's system reminders carry two different kinds of block, and only one of
 * them is noise here. The catalogues — its deferred tools, MCP servers, skills and
 * subagent types — describe capabilities a native harness cannot call. Measured on
 * a live session they were 72,704 characters of a 95,852-character prompt whose
 * real message was 841, and they are dropped.
 *
 * Everything else is an instruction addressed to whoever answers the turn: the
 * project's CLAUDE.md and the user's own, Auto Mode notices, hook output and
 * recalled memories. A native CLI reads the repository's AGENTS.md for itself and
 * reaches none of the rest, so those blocks are forwarded. The filter names the
 * catalogues and keeps what it does not recognise: a renamed catalogue costs
 * tokens, while a renamed instruction block would cost the worker the rules it is
 * meant to follow.
 */
const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const AGENT_TYPES = /Available agent types for the Agent tool/i;
const CATALOGUES: readonly RegExp[] = [
  /The following deferred tools are now available/i,
  /The following skills are available for use with the Skill tool/i,
  AGENT_TYPES,
  /#+ MCP Server Instructions/,
];

/**
 * The forwarded prompt: catalogues out, instructions in. A CLI offered Claude Code's
 * Agent tool keeps the agent types, which that tool's description refers to.
 */
function withoutClaudeCatalogues(text: string, keepAgentTypes = false): string {
  return text.replace(SYSTEM_REMINDER, (block) =>
    CATALOGUES.some(
      (catalogue) => !(keepAgentTypes && catalogue === AGENT_TYPES) && catalogue.test(block),
    )
      ? ''
      : block,
  );
}

function blockText(block: ContentBlock, role: string, options: PromptOptions): string {
  if (block.type === 'text' && typeof block.text === 'string') {
    return options.stripCatalogues
      ? withoutClaudeCatalogues(block.text, options.keepAgentTypes)
      : block.text;
  }
  if (block.type === 'tool_use') {
    return toolUseText(block, role, options);
  }
  if (block.type === 'tool_result') {
    return toolResultText(block, role, options);
  }
  if (block.type === 'thinking' || block.type === 'redacted_thinking') {
    // Another provider's reasoning cannot be replayed into a CLI; the visible text carries on.
    return '';
  }
  // A CLI prompt is text, so an image or document is named rather than refusing the run.
  return `[${block.type} omitted: ${options.provider} receives the conversation as text]`;
}

function toolUseText(block: ContentBlock, role: string, options: PromptOptions): string {
  if (role !== 'assistant' || typeof block.id !== 'string' || typeof block.name !== 'string') {
    throw new Error(`${options.provider} CLI requires assistant tool_use blocks`);
  }
  return `[tool use ${block.name}] ${JSON.stringify(block.input ?? {})}`;
}

function toolResultText(block: ContentBlock, role: string, options: PromptOptions): string {
  if (role !== 'user' || typeof block.tool_use_id !== 'string' || block.content === undefined) {
    throw new Error(`${options.provider} CLI requires tool_result content`);
  }
  const text = contentText(block.content, options, 'tool_result');
  return `[tool result ${block.tool_use_id}] ${text}`;
}

function contentText(content: unknown, options: PromptOptions, role = 'user'): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (!block || typeof block !== 'object' || Array.isArray(block)) {
          throw new Error(`${options.provider} CLI requires valid content blocks`);
        }
        return blockText(block as ContentBlock, role, options);
      })
      .join('');
  }
  if (content === undefined) {
    return '';
  }
  throw new Error(`${options.provider} CLI requires string or array content`);
}

function messageText(message: RequestMessage, options: PromptOptions): string {
  if (!['user', 'assistant', 'system'].includes(message.role)) {
    throw new Error(`${options.provider} CLI does not support ${message.role} messages`);
  }
  const content = contentText(message.content, options, message.role);
  if (options.dropEmptyTurns && !content.trim()) {
    // A turn that carried nothing but catalogues has no content left to forward.
    return '';
  }
  return `${message.role}: ${content}`;
}

/**
 * Convert Messages context into one authenticated native prompt: a fixed preamble
 * plus the conversation text. A native CLI applies its own system prompt and reads
 * the repository's AGENTS.md itself, so Claude's `system` is never forwarded, and
 * native tools stay in the CLI.
 */
export function prepareNativePrompt(
  body: MessagesRequest,
  options: PromptOptions,
): { prompt: string; inputTokens: number } {
  validateNativeMessages(body, options.provider);
  const turns = (body.messages ?? []).map((message) => messageText(message, options));
  const conversation = (options.dropEmptyTurns ? turns.filter(Boolean) : turns).join('\n');
  if (options.dropEmptyTurns && !conversation) {
    throw new Error(`${options.provider} requires a conversation with content`);
  }
  const prompt = [options.preamble, conversation].filter(Boolean).join('\n\n');
  return { prompt, inputTokens: estimateTextTokens(prompt) };
}

function validateNativeMessages(body: MessagesRequest, provider: string): void {
  if (!Array.isArray(body.messages) || !body.messages.length) {
    throw new Error(`${provider} requires a conversation`);
  }
  if (
    body.messages.some(
      (message) =>
        !message ||
        typeof message !== 'object' ||
        !['user', 'assistant', 'system'].includes(message.role) ||
        (typeof message.content !== 'string' && !Array.isArray(message.content)),
    )
  ) {
    throw new Error(`${provider} requires valid conversation messages`);
  }
  // Output schemas, forced tool choice and stop sequences have no CLI form; the run goes
  // ahead with the CLI's own automatic tools rather than being refused.
  if (
    body.thinking !== undefined &&
    (!body.thinking ||
      typeof body.thinking !== 'object' ||
      !['enabled', 'disabled', 'adaptive'].includes(body.thinking.type) ||
      (body.thinking.budget_tokens !== undefined &&
        (!Number.isSafeInteger(body.thinking.budget_tokens) || body.thinking.budget_tokens < 0)))
  ) {
    throw new Error(`${provider} requires a valid thinking configuration`);
  }
}

/**
 * The instructions the user typed after `/compact`, which Claude Code puts at the end of its
 * summary request under "Additional Instructions:". agy's own `/compact` takes them too.
 */
export function compactInstructions(body: MessagesRequest): string {
  const last = body.messages?.at(-1);
  const content = last?.role === 'user' ? last.content : undefined;
  const text =
    typeof content === 'string'
      ? content
      : (content ?? [])
          .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
          .join('\n');
  const marker = text.lastIndexOf('Additional Instructions:');
  if (marker === -1) {
    return '';
  }
  const rest = text.slice(marker + 'Additional Instructions:'.length);
  const end = rest.search(/\n\s*\n(?:For this reply only|Keep this part)/);
  return (end === -1 ? rest : rest.slice(0, end)).trim().slice(0, 4000);
}
