/**
 * Messages Claude Code delivers to a running native run: what a main agent sent a
 * subagent with SendMessage while it worked. Claude Code puts such a message in the
 * subagent's next tool result; for a native run that result answers a display row, so
 * the gateway lifts the message out and posts it here, and the harness hands it to its
 * CLI by the CLI's own means while the run goes on.
 *
 * A harness opens the mailbox for as long as its CLI can still take a message, and
 * closes it once the run's outcome is fixed; a message posted while it is closed is
 * refused, and the gateway delivers it as a new turn instead.
 */
export class RunMailbox {
  private receiver: ((text: string) => void) | undefined;
  private opened = false;

  /** The harness takes the run's messages from now on. */
  open(receiver: (text: string) => void) {
    this.receiver = receiver;
    this.opened = true;
  }

  /** The run can take no more messages. */
  close() {
    this.receiver = undefined;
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
}
