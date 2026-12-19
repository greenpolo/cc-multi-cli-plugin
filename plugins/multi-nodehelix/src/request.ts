import type { MessagesRequest } from '../../multi-core/src/kit/adapter.ts';
import { nativeSpelling } from '../../multi-core/src/kit/adapter.ts';
import { estimateTextTokens } from '../../multi-core/src/kit/direct.ts';
import {
  type NodeHelixMessagesRequest,
  toMessages,
  type UpstreamContentBlock,
  type UpstreamImageBlock,
  type UpstreamTextBlock,
} from './messages.ts';
import { nodeHelixModel } from './models.ts';

function estimateBlockTokens(block: UpstreamContentBlock): number {
  if (block.type === 'text') {
    return estimateTextTokens(block.text);
  }
  if (block.type === 'image') {
    return 4096;
  }
  if (block.type === 'thinking') {
    return estimateTextTokens(block.thinking);
  }
  if (block.type === 'tool_use') {
    return estimateTextTokens(block.name) + estimateTextTokens(JSON.stringify(block.input));
  }
  if (typeof block.content === 'string') {
    return estimateTextTokens(block.content);
  }
  return (block.content ?? []).reduce(
    (sum: number, part: UpstreamTextBlock | UpstreamImageBlock) =>
      sum + (part.type === 'image' ? 4096 : estimateTextTokens(part.text)),
    0,
  );
}

function estimateRequestTokens(request: NodeHelixMessagesRequest): number {
  let total = 8;
  if (typeof request.system === 'string') {
    total += estimateTextTokens(request.system);
  } else if (request.system) {
    total += request.system.reduce((sum, block) => sum + estimateTextTokens(block.text), 0);
  }
  if (request.tools) {
    total += estimateTextTokens(JSON.stringify(request.tools));
  }
  for (const message of request.messages) {
    total += 8;
    if (typeof message.content === 'string') {
      total += estimateTextTokens(message.content);
    } else {
      total += message.content.reduce((sum, block) => sum + estimateBlockTokens(block), 0);
    }
  }
  return total;
}

/** Pure translation keeps repeated prefixes byte-stable; the caller owns credentials. */
export function nodeHelixRequest(request: MessagesRequest) {
  const spelled = nativeSpelling(request.model) ?? '';
  const model = nodeHelixModel(spelled.replace(/^multi\/nodehelix\//, ''));
  if (!model || spelled !== `multi/nodehelix/${model.id}`) {
    throw new Error('Unknown NodeHelix model. See docs/nodehelix.md for supported choices.');
  }
  if (
    request.max_tokens !== undefined &&
    (!Number.isSafeInteger(request.max_tokens) || request.max_tokens < 1)
  ) {
    throw new Error('NodeHelix max_tokens must be a positive integer');
  }
  const body = toMessages(request, model);
  return {
    endpoint: 'messages' as const,
    inputTokens: estimateRequestTokens(body),
    body,
  };
}
