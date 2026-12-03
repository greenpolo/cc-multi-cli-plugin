import { randomUUID } from 'node:crypto';
import { readFile, rename, rm } from 'node:fs/promises';

/**
 * A running agy turn's inbox: messages its main agent sent it, one JSON string per line.
 * Multi appends to it (`stream.ts`); agy's PreInvocation hook (`inbox-hook.ts`) hands
 * what waits to agy's model before each model call, and the harness takes what the turn
 * ended without reading. Kept free of other imports, as the hook runs on every model call.
 */

/**
 * The messages waiting in an inbox, taken whole: the file is renamed away first, so the
 * hook and the harness never both deliver one, and an append that comes after it starts
 * a new inbox.
 */
export async function takeInbox(file: string): Promise<string[]> {
  const taken = `${file}.${process.pid}.${randomUUID()}`;
  try {
    await rename(file, taken);
  } catch {
    // No inbox, or one held open this instant on Windows: nothing to take now.
    return [];
  }
  try {
    return parseInbox(await readFile(taken, 'utf8'));
  } finally {
    await rm(taken, { force: true }).catch(() => {
      // A leftover taken file is inert: nothing reads it again.
    });
  }
}

function parseInbox(text: string): string[] {
  return text.split('\n').flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line);
      return typeof value === 'string' && value.trim() ? [value] : [];
    } catch {
      return [];
    }
  });
}
