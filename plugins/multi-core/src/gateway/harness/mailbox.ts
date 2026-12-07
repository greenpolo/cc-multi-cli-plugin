import type { TaskNotice } from '../claude-tools/notices.ts';

/**
 * What Claude Code delivers to a running native run, and what the run tells the gateway
 * back about its own waiting.
 *
 * Messages: what a main agent sent a subagent with SendMessage while it worked. Claude
 * Code puts such a message in the subagent's next tool result; for a native run that
 * result answers a display row, so the gateway lifts the message out and posts it here,
 * and the harness hands it to its CLI by the CLI's own means while the run goes on.
 *
 * Notices: Claude Code's `<task-notification>` for a background agent the run started
 * with a call (`OfferedTools.call`). A harness that waits on such an agent takes them.
 *
 * Park: a run whose CLI now waits only on background agents ends Claude Code's reply as
 * a turn's end (`park`), as a Claude main agent ends its turn while its agents work. The
 * run itself goes on; Claude Code's next request, which carries their notices, resumes it.
 *
 * A harness opens each channel for as long as its CLI can still take it; a message or
 * notice posted while it is closed is refused, and the gateway delivers it another way.
 */
export class RunMailbox {
  private receiver: ((text: string) => void) | undefined;
  private noticeReceiver: ((notice: TaskNotice) => boolean) | undefined;
  private opened = false;
  /** Set by the run: ends Claude Code's reply while the run waits; false when it cannot now. */
  parker: (() => boolean) | undefined;
  /** Notices already handed over: a retried request carries them again. */
  private readonly seen = new Set<string>();
  private resumer: (() => void) | undefined;

  /** The harness takes the run's messages from now on. */
  open(receiver: (text: string) => void) {
    this.receiver = receiver;
    this.opened = true;
  }

  /** The run can take no more messages or notices. */
  close() {
    this.receiver = undefined;
    this.noticeReceiver = undefined;
  }

  /** The run's harness can take messages mid-run, whether or not it still does. */
  get supported(): boolean {
    return this.opened;
  }

  /** Hands `text` to the run; false when no harness is taking messages. */
  post(text: string): boolean {
    if (!this.receiver) {
      return false;
    }
    this.receiver(text);
    return true;
  }

  /** The harness takes notices for the agents it started; it answers whether one was its own. */
  openNotices(receiver: (notice: TaskNotice) => boolean) {
    this.noticeReceiver = receiver;
  }

  /**
   * Hands a notice to the run; false when it is not for an agent this run waits on. One
   * it already took (a retried request carries it again) counts as taken, once more.
   */
  notify(notice: TaskNotice): boolean {
    const key = JSON.stringify([notice.taskId, notice.toolUseId, notice.status, notice.result]);
    if (this.seen.has(key)) {
      return true;
    }
    const taken = this.noticeReceiver?.(notice) ?? false;
    if (taken) {
      this.seen.add(key);
    }
    return taken;
  }

  /**
   * The CLI waits only on background agents now: end Claude Code's reply, keep the run.
   * False when the reply cannot end yet (a tool call or a row is still open); ask again.
   */
  park(): boolean {
    return this.parker?.() ?? false;
  }

  /** The harness hears when a request resumed its parked run, to park it again if it still waits. */
  onResume(listener: () => void) {
    this.resumer = listener;
  }

  /** Called by the run when a request takes up its parked step. */
  resumed() {
    this.resumer?.();
  }
}
