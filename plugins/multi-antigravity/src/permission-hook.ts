import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { antigravityToolDecision } from './permissions.ts';

/**
 * The rules in force for the turn agy is running: Multi rewrites this file before each
 * turn, so the hook follows the turn's mode. A missing or unreadable file throws, and the
 * hook then denies.
 */
/**
 * On Windows a file just renamed into place can be briefly locked (by antivirus, say),
 * so a locked read is retried for a moment before the hook denies.
 */
function readPolicy(file: string): string {
  for (let attempt = 0; ; attempt++) {
    try {
      return readFileSync(file, 'utf8');
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (attempt >= 10 || !['EPERM', 'EBUSY', 'EACCES'].includes(String(code))) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function policy(file: string) {
  const value: unknown = JSON.parse(readPolicy(file));
  const field = (key: string) => {
    const entry = value && typeof value === 'object' ? Reflect.get(value, key) : undefined;
    return typeof entry === 'string' ? entry : undefined;
  };
  const deny = field('deny');
  if (deny === undefined) {
    throw new Error('Invalid Antigravity policy file');
  }
  return {
    deny,
    allow: field('allow'),
    readShell: field('readShell'),
    planWrites: field('planWrites'),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk;
      if (Buffer.byteLength(input) > 1048576) {
        throw new Error('Native permission input exceeds limit');
      }
    }
    const file = process.env.MULTI_ANTIGRAVITY_POLICY;
    // An agy started by an older Multi carries its rules in its environment instead; with
    // neither, this agy was not started by Multi and the hook stays neutral.
    const rules =
      file === undefined
        ? {
            deny: process.env.MULTI_ANTIGRAVITY_DENY,
            allow: process.env.MULTI_ANTIGRAVITY_ALLOW,
            readShell: process.env.MULTI_ANTIGRAVITY_READ_SHELL,
            planWrites: undefined,
          }
        : policy(file);
    const decision = antigravityToolDecision(JSON.parse(input), rules.deny, rules.allow, {
      serializedReadShell: rules.readShell,
      planWrites: rules.planWrites,
    });
    // agy treats even an empty JSON decision as a denial. No stdout is neutral.
    if (decision) {
      console.log(JSON.stringify(decision));
    }
  } catch {
    console.log(
      JSON.stringify({ decision: 'deny', reason: 'Antigravity permission hook failed.' }),
    );
  }
}
