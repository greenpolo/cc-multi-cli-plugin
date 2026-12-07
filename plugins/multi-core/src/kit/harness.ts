// The entry file provider folders import core through (see AGENTS.md).
// For providers whose own CLI or SDK runs the tools: the shared harness runtime.

export type { TaskNotice } from '../gateway/claude-tools/notices.ts';
export type { AgentType, OfferedTools, ToolAnswer } from '../gateway/claude-tools/offer.ts';
export type { CliTurn } from '../gateway/harness/cli.ts';
export { boundedWait, CliHarness, digest, harnessFailure } from '../gateway/harness/cli.ts';
export { archiveHarnessReply, commitHarnessResponse } from '../gateway/harness/completion.ts';
export type { HarnessEvent, HarnessExchange } from '../gateway/harness/exchange.ts';
export { ExchangeRegistry, replayPersisted } from '../gateway/harness/exchange.ts';
export type { RunMailbox } from '../gateway/harness/mailbox.ts';
export {
  continuation,
  harnessHistoryHash,
  historyRewound,
  interruptedNotice,
  safeText,
  stderrDiagnostics,
  terminalSuffix,
  writeNotices,
} from '../gateway/harness/notices.ts';
export {
  NativeCliError,
  nativeEnvironment,
  promptArgumentLimitBytes,
  promptArgvSafe,
  runNativeCli,
} from '../gateway/harness/process.ts';
export type { NativeActionKind, NativeProgressObserver } from '../gateway/harness/progress.ts';
export { NativeActionTracker } from '../gateway/harness/progress.ts';
export { prepareNativePrompt, withoutClaudeCatalogues } from '../gateway/harness/prompt.ts';
export type { HarnessUsageFields } from '../gateway/harness/response.ts';
export { HarnessModelCalls, HarnessResponse } from '../gateway/harness/response.ts';
export type {
  ContentBlockCheck,
  HarnessSession,
  HarnessSessionBase,
  HarnessTurnLease,
} from '../gateway/harness/session.ts';
export {
  HarnessSessionStore,
  isHash,
  readJson,
  textContentBlock,
} from '../gateway/harness/session.ts';
export { withClaudeSkillFiles } from '../gateway/harness/skills.ts';
export type { DerivedMirror } from '../gateway/mod/display-rows.ts';
export type {
  DoorAccess,
  DoorKey,
  DoorRequest,
  DoorTap,
  ProviderDoorHandler,
} from '../gateway/server/provider-door.ts';
