// The entry file provider folders import core through (see AGENTS.md).
// What every provider folder may need from core: the adapter contract, Claude's request
// shapes, and the permission readers. Kept light, because Antigravity's permission hook
// loads it in a fresh process on every tool call.

export type { ProviderUsageReader } from '../gateway/mod/provider-usage.ts';
export type { ProviderAdapter } from '../gateway/providers/adapter.ts';
export type { WorkerPermissions } from '../gateway/providers/agent-definitions.ts';
export {
  mergePermissions,
  nativeMode,
  nativeRules,
} from '../gateway/providers/harness-settings.ts';
export type { PermissionContext } from '../gateway/providers/mode-hook.ts';
export { nativeSpelling } from '../gateway/providers/spelling.ts';
export type {
  ContentBlock,
  Effort,
  Emit,
  MessagesRequest,
  MessagesResponse,
  ResponseContentBlock,
  StopReason,
} from '../gateway/server/messages.ts';
