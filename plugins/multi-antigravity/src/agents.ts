import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from '../../multi-core/src/kit/util.ts';
import { type AntigravityPathOptions, antigravityConfigDirectory } from './hooks.ts';

/**
 * An agy agent that lists no `tools` gets a small read-only set, `"*"` is refused, and the
 * `init` event's toolset names tools agy will not accept here (browser actions, MCP). This
 * is every agy 1.5.19 default tool a custom agent may name, so it matches a plain run;
 * Claude's rules still limit it through the permission hook. agy refuses an agent naming
 * a tool it no longer has before any model call, so a rename fails loudly and safely.
 */
const ANTIGRAVITY_AGENT_TOOLS = [
  'ask_custom_permission',
  'ask_permission',
  'ask_question',
  'command_status',
  'define_subagent',
  'find_by_name',
  'finish',
  'generate_image',
  'grep_search',
  'invoke_subagent',
  'list_dir',
  'list_plugin_accounts',
  'manage_subagents',
  'manage_task',
  'multi_replace_file_content',
  'notebook_edit',
  'read_url_content',
  'replace_file_content',
  'run_command',
  'run_workflow',
  'schedule',
  'search_marketplace',
  'search_web',
  'send_command_input',
  'send_message',
  'view_file',
  'wait',
  'write_to_file',
];

/** agy reads its global custom agents from `~/.gemini/config/agents/<name>/agent.md`. */
export function antigravityAgentsDirectory(options: AntigravityPathOptions = {}): string {
  const join =
    (options.platform ?? process.platform) === 'win32' ? path.win32.join : path.posix.join;
  return join(antigravityConfigDirectory(options), 'agents');
}

/**
 * agy has no system-prompt flag; a custom agent's Markdown body is its system prompt and
 * `--agent <name>` selects it. A Claude agent file's body becomes one such agent, named
 * after the body's hash so identical bodies share it and a run never sees another's.
 * It lives with agy's global config, never in the person's project.
 */
export async function ensureAntigravityAgent(
  instructions: string,
  directory = antigravityAgentsDirectory(),
): Promise<string> {
  const name = `multi-${createHash('sha256').update(instructions).digest('hex').slice(0, 16)}`;
  const file = path.join(directory, name, 'agent.md');
  const content = [
    '---',
    `name: ${name}`,
    'description: A Claude Code agent definition run by Multi. Managed by Multi; do not edit.',
    // Selected only by Multi's own `--agent`: never offered to other agy runs as a subagent
    // or listed in agy's agent picker.
    'mainAgent: true',
    'subagent: false',
    'hidden: true',
    'inheritMcp: true',
    `tools: [${ANTIGRAVITY_AGENT_TOOLS.join(', ')}]`,
    '---',
    '',
    instructions,
    '',
  ].join('\n');
  try {
    if ((await readFile(file, 'utf8')) === content) {
      return name;
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }
  }
  await mkdir(path.dirname(file), { recursive: true });
  await atomicWriteFile(file, content);
  return name;
}
