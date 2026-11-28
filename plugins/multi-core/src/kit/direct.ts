// The entry file provider folders import core through (see AGENTS.md).
// For providers whose models Claude Code drives directly (Claude Code runs the tools).

export type { NormalizedConversationItem } from '../gateway/direct/conversation.ts';
export { normalizeConversation, textContent } from '../gateway/direct/conversation.ts';
export { isAnthropicAdvisorTool, isDirectToolAvailable } from '../gateway/direct/direct-tools.ts';
export type { PreparedRequest, ProviderRequestInput } from '../gateway/direct/request.ts';
export { ProviderAuthError } from '../gateway/direct/request.ts';
export type { ResponsesInputContent, ResponsesRequest } from '../gateway/direct/responses.ts';
export {
  fromResponses,
  OPENAI_SIGNATURE_PREFIX,
  prefixSafeLength,
  readSse,
  toResponses,
} from '../gateway/direct/responses.ts';
export { estimateInputTokens, estimateTextTokens } from '../gateway/direct/tokens.ts';
export { callId, originalToolNames, toolName } from '../gateway/direct/tools.ts';
export type { RememberWorkerModel } from '../gateway/providers/worker-models.ts';
export { stripWorkerModel } from '../gateway/providers/worker-models.ts';
