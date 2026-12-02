import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { antigravityToolDecision } from './permissions.ts';

/**
 * The rules in force for the turn agy is running: Multi rewrites this file before each
 * turn, so the hook follows the turn's mode. A missing or unreadable file throws, and the
 * hook then denies.
 */
function policy(file: string) {
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
  const field = (key: string) => {
    const entry = value && typeof value === 'object' ? Reflect.get(value, key) : undefined;
    return typeof entry === 'string' ? entry : undefined;
  };
  const deny = field('deny');
  if (deny === undefined) {
    throw new Error('Invalid Antigravity policy file');
  }
  return { deny, allow: field('allow'), readShell: field('readShell') };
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
    // Without a policy file this agy was not started by Multi: the hook stays neutral.
    const rules = file === undefined ? undefined : policy(file);
    const decision = antigravityToolDecision(JSON.parse(input), rules?.deny, rules?.allow, {
      serializedReadShell: rules?.readShell,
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
