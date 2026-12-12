// What every native CLI run shares: its environment and its failure type.

/**
 * Credentials of other providers never reach a native CLI. A `drop` entry ending
 * in `_` removes a whole prefix; any other entry removes exactly that name.
 */
export function nativeEnvironment(options: {
  overrides?: NodeJS.ProcessEnv;
  keep?: readonly string[];
  drop?: readonly string[];
  extra?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.overrides,
    ...options.extra,
  };
  const keep = new Set(options.keep ?? []);
  const drop = options.drop ?? [];
  for (const key of Object.keys(environment)) {
    if (!keep.has(key) && drop.some((entry) => matchesEnvironmentName(key, entry))) {
      delete environment[key];
    }
  }
  return environment;
}

function matchesEnvironmentName(key: string, entry: string): boolean {
  return entry.endsWith('_') ? key.startsWith(entry) : key === entry;
}

function redactStderr(value: string): string {
  return value
    .replaceAll(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replaceAll(/([?&](?:api[_-]?key|token|password)=)[^&\s]+/gi, '$1[redacted]');
}

export class NativeCliError extends Error {
  readonly code: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
  /**
   * The operating system's own reason a process could not be created, when it
   * gave one: `ENOENT` for a missing binary, `EAGAIN` for a machine momentarily
   * out of processes. Only that code tells a permanent failure from a transient
   * one.
   */
  readonly systemCode: string | undefined;

  constructor(
    message: string,
    code: string,
    details: {
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
      stderr?: string;
      systemCode?: string;
    } = {},
  ) {
    super(message);
    this.name = 'NativeCliError';
    this.code = code;
    this.exitCode = details.exitCode ?? null;
    this.signal = details.signal ?? null;
    this.stderr = redactStderr(details.stderr ?? '');
    this.systemCode = details.systemCode;
  }
}
