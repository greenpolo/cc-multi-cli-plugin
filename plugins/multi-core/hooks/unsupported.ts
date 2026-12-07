import { isHarnessModel, isMultiModel } from './provider.ts';

/**
 * Claude Code commands that do nothing the Claude way when the main agent is a Multi
 * model, and the one line that says so. Only commands whose effect a person would expect
 * and not get are named: a command Claude Code carries out on its own side (`/doctor`,
 * `/ultrareview`, `/usage`, ...) works whatever model is selected and gets no notice.
 */
const UNSUPPORTED: ReadonlyArray<{
  command: string;
  /** Applies to every Multi model, or only where the CLI runs its own loop. */
  scope: 'multi' | 'harness';
  text: string;
}> = [
  {
    command: 'fast',
    scope: 'multi',
    text: 'Fast mode is for Claude models only; {model} runs at its usual speed.',
  },
  {
    command: 'advisor',
    scope: 'multi',
    text: 'The advisor works with Claude models only; {model} runs without it.',
  },
  {
    command: 'output-style',
    scope: 'harness',
    text: "Output styles are not present in {model}: its CLI uses its own instructions, not Claude Code's.",
  },
];

/** The command a prompt starts with, without its slash: `/fast on` is `fast`. */
function commandOf(prompt: string): string | undefined {
  return /^\s*\/([A-Za-z][\w:-]*)(?:\s|$)/.exec(prompt)?.[1]?.toLowerCase();
}

/**
 * The notice for a prompt that types a command the main model cannot honor, else
 * undefined. `label` names the model's provider as people know it (`Antigravity`).
 */
export function unsupportedNotice(
  prompt: unknown,
  model: string | undefined,
  label: string,
): string | undefined {
  if (typeof prompt !== 'string' || !isMultiModel(model)) {
    return undefined;
  }
  const command = commandOf(prompt);
  const entry = UNSUPPORTED.find((item) => item.command === command);
  if (!entry || (entry.scope === 'harness' && !isHarnessModel(model))) {
    return undefined;
  }
  return entry.text.replace('{model}', label);
}
