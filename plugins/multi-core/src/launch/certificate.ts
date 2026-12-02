// The front door's installed certificate (gateway/server/front-door.ts): one per installation,
// made by the first session that can use the front door and trusted by Claude Code through
// the `NODE_EXTRA_CA_CERTS` its user settings name. Claude reads that variable once, at its
// own start, before any mod runs, so a gateway can be its proxy only with a certificate that
// Claude already trusted when it started.
//
// A renewal keeps the previous certificate in the trust file until it expires: a session that
// started before the renewal trusts only that one, and its gateway keeps serving it.

import { X509Certificate } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { FRONT_DOOR_HOST } from '../gateway/server/front-door.ts';
import { type ServerCertificate, selfSignedCertificate } from '../gateway/server/self-signed.ts';
import { atomicWriteFile } from '../gateway/util/atomic-write.ts';
import { installationDirectory } from '../install/installation.ts';

/** How long an installed certificate lasts; a session makes a new one when it nears its end. */
const VALID_DAYS = 397;
const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;
/** The least time a session may still use it: a session that outlives it loses its proxy. */
const SERVE_BEFORE_MS = 24 * 60 * 60 * 1000;

export function certificateFiles(directory = installationDirectory()) {
  const folder = path.join(directory, 'front-door');
  return {
    folder,
    /** The current certificate and key, and the previous pair while it is still trusted. */
    pairs: path.join(folder, 'certificates.json'),
    /** Where releases before 0.5 kept the one pair. */
    cert: path.join(folder, 'cert.pem'),
    key: path.join(folder, 'key.pem'),
    trust: path.join(folder, 'trust.pem'),
  };
}

interface Pairs {
  current: ServerCertificate;
  previous?: ServerCertificate;
}

async function optional(file: string | undefined): Promise<string | undefined> {
  if (!file) {
    return undefined;
  }
  try {
    return await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

function remainingMs(cert: string): number {
  try {
    return new X509Certificate(cert).validToDate.getTime() - Date.now();
  } catch {
    return 0;
  }
}

const isPair = (value: unknown): value is ServerCertificate =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as ServerCertificate).cert === 'string' &&
  typeof (value as ServerCertificate).key === 'string';

async function readPairs(directory: string): Promise<Pairs | undefined> {
  const files = certificateFiles(directory);
  try {
    const value: unknown = JSON.parse((await optional(files.pairs)) ?? '');
    const { current, previous } = value as { current?: unknown; previous?: unknown };
    if (isPair(current)) {
      return isPair(previous) ? { current, previous } : { current };
    }
  } catch {
    // No pairs file yet: an earlier release's single pair, or none.
  }
  const [cert, key] = await Promise.all([optional(files.cert), optional(files.key)]);
  return cert && key ? { current: { cert, key } } : undefined;
}

/**
 * The installed certificate this session's Claude trusts: the first pair, current or
 * previous, that the trust file Claude read at its start (`trusted`, its contents) holds and
 * that has a day left.
 */
export async function trustedCertificate(
  trusted: string | undefined,
  directory = installationDirectory(),
): Promise<ServerCertificate | undefined> {
  const pairs = await readPairs(directory);
  return [pairs?.current, pairs?.previous].find(
    (pair): pair is ServerCertificate =>
      pair !== undefined &&
      remainingMs(pair.cert) >= SERVE_BEFORE_MS &&
      (trusted?.includes(pair.cert.trim()) ?? false),
  );
}

/** What the trust file `NODE_EXTRA_CA_CERTS` names holds now, read before any renewal. */
export function trustedNow(trustFile: string | undefined): Promise<string | undefined> {
  return optional(trustFile);
}

/**
 * Keep the installed certificate, or make one when there is none or it nears its end, and
 * write the trust file: the user's own extra certificates (`extraCerts`, the file they had
 * named), then the current certificate and the previous one while it lasts. Returns the trust
 * file for Claude's settings to name.
 */
export async function installCertificate(
  extraCerts: string | undefined,
  directory = installationDirectory(),
): Promise<string> {
  const files = certificateFiles(directory);
  await mkdir(files.folder, { recursive: true, mode: 0o700 });
  let pairs = await readPairs(directory);
  if (!pairs || remainingMs(pairs.current.cert) < RENEW_BEFORE_MS) {
    const made = selfSignedCertificate(FRONT_DOOR_HOST, new Date(), VALID_DAYS);
    pairs = { current: made, ...(pairs ? { previous: pairs.current } : {}) };
  }
  if (pairs.previous && remainingMs(pairs.previous.cert) <= 0) {
    pairs = { current: pairs.current };
  }
  await atomicWriteFile(files.pairs, JSON.stringify(pairs), {
    mode: 0o600,
    platform: process.platform,
  });
  const extra = extraCerts ? (await optional(extraCerts))?.trimEnd() : undefined;
  if (extraCerts && extra === undefined) {
    throw new Error(`Cannot read the certificates NODE_EXTRA_CA_CERTS names (${extraCerts}).`);
  }
  const ours = [pairs.current.cert, pairs.previous?.cert].filter(
    (cert): cert is string => cert !== undefined,
  );
  const trust = [extra, ...ours.map((cert) => cert.trimEnd())].filter(Boolean).join('\n');
  await atomicWriteFile(files.trust, `${trust}\n`, { mode: 0o600, platform: process.platform });
  return files.trust;
}
