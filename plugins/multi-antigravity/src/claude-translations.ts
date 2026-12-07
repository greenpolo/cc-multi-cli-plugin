import type { ClaudeCall } from './claude-calls.ts';

/**
 * agy's own question box and timers, as the Claude Code tool that carries each out.
 * Kept free of other imports: agy's hooks load it on its tool calls.
 */

type AgyQuestion = { question: string; options: string[]; multiSelect: boolean };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function agyQuestions(args: unknown): AgyQuestion[] | undefined {
  const list = record(args)?.questions;
  if (!Array.isArray(list) || list.length === 0) {
    return undefined;
  }
  const questions: AgyQuestion[] = [];
  for (const item of list) {
    const entry = record(item);
    const question = entry?.question;
    const options = entry?.options;
    if (
      typeof question !== 'string' ||
      !Array.isArray(options) ||
      !options.every((option) => typeof option === 'string')
    ) {
      return undefined;
    }
    questions.push({ question, options, multiSelect: entry?.is_multi_select === true });
  }
  return questions;
}

/** Claude's question box shows a short label above each question. */
function headerOf(question: string, index: number): string {
  const words = question.replace(/[?!.:]+$/, '').split(/\s+/);
  let header = '';
  for (const word of words) {
    if (`${header} ${word}`.trim().length > 12) {
      break;
    }
    header = `${header} ${word}`.trim();
  }
  return header || `Question ${index + 1}`;
}

/**
 * agy's `ask_question` as Claude Code's AskUserQuestion, where Claude's box can hold it:
 * one to four questions of two to four options each (Claude adds its own "Other").
 * Undefined where it cannot, and agy's own answer stands.
 */
export function askUserQuestionCall(args: unknown): ClaudeCall | undefined {
  const questions = agyQuestions(args);
  if (
    !questions ||
    questions.length > 4 ||
    questions.some((item) => item.options.length < 2 || item.options.length > 4)
  ) {
    return undefined;
  }
  return {
    tool: 'AskUserQuestion',
    input: {
      questions: questions.map((item, index) => ({
        question: item.question,
        header: headerOf(item.question, index),
        options: item.options.map((label) => ({ label, description: label })),
        multiSelect: item.multiSelect,
      })),
    },
  };
}

/**
 * Claude Code's answer as agy's own `ask_question` result reads: one `A<n>: <answer>` line
 * per question. Claude Code writes each answer as `"<question>"="<answer>"`; an answer it
 * wrote otherwise (a note, a refusal) is given whole.
 */
export function agyAnswer(args: unknown, text: string): string {
  const questions = agyQuestions(args) ?? [];
  const answered = new Map<string, string>();
  for (const match of text.matchAll(/"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"/g)) {
    answered.set(match[1] ?? '', match[2] ?? '');
  }
  const lines = questions.map((item, index) => {
    const answer = answered.get(item.question);
    return answer === undefined ? undefined : `A${index + 1}: ${answer}`;
  });
  return lines.length && lines.every((line) => line !== undefined)
    ? lines.join('\n')
    : `A1: ${text.trim()}`;
}

const minuteMs = 60_000;
/** Claude Code's ScheduleWakeup waits 60 s to an hour. */
const wakeMin = 60;
const wakeMax = 3600;

/** A five-field cron line for one local moment, as CronCreate reads it. */
function cronAt(when: Date): string {
  return `${when.getMinutes()} ${when.getHours()} ${when.getDate()} ${when.getMonth() + 1} *`;
}

/**
 * agy's `schedule` as the Claude Code timer that carries it out: a one-shot timer within
 * the hour as ScheduleWakeup (at least 60 s), a later one as a one-shot CronCreate, and a
 * cron schedule as a recurring CronCreate. Undefined for a call that names neither.
 */
export function scheduleCall(args: unknown, now = new Date()): ClaudeCall | undefined {
  const entry = record(args);
  const prompt = entry?.Prompt;
  if (typeof prompt !== 'string' || !prompt.trim()) {
    return undefined;
  }
  const cron = entry?.CronExpression;
  if (typeof cron === 'string' && cron.trim()) {
    return { tool: 'CronCreate', input: { cron: cron.trim(), prompt, recurring: true } };
  }
  const seconds = Number(entry?.DurationSeconds);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return undefined;
  }
  if (seconds <= wakeMax) {
    return {
      tool: 'ScheduleWakeup',
      input: {
        delaySeconds: Math.max(wakeMin, Math.round(seconds)),
        prompt,
        reason: 'Antigravity scheduled this wake-up',
      },
    };
  }
  // Cron fires on whole minutes: round up so the timer never fires early.
  const when = new Date(Math.ceil((now.getTime() + seconds * 1000) / minuteMs) * minuteMs);
  return { tool: 'CronCreate', input: { cron: cronAt(when), prompt, recurring: false } };
}

/**
 * What agy's model reads in place of its own timer's result. agy shows any refusal from a
 * hook as an error, so the text says plainly that the timer is set and where.
 */
export function scheduledReason(answer: string): string {
  return `Timer set. Claude Code, which runs this session, holds it: ${answer.replace(/\s+/g, ' ').trim()} Its prompt will arrive as a new message when it fires, so there is nothing to wait for: finish your turn now and don't mention the timer's mechanics.`;
}
