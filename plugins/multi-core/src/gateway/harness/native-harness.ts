import type { OfferedTools } from '../claude-tools/offer.ts';
import type { PermissionContext } from '../providers/mode-hook.ts';
import type { Emit, MessagesRequest, MessagesResponse } from '../server/messages.ts';
import type { DoorAccess } from '../server/provider-door.ts';
import type { RunMailbox } from './mailbox.ts';
import type { NativeProgressObserver } from './progress.ts';

/** The gateway contract implemented by provider-owned native harnesses. */
export interface NativeHarness {
  validate(body: MessagesRequest, context?: PermissionContext): number;
  handle(
    body: MessagesRequest,
    scope: string,
    signal: AbortSignal,
    emit?: Emit,
    context?: PermissionContext,
    observe?: NativeProgressObserver,
    /** Claude Code tools this run's CLI may call (`claude-tools/offer.ts`), when any are offered. */
    tools?: OfferedTools,
    /**
     * Messages Claude Code sends the run while it works (`mailbox.ts`). A harness that
     * can hand them to its CLI mid-run opens it; one that cannot leaves it closed.
     */
    mailbox?: RunMailbox,
    /** The provider door, when the provider declares one (`provider-door.ts`). */
    door?: DoorAccess,
  ): Promise<MessagesResponse>;
  /**
   * Answers Claude Code's `/btw` side question (`server/side-question.ts`) from the
   * conversation it carries, outside the scope's native conversation, with no tools: the
   * question and its answer never join that conversation.
   */
  sideQuestion?(body: MessagesRequest, signal: AbortSignal, cwd?: string): Promise<string>;
  /**
   * The scope's last reply as its durable native session record holds it, read
   * without running anything, so a reply's deferred answer survives a restart.
   */
  recordedResponse?(
    scope: string,
    context?: PermissionContext,
  ): Promise<MessagesResponse | undefined>;
}

/** Provider failures expose an HTTP status without coupling core to their classes. */
export function nativeHarnessErrorStatus(error: unknown): number | undefined {
  return statusFrom(error, new Set());
}

function statusFrom(error: unknown, seen: Set<object>): number | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  if (seen.has(error) || seen.size >= 8) {
    return undefined;
  }
  seen.add(error);
  if ('failure' in error) {
    const failure = error.failure;
    if (typeof failure === 'object' && failure !== null && 'status' in failure) {
      return typeof failure.status === 'number' &&
        Number.isInteger(failure.status) &&
        failure.status >= 400 &&
        failure.status <= 599
        ? failure.status
        : undefined;
    }
  }
  return 'cause' in error ? statusFrom(error.cause, seen) : undefined;
}
