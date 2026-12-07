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

/**
 * The notice for a command (its name without the slash, as `command.run` names it) the
 * main model cannot honor, else undefined. `label` names the model's provider as people
 * know it (`Antigravity`).
 */
export function unsupportedNotice(
  command: string,
  model: string | undefined,
  label: string,
): string | undefined {
  if (!isMultiModel(model)) {
    return undefined;
  }
  const entry = UNSUPPORTED.find((item) => item.command === command.toLowerCase());
  if (!entry || (entry.scope === 'harness' && !isHarnessModel(model))) {
    return undefined;
  }
  return entry.text.replace('{model}', label);
}
