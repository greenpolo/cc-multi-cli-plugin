import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * A running agy turn's inbox: a folder of messages its main agent sent it, one file each.
 * Multi adds to it (`stream.ts`); agy's PreInvocation hook (`inbox-hook.ts`) hands what
 * waits to agy's model before each model call, and the harness takes what the turn ended
 * without reading. Kept free of other imports, as the hook runs on every model call.
 *
 * A message file appears whole (written beside it, then renamed in), and a reader claims
 * each by renaming it away before reading, so no message is read twice or cut short.
 */

const suffix = '.message';
let sequence = 0;

/** Adds `text` to the inbox; messages are taken in the order they were added. */
export async function postToInbox(folder: string, text: string): Promise<void> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  // Time first, so names sort in the order the messages were sent.
  const name = `${Date.now().toString().padStart(15, '0')}-${String(sequence++).padStart(6, '0')}`;
  const partial = path.join(folder, `${name}.partial`);
  await writeFile(partial, text, { mode: 0o600 });
  await rename(partial, path.join(folder, `${name}${suffix}`));
}

/** The messages waiting in the inbox, each claimed so nothing else delivers it. */
export async function takeInbox(folder: string): Promise<string[]> {
  let names: string[];
  try {
    names = (await readdir(folder)).filter((name) => name.endsWith(suffix)).sort();
  } catch {
    // No inbox: nothing waits.
    return [];
  }
  const taken: string[] = [];
  for (const name of names) {
    const text = await claim(path.join(folder, name));
    if (text?.trim()) {
      taken.push(text);
    }
  }
  return taken;
}

async function claim(file: string): Promise<string | undefined> {
  const claimed = `${file}.${process.pid}.${randomUUID()}.taken`;
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(file, claimed);
      break;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      // Claimed by another reader, or (on Windows) held open for a moment by antivirus.
      if (
        code === 'ENOENT' ||
        attempt >= 10 ||
        !['EPERM', 'EBUSY', 'EACCES'].includes(String(code))
      ) {
        return undefined;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  try {
    return await readFile(claimed, 'utf8');
  } finally {
    await rm(claimed, { force: true }).catch(() => {
      // A leftover claimed file is inert: nothing reads it again.
    });
  }
}
