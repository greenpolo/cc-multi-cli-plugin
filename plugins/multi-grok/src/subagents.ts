// ---------------------------------------------------------------------------
// Claude Code subagents as grok's own subagents.
//
// When a Grok model is the main agent, each Claude Code agent type is a grok agent named
// `claude-<type>` (a file in Multi's home for grok, `home.ts`). grok starts one with its
// own `spawn_subagent`; Multi's PreToolUse hook (`grok-hook.ts`) runs the real Claude
// Code subagent with the prompt grok wrote and waits for it. A short answer then refuses
// grok's own child with the answer as the reason (no child call); a longer one turns the
// child into a one-line no-op whose output Multi's PostToolUse hook replaces with the
// answer. Either way grok's model reads the Claude agent's answer as its subagent's
// result. grok waits in the hook, so a Claude subagent always runs in the foreground for
// grok, background spawns included.
//
// Claude Code may run the agent in the background all the same (its answer is then only
// "launched"): Multi waits for Claude Code's `<task-notification>` for it, and while grok
// waits only on such agents, Claude Code's reply ends as a Claude main agent's turn does
// while its agents work (`RunMailbox.park`); the request carrying the notice resumes it.
// ---------------------------------------------------------------------------

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type {
  AgentType,
  OfferedTools,
  RunMailbox,
  TaskNotice,
  ToolAnswer,
} from '../../multi-core/src/kit/harness.ts';
import { atomicWriteFile, isRecord } from '../../multi-core/src/kit/util.ts';

const PREFIX = 'claude-';
/** Marks the files Multi writes; the person's own agent of that name stays. */
const MANAGED = 'Managed by Multi; do not edit.';
/** grok shows its model a refusal's reason cut at about 256 characters (`Error: ` first). */
const maxReason = 240;
/** What grok's own child is asked when the answer is too long for a refusal. */
const NOOP = 'Reply with exactly: ok. Use no tools.';
/** The Claude model a Claude subagent runs on, as for Antigravity's stand-ins. */
const defaultModel = 'sonnet';
const maxHookBytes = 4 * 1024 * 1024;
/** grok's state settles between its calls; parking waits this long for it to stay put. */
const parkDebounceMs = 750;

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
  /** Claude Code's notices of background agents, and the run's park. */
  mailbox?: RunMailbox;
}

/**
 * The agent's report as grok's model should read it: Claude Code's hand-back wrapper (a
 * preamble ending "The report follows:", the report indented below it, and a tools-used
 * note) is addressed to Claude, and would waste a short refusal's room.
 */
function report(text: string): string {
  const bare = text.replace(
    /<tools-used-before-summary>[\s\S]*?<\/tools-used-before-summary>/g,
    '',
  );
  const marker = bare.indexOf('The report follows:');
  if (marker === -1) {
    return bare.trim();
  }
  const lines = bare.slice(marker + 'The report follows:'.length).split(/\r?\n/);
  const indents = lines
    .filter((line) => line.trim())
    .map((line) => /^\s*/.exec(line)?.[0].length ?? 0);
  const indent = indents.length ? Math.min(...indents) : 0;
  return lines
    .map((line) => line.slice(indent))
    .join('\n')
    .trim();
}

function noticeText(notice: TaskNotice): string {
  const status = notice.status === 'completed' ? '' : `[${notice.status}] `;
  return `${status}${notice.result || notice.summary || 'The agent finished.'}`;
}

/** Claude Code started the agent in the background: its id, until its notice comes. */
function launchedAgent(answer: ToolAnswer): string | undefined {
  if (answer.isError || !/launched|in the background/i.test(answer.text)) {
    return undefined;
  }
  return /agentId:\s*([\w-]+)/.exec(answer.text)?.[1];
}

/** The Claude subagents of one grok turn, by grok's tool call id. */
export class ClaudeSubagents {
  private readonly turn: ClaudeSubagentTurn;
  private readonly running = new Map<string, Promise<ToolAnswer>>();
  /** Background agents grok's calls wait on, by Claude Code agent id. */
  private readonly waiting = new Map<string, (answer: ToolAnswer) => void>();
  /** Notices that came before their agent was waited on. */
  private readonly early = new Map<string, ToolAnswer>();
  /** The answers grok's model read, by grok's tool call id, for the call's row. */
  readonly answers = new Map<string, string>();
  private ended: ((answer: ToolAnswer) => void) | undefined;
  private readonly end: Promise<ToolAnswer>;
  private parkTimer: NodeJS.Timeout | undefined;

  constructor(turn: ClaudeSubagentTurn) {
    this.turn = turn;
    this.end = new Promise((resolve) => {
      this.ended = resolve;
    });
    turn.mailbox?.openNotices((notice) => this.notice(notice));
    turn.mailbox?.onResume(() => this.checkPark());
  }

  /** Claude Code's notice of a background agent; true when grok waits on it. */
  private notice(notice: TaskNotice): boolean {
    const answer = { text: noticeText(notice), isError: notice.status === 'failed' };
    const waiter = this.waiting.get(notice.taskId);
    if (waiter) {
      this.waiting.delete(notice.taskId);
      waiter(answer);
      return true;
    }
    if ([...this.running.keys()].length) {
      this.early.set(notice.taskId, answer);
      return true;
    }
    return false;
  }

  /** The agent's answer: Claude Code's, or once it ran in the background, its notice. */
  private async finished(answer: ToolAnswer): Promise<ToolAnswer> {
    const id = launchedAgent(answer);
    if (!id) {
      return answer;
    }
    const early = this.early.get(id);
    if (early) {
      this.early.delete(id);
      return early;
    }
    const notice = new Promise<ToolAnswer>((resolve) => {
      this.waiting.set(id, resolve);
    });
    this.checkPark();
    return notice;
  }

  /**
   * grok waits only on background Claude agents: end Claude Code's reply, as a Claude main
   * agent's turn ends while its agents work. While the reply cannot end yet, ask again.
   */
  private checkPark() {
    clearTimeout(this.parkTimer);
    if (!(this.turn.mailbox && this.waiting.size)) {
      return;
    }
    this.parkTimer = setTimeout(() => {
      if (this.waiting.size && !this.turn.mailbox?.park()) {
        this.checkPark();
      }
    }, parkDebounceMs);
    this.parkTimer.unref();
  }

  /**
   * grok's PreToolUse on a spawn of a `claude-` agent: the Claude agent runs while grok
   * waits. grok shows its model a refusal's reason as `Error: <reason>` cut at about 256
   * characters, and a refusal drops any added context (lab, grok 2.0.15), so:
   * - a short answer refuses grok's own child with the answer as the reason: grok starts
   *   no child, and its model reads the answer as the subagent's result;
   * - a longer one turns grok's child into a one-line no-op, and the PostToolUse hook
   *   replaces that child's output with the whole answer (one short child call).
   */
  async pre(input: Record<string, unknown>): Promise<unknown> {
    const toolInput = isRecord(input.tool_input) ? input.tool_input : {};
    const id = typeof input.tool_use_id === 'string' ? input.tool_use_id : '';
    const name = typeof toolInput.subagent_type === 'string' ? toolInput.subagent_type : '';
    const type = this.turn.types.get(name);
    if (input.tool_name !== 'spawn_subagent' || !id || !type) {
      return {};
    }
    const prompt = typeof toolInput.prompt === 'string' ? toolInput.prompt : '';
    const description = typeof toolInput.description === 'string' ? toolInput.description : type;
    const running = this.turn
      .call('Agent', {
        description: description.slice(0, 80),
        prompt,
        subagent_type: type,
        model: defaultModel,
        run_in_background: false,
      })
      .then((answer) => this.finished(answer))
      .catch((error: unknown) => ({
        text: error instanceof Error ? error.message : String(error),
        isError: true,
      }));
    this.running.set(id, running);
    const answer = await Promise.race([running, this.end]);
    this.running.delete(id);
    const output = answer.isError
      ? `Claude Code could not run the agent: ${answer.text}`
      : report(answer.text);
    this.answers.set(id, output);
    if (output.length <= maxReason) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: output,
        },
      };
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: { ...toolInput, prompt: NOOP, background: false },
      },
    };
  }

  /** grok's PostToolUse after a no-op child: its output becomes the Claude agent's answer. */
  post(input: Record<string, unknown>): unknown {
    const id = typeof input.tool_use_id === 'string' ? input.tool_use_id : '';
    const output = this.answers.get(id);
    if (output === undefined) {
      return {};
    }
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: output } };
  }

  /** The turn ended: a call still waiting is answered so grok is not left holding it. */
  close() {
    clearTimeout(this.parkTimer);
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
      let answer: unknown = {};
      if (subagents) {
        answer = match[2] === 'post' ? subagents.post(input) : await subagents.pre(input);
      }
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
