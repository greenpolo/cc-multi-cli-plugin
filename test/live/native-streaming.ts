// Opt-in: a native run reaches Claude Code step by step, as Claude's own turn does.
// Needs an agy login and the Multi mod (loaded here from this checkout with --plugin-dir,
// which starts the gateway in the session). Connecting Antigravity points agy's global
// permission hook at this checkout, as any run of it does. One small Antigravity turn; `--worker` adds a
// Claude turn that hands one small task to an Antigravity worker; `--subagent` adds an
// Antigravity turn whose Gemini starts a Claude subagent through agy's own invoke_subagent
// (writing Multi's stand-in agents into agy's global agents folder), and
// `--subagent-steer` and `--subagent-kill` message or kill one with agy's own tools.
//
// Checks, from Claude Code's own stream as it arrives: every reply but the last ends with
// `tool_use` after its display rows, the last ends with `end_turn`, the text agy writes
// between its actions arrives in its own step (not in one block at the end), and a
// worker's parent receives the worker's last message.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  antigravityDefaultWorkerModel,
  discoverAntigravityModels,
} from '../../plugins/multi-antigravity/src/models.ts';
import {
  executableInvocation,
  resolveExecutable,
} from '../../plugins/multi-core/src/gateway/util/executable.ts';
import { terminateProcessTree } from '../../plugins/multi-core/src/gateway/util/process-tree.ts';
import {
  certificateFiles,
  trustedCertificate,
} from '../../plugins/multi-core/src/launch/certificate.ts';
import { isolatedEnvironment } from './environment.ts';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(
    "Usage: node test/live/native-streaming.ts [--model MODEL] [--worker] [--steer] [--subagent [--long]] [--subagent-steer] [--subagent-kill]\nOne bounded Antigravity turn on the worker default model (its low variant when agy advertises one); --worker adds one Claude turn with an Antigravity worker; --steer adds one Claude turn that starts a slow Antigravity worker in the background and redirects it mid-run with SendMessage; --subagent adds one Antigravity turn whose Gemini starts a Claude subagent through agy's own invoke_subagent (a stand-in), which with --long first waits 11 minutes (past agy's 10-minute limit on a silent model call); --subagent-steer has Gemini redirect a running Claude subagent with send_message; --subagent-kill has Gemini kill one with manage_subagents. Keeps temporary evidence; no global settings changes.",
  );
  process.exit(0);
}
const modelOption = args.includes('--model') ? args[args.indexOf('--model') + 1] : undefined;
const withWorker = args.includes('--worker');
const withSteer = args.includes('--steer');
const withSubagent = args.includes('--subagent');
const longSubagent = args.includes('--long');
const withSubagentSteer = args.includes('--subagent-steer');
const withSubagentKill = args.includes('--subagent-kill');

const models = await discoverAntigravityModels();
const defaultId = antigravityDefaultWorkerModel(models.map(({ id }) => id));
const lowId = defaultId && `${defaultId.replace(/-(low|medium|high|xhigh|max)$/, '')}-low`;
const id = modelOption ?? (models.some((model) => model.id === lowId) ? lowId : defaultId);
assert(id, 'agy advertises no Gemini model to default to; pass --model');
const model = id.startsWith('multi/antigravity/') ? id : `multi/antigravity/${id}`;
assert(
  models.some((candidate) => candidate.model === model),
  `Model is not advertised by agy: ${id}`,
);

const root = fileURLToPath(new URL('../..', import.meta.url));
const claudePath = resolveExecutable('claude');
const invoke = (args: string[]) => executableInvocation(claudePath, args);
const cwd = await mkdtemp(path.join(os.tmpdir(), 'native-streaming-'));
await writeFile(path.join(cwd, 'notes.txt'), 'alpha\nbeta\ngamma\n');
await writeFile(path.join(cwd, 'more.txt'), 'delta\n');
// As sessions do once an earlier session installed the front door's certificate.
const trustFile = certificateFiles().trust;
const settingsFile = path.join(cwd, 'settings.json');
await writeFile(
  settingsFile,
  JSON.stringify(
    (await trustedCertificate(await readFile(trustFile, 'utf8').catch(() => undefined)))
      ? { env: { NODE_EXTRA_CA_CERTS: trustFile } }
      : {},
  ),
  { mode: 0o600 },
);
console.log(`Model: ${model}\nArtifacts: ${cwd}`);

type Line = { at: number; value: Record<string, unknown> };

/** Runs Claude Code on this checkout's mod and keeps each stdout line with its arrival time. */
async function claude(
  name: string,
  prompt: string,
  mainModel: string,
  tools: string,
  limitMs = 300000,
) {
  const lines: Line[] = [];
  let pending = '';
  let diagnostics = '';
  const started = Date.now();
  const invocation = invoke([
    '-p',
    prompt,
    '--model',
    mainModel,
    '--permission-mode',
    'bypassPermissions',
    '--tools',
    tools,
    '--strict-mcp-config',
    '--setting-sources',
    '',
    '--settings',
    settingsFile,
    '--plugin-dir',
    root,
    '--disable-slash-commands',
    '--no-session-persistence',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
  ]);
  const child = spawn(invocation.command, invocation.args, {
    ...invocation.options,
    cwd,
    detached: process.platform !== 'win32',
    env: isolatedEnvironment({
      // A print run the mod serves.
      MULTI_SERVE: '1',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      NODE_USE_SYSTEM_CA: '1',
      USERPROFILE: process.env.USERPROFILE,
      HOME: process.env.HOME,
      MULTI_ENABLED_PROVIDERS: 'antigravity',
      // The Antigravity adapter connects only where this is set.
      MULTI_ANTIGRAVITY: '1',
      CLAUDE_CODE_MAX_TURNS: '12',
      // A print run otherwise stops background agents 10 minutes after its last turn.
      CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8');
    const parts = pending.split('\n');
    pending = parts.pop() ?? '';
    for (const part of parts) {
      try {
        lines.push({ at: Date.now() - started, value: JSON.parse(part) });
      } catch {
        // Not a stream-json line.
      }
    }
  });
  child.stderr.on('data', (chunk) => {
    diagnostics += chunk;
  });
  const timer = setTimeout(() => {
    if (child.pid) {
      terminateProcessTree(child.pid, { platform: process.platform });
    }
  }, limitMs);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  }).finally(() => clearTimeout(timer));
  await writeFile(
    path.join(cwd, `${name}.jsonl`),
    lines.map((line) => JSON.stringify(line)).join('\n'),
  );
  await writeFile(path.join(cwd, `${name}.stderr.txt`), diagnostics);
  assert.equal(code, 0, `${name}: Claude exited ${code}; see ${cwd}`);
  return lines;
}

type Reply = {
  start: number;
  stop?: number;
  stopReason?: string;
  text: string;
  firstText?: number;
  rows: string[];
};

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};

/** Folds one main-loop stream event into the replies so far. */
function fold(result: Reply[], at: number, event: Record<string, unknown>) {
  const current = result.at(-1);
  const block = record(event.content_block);
  const delta = record(event.delta);
  if (event.type === 'message_start') {
    result.push({ start: at, text: '', rows: [] });
  } else if (!current) {
    return;
  } else if (event.type === 'content_block_start' && block.type === 'tool_use') {
    current.rows.push(String(block.name));
  } else if (event.type === 'content_block_delta' && delta.type === 'text_delta') {
    current.text += String(delta.text);
    current.firstText ??= at;
  } else if (event.type === 'message_delta') {
    current.stopReason = String(delta.stop_reason);
  } else if (event.type === 'message_stop') {
    current.stop = at;
  }
}

/** The main loop's API replies, from the partial-message stream. */
function replies(lines: Line[]): Reply[] {
  const result: Reply[] = [];
  for (const { at, value } of lines) {
    if (value.type === 'stream_event' && !value.parent_tool_use_id) {
      fold(result, at, record(value.event));
    }
  }
  return result;
}

const lines = await claude(
  'main',
  [
    'Do these steps in order, one at a time, and write the sentences as plain text:',
    '1. Write one short sentence saying you will read notes.txt.',
    '2. Read notes.txt.',
    '3. Write one short sentence saying what its first line is and that you will now list the folder.',
    '4. List the files in the current folder.',
    '5. Reply with one final line: "DONE <number of files>".',
  ].join('\n'),
  model,
  'Read,Glob,Grep,Bash',
);
const steps = replies(lines);
const timeline = steps
  .map(
    (step, index) =>
      `#${index} start ${step.start} ms, text at ${step.firstText ?? '-'} ms, rows [${step.rows.join(', ')}], ${step.stopReason} at ${step.stop} ms: ${JSON.stringify(step.text.slice(0, 80))}`,
  )
  .join('\n');
console.log(timeline);
await writeFile(path.join(cwd, 'timeline.txt'), timeline);

const last = steps.at(-1);
assert(last && steps.length >= 2, `expected several steps; see ${cwd}`);
assert.equal(last.stopReason, 'end_turn', 'the last step does not end the turn');
assert.equal(last.rows.length, 0, 'the last step carries rows');
for (const step of steps.slice(0, -1)) {
  assert.equal(step.stopReason, 'tool_use', 'a step before the last does not end on its rows');
  assert(
    step.rows.length && step.rows.every((row) => row.startsWith('mcp__multi-core__')),
    `a step before the last has no display rows: ${step.rows.join(', ')}`,
  );
}
const middle = steps.slice(1, -1).filter((step) => step.text.trim());
assert(
  middle.length,
  'no text arrived between two actions: agy either wrote none or it was held to the end',
);
assert.match(last.text, /DONE\s+\d+/, 'the final line is missing from the last step');
console.log(
  `PASS: ${steps.length} steps; text between actions arrived ${middle.length} time(s) before the run ended.`,
);

if (withWorker) {
  const marker = `STREAMING_WORKER_${Date.now()}`;
  // A worker names the model without its effort; the effort is the Agent call's own.
  const base = id.replace(/-(low|medium|high|xhigh|max)$/, '');
  const workerLines = await claude(
    'worker',
    `Use the general-purpose agent type with model ${base} and effort low, in the foreground (not in the background), to read notes.txt and then answer with exactly "${marker} <its first line>". Then reply with the agent's answer and nothing else.`,
    'sonnet',
    'Agent,Read,Glob,Grep,Bash',
  );
  // The turn's last result: a backgrounded worker's answer arrives in a later turn.
  const results = workerLines.filter((line) => line.value.type === 'result');
  assert.match(
    String(results.at(-1)?.value.result ?? ''),
    new RegExp(`${marker} alpha`),
    'the worker answer did not reach its parent',
  );
  console.log('PASS: the worker handed its last message to its parent.');
}

if (withSteer) {
  const marker = `STEERED_${Date.now()}`;
  const base = id.replace(/-(low|medium|high|xhigh|max)$/, '');
  const wait = 'node -e "setTimeout(() => {}, 8000)"';
  const steerLines = await claude(
    'steer',
    [
      `1. Use the Agent tool once, in the background (run_in_background true), with the general-purpose agent type, model ${base} and effort low, and this exact prompt: "Run the shell command \`${wait}\` five times, one at a time, each as its own separate command, waiting for each to finish before the next. Do not combine them. Then reply with DONE and how many you ran. If you receive a new instruction while working, follow it at once."`,
      `2. Right after it starts, use SendMessage to send that agent exactly: "Change of plan: run no more commands. Reply with exactly ${marker} followed by how many commands you had run."`,
      "3. Wait for the agent's result, then reply with its answer and nothing else.",
    ].join('\n'),
    'sonnet',
    'Agent,SendMessage,Read,Glob,Grep,Bash',
    600000,
  );
  const sent = steerLines.some((line) =>
    JSON.stringify(line.value).includes('"name":"SendMessage"'),
  );
  assert(sent, `the main agent never called SendMessage; see ${cwd}`);
  // The worker's own last message, as its parent received it.
  const answer = steerLines
    .filter((line) => line.value.type === 'result')
    .map((line) => String(line.value.result ?? ''))
    .join('\n');
  const steered = new RegExp(`${marker}\\D*(\\d+)`).exec(answer);
  assert(steered, `the worker never followed the message; see ${cwd}`);
  const ran = Number(steered[1]);
  assert(ran < 5, `the worker ran all ${ran} commands: the message reached it only after its run`);
  console.log(`PASS: the main agent's message reached the running worker after ${ran} command(s).`);
}

/** The Claude Code tool uses in the main loop's replies, by name. */
function toolUses(lines: Line[], name: string): Record<string, unknown>[] {
  return lines.flatMap(({ value }) => {
    if (value.type !== 'assistant' || value.parent_tool_use_id) {
      return [];
    }
    const content = record(value.message).content;
    return (Array.isArray(content) ? content : [])
      .map(record)
      .filter((block) => block.type === 'tool_use' && block.name === name)
      .map((block) => record(block.input));
  });
}

/** The models that wrote a subagent's replies. */
function subagentModels(lines: Line[]): string[] {
  return [
    ...new Set(
      lines.flatMap(({ value }) =>
        value.type === 'assistant' && typeof value.parent_tool_use_id === 'string'
          ? [String(record(value.message).model)]
          : [],
      ),
    ),
  ];
}

const subagentTools = 'Agent,SendMessage,TaskStop,Read,Glob,Grep,Bash';

if (withSubagent) {
  const marker = `CLAUDE_SUBAGENT_${Date.now()}`;
  // Past agy's 10-minute limit on a silent model call: the held call must stay open.
  const wait = longSubagent
    ? 'first run this exact Bash command twice, one after the other, each in the foreground with a timeout of 400000 ms: `node -e "setTimeout(() => {}, 330000)"` (each prints nothing and takes 5.5 minutes; wait for each, 11 minutes in all), then '
    : '';
  const subagentLines = await claude(
    'subagent',
    `First write one short sentence saying what you are about to do. Then use your invoke_subagent tool once, with the subagent type claude-general-purpose and Model flash_lite, to ${wait}read notes.txt and answer with exactly "${marker} <its first line>". Do not read the file yourself. Wait for the subagent to report back, then reply with its answer and nothing else.`,
    model,
    subagentTools,
    longSubagent ? 1200000 : undefined,
  );
  const mainReplies = replies(subagentLines);
  const [started] = toolUses(subagentLines, 'Agent');
  assert(started, `agy's stand-in started no Claude Code agent; see ${cwd}`);
  assert.equal(started.run_in_background, true, 'the Claude agent did not run in the background');
  assert.equal(started.subagent_type, 'general-purpose', 'the stand-in named another agent type');
  const turnEnds = mainReplies.filter((reply) => reply.stopReason === 'end_turn').length;
  console.log(
    `Agent ${JSON.stringify(started.model)}; ${turnEnds} turn end(s) in ${mainReplies.length} replies.`,
  );
  assert(turnEnds >= 2, `the run never waited as a turn's end while the agent worked; see ${cwd}`);
  if (longSubagent) {
    // The wake that brings the answer comes after agy's 10-minute limit on a silent call.
    const parked = mainReplies.find((reply) => reply.stopReason === 'end_turn');
    const waited = (mainReplies.at(-1)?.start ?? 0) - (parked?.stop ?? 0);
    console.log(`The stand-in's call was held ${Math.round(waited / 1000)} s.`);
    assert(waited > 600000, `the run waited only ${waited} ms; see ${cwd}`);
  }
  const models = subagentModels(subagentLines);
  assert(
    models.some((name) => /claude|haiku|sonnet|opus/i.test(name)),
    `no Claude model answered as the subagent: ${models.join(', ') || 'no subagent replies'}`,
  );
  assert.equal(mainReplies.at(-1)?.stopReason, 'end_turn', 'the last step does not end the turn');
  const results = subagentLines.filter((line) => line.value.type === 'result');
  assert.match(
    String(results.at(-1)?.value.result ?? ''),
    new RegExp(`${marker} alpha`),
    "the Claude subagent's answer did not reach Gemini",
  );
  console.log(
    `PASS: Gemini started a Claude subagent (${models.join(', ')}) with invoke_subagent and got its answer back.`,
  );
}

if (withSubagentSteer) {
  const marker = `STEERED_STAND_IN_${Date.now()}`;
  const wait = 'node -e "setTimeout(() => {}, 8000)"';
  const steerLines = await claude(
    'subagent-steer',
    [
      `1. Use invoke_subagent once with the subagent type claude-general-purpose, Model flash_lite, and this exact prompt: "Run the shell command \`${wait}\` five times, one at a time, each as its own separate command, waiting for each to finish before the next. Then reply with DONE and how many you ran. If you receive a new instruction while working, follow it at once."`,
      `2. Right after it starts, use send_message to send that subagent exactly: "Change of plan: run no more commands. Reply with exactly ${marker} followed by how many commands you had run."`,
      '3. Wait for the subagent to report back, then reply with its answer and nothing else.',
    ].join('\n'),
    model,
    subagentTools,
    600000,
  );
  assert(
    toolUses(steerLines, 'SendMessage').length,
    `no SendMessage reached Claude Code; see ${cwd}`,
  );
  const answer = steerLines
    .filter((line) => line.value.type === 'result')
    .map((line) => String(line.value.result ?? ''))
    .join('\n');
  const steered = new RegExp(`${marker}\\D*(\\d+)`).exec(answer);
  assert(steered, `the Claude subagent never followed Gemini's message; see ${cwd}`);
  assert(Number(steered[1]) < 5, 'the message reached the subagent only after its run');
  console.log(`PASS: Gemini's message reached the Claude subagent after ${steered[1]} command(s).`);
}

if (withSubagentKill) {
  const wait = 'node -e "setTimeout(() => {}, 120000)"';
  const killLines = await claude(
    'subagent-kill',
    [
      `1. Use invoke_subagent once with the subagent type claude-general-purpose, Model flash_lite, and this exact prompt: "Run the shell command \`${wait}\` and then reply DONE."`,
      '2. Right after it starts, use manage_subagents to kill that subagent.',
      '3. Then reply with exactly KILLED and nothing else.',
    ].join('\n'),
    model,
    subagentTools,
    600000,
  );
  const [started] = toolUses(killLines, 'Agent');
  assert(started, `agy's stand-in started no Claude Code agent; see ${cwd}`);
  assert(toolUses(killLines, 'TaskStop').length, `Gemini's kill sent no TaskStop; see ${cwd}`);
  console.log("PASS: Gemini's kill stopped the Claude subagent with TaskStop.");
}
console.log(
  `Claude ${spawnSync(invoke(['--version']).command, invoke(['--version']).args, { encoding: 'utf8' }).stdout.trim()}, Node ${process.version}`,
);
