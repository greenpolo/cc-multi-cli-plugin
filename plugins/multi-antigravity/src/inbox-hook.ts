import { appendFileSync } from 'node:fs'; // STEER-TRACE
import { pathToFileURL } from 'node:url';
import { takeInbox } from './inbox.ts';

/**
 * agy's PreInvocation hook: before each call to agy's model, the messages its main agent
 * sent the running turn join the conversation as user messages (agy's `injectSteps`), so
 * the model reads them at its next tool round, as a Claude subagent would. An agy that
 * Multi did not start has no inbox, and the hook says nothing.
 */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    // agy's input says nothing this hook needs; it is read so agy's write never blocks.
    for await (const _ of process.stdin) {
      // Drained.
    }
    const file = process.env.MULTI_ANTIGRAVITY_INBOX;
    const messages = file ? await takeInbox(file) : [];
    if (process.env.MULTI_STEER_TRACE) {
      appendFileSync(
        process.env.MULTI_STEER_TRACE ?? '',
        `${JSON.stringify({ t: Date.now(), pid: process.pid, at: 'hook', file, taken: messages.length })}\n`,
      );
    } // STEER-TRACE
    if (messages.length) {
      console.log(
        JSON.stringify({ injectSteps: messages.map((userMessage) => ({ userMessage })) }),
      );
    }
  } catch {
    // No message is better than a failed model call; the harness takes what is left.
  }
}
