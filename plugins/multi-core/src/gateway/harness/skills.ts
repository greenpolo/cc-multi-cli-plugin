import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isRecord } from '../util/record.ts';

/**
 * Claude Code's skills, as a native CLI uses its own: a CLI such as agy lists each skill's
 * name and description and reads the skill's instructions file when one fits. Claude Code
 * lists its skills for its Skill tool, which a CLI does not have, so the list a CLI reads
 * names each skill's own file, where it already is (nothing is copied into the CLI).
 * Skills built into Claude Code have no file on disk and are left out.
 */

const CATALOGUE = 'The following skills are available for use with the Skill tool:';
const NATIVE_CATALOGUE =
  "The following Claude Code skills are available. Each is a file of instructions: when one fits the task, read its file with your file-reading tool and follow it, as you would one of your own skills. A message that starts with a skill's slash command already carries its instructions.";
const ENTRY = /^- ([A-Za-z0-9][\w:.-]*): /;

type SkillOptions = { configDir?: string; homedir?: string };

async function exists(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

async function gitRoot(cwd: string): Promise<string> {
  for (let directory = path.resolve(cwd); ; directory = path.dirname(directory)) {
    try {
      await stat(path.join(directory, '.git'));
      return directory;
    } catch {
      if (path.dirname(directory) === directory) {
        return path.resolve(cwd);
      }
    }
  }
}

/** The `.claude` folders whose skills Claude Code reads: the project's, nearest first, then the user's. */
async function claudeFolders(cwd: string, configDir: string): Promise<string[]> {
  const root = await gitRoot(cwd);
  const folders: string[] = [];
  for (let directory = path.resolve(cwd); ; directory = path.dirname(directory)) {
    folders.push(path.join(directory, '.claude'));
    if (directory === root || path.dirname(directory) === directory) {
      break;
    }
  }
  folders.push(configDir);
  return folders;
}

/** Where an installed plugin lives, by its name, from Claude Code's own record of installs. */
async function pluginRoots(configDir: string): Promise<Map<string, string>> {
  const roots = new Map<string, string>();
  try {
    const value: unknown = JSON.parse(
      await readFile(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'),
    );
    const plugins = isRecord(value) && isRecord(value.plugins) ? value.plugins : {};
    for (const [id, installs] of Object.entries(plugins)) {
      const list = Array.isArray(installs) ? installs : [installs];
      const install = list.find((item) => isRecord(item) && typeof item.installPath === 'string');
      if (isRecord(install) && typeof install.installPath === 'string') {
        roots.set(id.split('@')[0] ?? id, install.installPath);
      }
    }
  } catch {
    // No record: plugin skills are left out.
  }
  return roots;
}

async function firstFile(candidates: string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await exists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function skillFiles(folder: string, name: string): string[] {
  return [
    path.join(folder, 'skills', name, 'SKILL.md'),
    path.join(folder, 'commands', `${name}.md`),
  ];
}

/** Where a skill's file may be: a plugin's (`plugin:skill`), else a `.claude` folder's. */
function candidatesOf(name: string, folders: string[], plugins: Map<string, string>): string[] {
  const colon = name.indexOf(':');
  if (colon < 0) {
    return folders.flatMap((folder) => skillFiles(folder, name));
  }
  const root = plugins.get(name.slice(0, colon));
  return root ? skillFiles(root, name.slice(colon + 1)) : [];
}

/** Each listed skill's instructions file, where Claude Code would read it from. */
async function resolveSkills(
  names: string[],
  cwd: string,
  options: SkillOptions,
): Promise<Map<string, string>> {
  const configDir =
    options.configDir ??
    process.env.CLAUDE_CONFIG_DIR ??
    path.join(options.homedir ?? os.homedir(), '.claude');
  const folders = await claudeFolders(cwd, configDir);
  const plugins = names.some((name) => name.includes(':'))
    ? await pluginRoots(configDir)
    : new Map<string, string>();
  const found = new Map<string, string>();
  for (const name of names) {
    const file = await firstFile(candidatesOf(name, folders, plugins));
    if (file) {
      found.set(name, file);
    }
  }
  return found;
}

type Entry = { name: string; lines: string[] };

/** The catalogue's entries: a `- name: description` line, and the lines that continue it. */
function entriesOf(lines: string[]): { entries: Entry[]; end: number } {
  const entries: Entry[] = [];
  let index = 0;
  for (; index < lines.length; index++) {
    const line = lines[index] ?? '';
    const match = ENTRY.exec(line);
    if (match?.[1]) {
      entries.push({ name: match[1], lines: [line] });
    } else if (line.trim() === '' && entries.length === 0) {
      // The blank line after the heading.
    } else if (line.trim() === '' || entries.length === 0) {
      break;
    } else {
      entries.at(-1)?.lines.push(line);
    }
  }
  return { entries, end: index };
}

/**
 * The prompt with Claude Code's skills catalogue rewritten for a CLI: each skill that has
 * a file names it, and skills built into Claude Code are left out (the whole catalogue,
 * when none has a file). A prompt without the catalogue is returned as it is.
 */
export async function withClaudeSkillFiles(
  prompt: string,
  cwd: string,
  options: SkillOptions = {},
): Promise<string> {
  const start = prompt.indexOf(CATALOGUE);
  if (start < 0) {
    return prompt;
  }
  const before = prompt.slice(0, start);
  const lines = prompt.slice(start + CATALOGUE.length).split('\n');
  // The rest of the heading's own line.
  const { entries, end } = entriesOf(lines.slice(1));
  const after = lines.slice(end + 1).join('\n');
  const files = await resolveSkills(
    entries.map((entry) => entry.name),
    cwd,
    options,
  );
  const kept = entries.filter((entry) => files.has(entry.name));
  if (!kept.length) {
    return `${before}${after.replace(/^\n+/, '')}`;
  }
  const listed = kept.map((entry) => {
    const [first = '', ...rest] = entry.lines;
    const named = first.replace(ENTRY, `- ${entry.name} (${files.get(entry.name)}): `);
    return [named, ...rest].join('\n');
  });
  return `${before}${NATIVE_CATALOGUE}\n\n${listed.join('\n')}\n\n${after.replace(/^\n+/, '')}`;
}
