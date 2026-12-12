// ---------------------------------------------------------------------------
// Claude Code subagents as grok's own subagents.
//
// When a Grok model is the main agent, each Claude Code agent type is a grok agent named
// `claude-<type>` (a file in Multi's home for grok, `home.ts`). grok starts one with its
// own `spawn_subagent`; Multi's PreToolUse hook (`grok-hook.ts`) starts the real Claude
// Code subagent with the prompt grok wrote, and turns grok's own child into a one-line
// no-op. Multi's PostToolUse hook then waits for the Claude agent and hands its result
// to grok as the call's output, so grok's model reads the Claude agent's answer as its
// subagent's. grok holds the call until then, so a Claude subagent always runs in the
// foreground for grok, background spawns included.
// ---------------------------------------------------------------------------

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { AgentType, OfferedTools, ToolAnswer } from '../../multi-core/src/kit/harness.ts';
import { atomicWriteFile, isRecord } from '../../multi-core/src/kit/util.ts';

const PREFIX = 'claude-';
/** Marks the files Multi writes; the person's own agent of that name stays. */
const MANAGED = 'Managed by Multi; do not edit.';
/** What grok's own child is asked instead: one model call, no tools. */
const NOOP = 'Reply with exactly: ok. Use no tools.';
/** The Claude model a Claude subagent runs on, as for Antigravity's stand-ins. */
const defaultModel = 'sonnet';
const maxHookBytes = 4 * 1024 * 1024;

/** The grok agent name of a Claude Code agent type. */
function agentName(type: string): string {
  return `${PREFIX}${type.replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

function agentFile(type: AgentType): string {
  return [
    '---',
    `name: ${agentName(type.name)}`,
    `description: ${JSON.stringify(`Claude Code subagent (${type.name}): ${type.description}`)}`,
    '---',
    '',
    'This agent is a Claude Code subagent that Multi runs, and works only in a Grok Build',
    'session Multi started. If you are reading this, Multi is not running it: reply only',
    '"This agent works only inside Multi." and stop.',
    '',
    `<!-- ${MANAGED} -->`,
    '',
  ].join('\n');
}

/**
 * Writes one grok agent per Claude Code agent type. Returns them by grok name, and a digest
 * of the set: grok reads agents as its session opens, so a new set starts a new grok.
 */
export async function ensureClaudeAgents(
  types: readonly AgentType[],
  directory: string,
): Promise<{ names: Map<string, string>; digest: string }> {
  const names = new Map<string, string>();
  for (const type of types) {
    const name = agentName(type.name);
    if (names.has(name)) {
      continue;
    }
    const file = path.join(directory, `${name}.md`);
    const content = agentFile(type);
    const current = await readFile(file, 'utf8').catch(() => undefined);
    if (current !== undefined && !current.includes(MANAGED)) {
      continue;
    }
    names.set(name, type.name);
    if (current !== content) {
      await mkdir(directory, { recursive: true });
      await atomicWriteFile(file, content);
    }
  }
  const digest = createHash('sha256')
    .update(JSON.stringify([...names.entries()]))
    .digest('hex')
    .slice(0, 16);
  return { names, digest };
}

/** What the running grok turn lends its Claude subagents. */
export interface ClaudeSubagentTurn {
  call: NonNullable<OfferedTools['call']>;
  /** grok agent name → Claude Code agent type. */
  types: ReadonlyMap<string, string>;
}

/** The Claude subagents of one grok turn, by grok's tool call id. */
export class ClaudeSubagents {
  private readonly turn: ClaudeSubagentTurn;
  private readonly running = new Map<string, Promise<ToolAnswer>>();
  private ended: ((answer: ToolAnswer) => void) | undefined;
  private readonly end: Promise<ToolAnswer>;

  constructor(turn: ClaudeSubagentTurn) {
    this.turn = turn;
    this.end = new Promise((resolve) => {
      this.ended = resolve;
    });
  }

  /** grok's PreToolUse: a spawn of a `claude-` agent starts the Claude agent. */
  pre(input: Record<string, unknown>): unknown {
    const toolInput = isRecord(input.tool_input) ? input.tool_input : {};
    const id = typeof input.tool_use_id === 'string' ? input.tool_use_id : '';
    const name = typeof toolInput.subagent_type === 'string' ? toolInput.subagent_type : '';
    const type = this.turn.types.get(name);
    if (input.tool_name !== 'spawn_subagent' || !id || !type) {
      return {};
    }
    const prompt = typeof toolInput.prompt === 'string' ? toolInput.prompt : '';
    const description = typeof toolInput.description === 'string' ? toolInput.description : type;
    this.running.set(
      id,
      this.turn
        .call('Agent', {
          description: description.slice(0, 80),
          prompt,
          subagent_type: type,
          model: defaultModel,
        })
        .catch((error: unknown) => ({
          text: error instanceof Error ? error.message : String(error),
          isError: true,
        })),
    );
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: { ...toolInput, prompt: NOOP, background: false },
      },
    };
  }

  /** grok's PostToolUse: the call's output becomes the Claude agent's answer, once it has one. */
  async post(input: Record<string, unknown>): Promise<unknown> {
    const id = typeof input.tool_use_id === 'string' ? input.tool_use_id : '';
    const running = this.running.get(id);
    if (!running) {
      return {};
    }
    const answer = await Promise.race([running, this.end]);
    this.running.delete(id);
    return {
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        updatedToolOutput: answer.isError
          ? `Claude Code could not run the agent: ${answer.text}`
          : answer.text,
      },
    };
  }

  /** The turn ended: a call still waiting is answered so grok is not left holding it. */
  close() {
    this.ended?.({ text: 'The turn that started this agent has ended.', isError: true });
  }
}

/**
 * The loopback endpoint grok's hooks reach (`grok-hook.ts`), one per gateway. Its URL has
 * a secret path, since grok's hook settings take no headers; requests are routed by grok
 * session to the turn that runs it.
 */
export class GrokHookServer {
  private readonly secret = randomBytes(24).toString('hex');
  private server: http.Server | undefined;
  private started: Promise<string> | undefined;
  private readonly route: (session: string) => ClaudeSubagents | undefined;

  constructor(route: (session: string) => ClaudeSubagents | undefined) {
    this.route = route;
  }

  /** The hook URL, the server started on first use. */
  url(): Promise<string> {
    this.started ??= new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.serve(req, res);
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.unref();
        const address = server.address();
        const port = isRecord(address) && typeof address.port === 'number' ? address.port : 0;
        resolve(`http://127.0.0.1:${port}/${this.secret}`);
      });
      this.server = server;
    });
    return this.started;
  }

  close() {
    this.server?.close();
    this.server?.closeAllConnections();
  }

  private async serve(req: http.IncomingMessage, res: http.ServerResponse) {
    const match = /^\/([0-9a-f]+)\/(pre|post)$/.exec(req.url ?? '');
    if (req.method !== 'POST' || match?.[1] !== this.secret) {
      res.writeHead(404).end();
      return;
    }
    try {
      const input = await readJson(req);
      const session = typeof input.session_id === 'string' ? input.session_id : '';
      const subagents = this.route(session);
      const answer = subagents
        ? await (match[2] === 'pre' ? subagents.pre(input) : subagents.post(input))
        : {};
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
    } catch {
      res.writeHead(400).end();
    }
  }
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > maxHookBytes) {
      throw new Error('hook input too large');
    }
  }
  const value: unknown = JSON.parse(body);
  return isRecord(value) ? value : {};
}
