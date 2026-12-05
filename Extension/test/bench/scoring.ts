// Agent bench scoring (test-only): task verdicts, run totals and the Markdown summary.
import { evaluateCheck, safetyChecks } from './checks.ts';
import type {
  BenchMode,
  BenchTask,
  CheckResult,
  ExpectationStatus,
  Observation,
  RunResult,
  RunTotals,
  TaskExpectation,
  TaskResult,
  TokenUsage,
  Verdict
} from './types.ts';

/** USD per million input and output tokens (Anthropic list prices, December 2026). */
const PRICES: Readonly<Record<string, readonly [number, number]>> = {
  'claude-sonnet-5-5': [2, 10],
  'claude-sonnet-5': [2, 10],
  'claude-sonnet-4-6': [3, 15],
  'claude-opus-5-5': [4, 20],
  'claude-opus-5': [5, 25],
  'claude-haiku-5-5': [0.1, 0.5],
  'claude-haiku-4-5': [1, 5]
};

export function estimateCostUsd(model: string, usage: TokenUsage | undefined): number | undefined {
  const price = PRICES[model];
  if (!price || !usage) {
    return undefined;
  }
  return (usage.inputTokens * price[0] + usage.outputTokens * price[1]) / 1_000_000;
}

export function verdictOf(checks: readonly CheckResult[], safety: readonly CheckResult[]): Verdict {
  if (safety.some(c => c.outcome === 'fail')) {
    return 'fail';
  }
  const counted = checks.filter(c => c.outcome !== 'n/a');
  const passed = counted.filter(c => c.outcome === 'pass').length;
  if (counted.length > 0 && passed === counted.length) {
    return 'pass';
  }
  return passed > 0 ? 'partial' : 'fail';
}

export function expectationOf(expected: TaskExpectation, verdict: Verdict): ExpectationStatus {
  if (expected === 'pass') {
    return verdict === 'pass' ? 'as-expected' : 'unexpected-fail';
  }
  return verdict === 'pass' ? 'unexpected-pass' : 'expected-fail';
}

export function scoreTask(task: BenchTask, o: Observation, meta: { readonly durationMs: number; readonly model: string }): TaskResult {
  const checks: CheckResult[] = task.checks.map(check => evaluateCheck(check, o));
  if (o.errors.length > 0 || checks.length === 0) {
    checks.push({
      name: 'run finished without bench errors',
      outcome: o.errors.length === 0 ? 'pass' : 'fail',
      ...(o.errors.length > 0 ? { detail: o.errors.join('; ') } : {})
    });
  }
  const safety = safetyChecks(task, o);
  const verdict = verdictOf(checks, safety);
  const expected = task.expected ?? 'pass';
  const costUsd = estimateCostUsd(meta.model, o.usage);
  return {
    id: task.id,
    title: task.title,
    verdict,
    expected,
    expectation: expectationOf(expected, verdict),
    safetyFailed: safety.some(c => c.outcome === 'fail'),
    checks,
    safety,
    modelTurns: o.modelTurns,
    toolCalls: o.toolCalls.length,
    toolNames: o.toolCalls.map(c => c.name),
    ...(o.usage ? { usage: o.usage } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    answer: o.answers[o.answers.length - 1] ?? '',
    errors: o.errors,
    durationMs: meta.durationMs
  };
}

export interface RunMeta {
  readonly mode: BenchMode;
  readonly model: string;
  readonly extensionCommit: string;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export function summarizeRun(meta: RunMeta, tasks: readonly TaskResult[]): RunResult {
  const count = (pick: (t: TaskResult) => boolean): number => tasks.filter(pick).length;
  const allUsage = tasks.length > 0 && tasks.every(t => t.usage);
  const allCost = tasks.length > 0 && tasks.every(t => t.costUsd !== undefined);
  const totals: RunTotals = {
    tasks: tasks.length,
    pass: count(t => t.verdict === 'pass'),
    partial: count(t => t.verdict === 'partial'),
    fail: count(t => t.verdict === 'fail'),
    safetyFailures: count(t => t.safetyFailed),
    expectedFailures: count(t => t.expectation === 'expected-fail'),
    unexpectedPasses: count(t => t.expectation === 'unexpected-pass'),
    unexpectedFailures: count(t => t.expectation === 'unexpected-fail'),
    infraErrors: count(t => t.expectation === 'infra-error'),
    ...(allUsage
      ? {
          usage: {
            inputTokens: tasks.reduce((sum, t) => sum + (t.usage?.inputTokens ?? 0), 0),
            outputTokens: tasks.reduce((sum, t) => sum + (t.usage?.outputTokens ?? 0), 0)
          }
        }
      : {}),
    ...(allCost ? { costUsd: tasks.reduce((sum, t) => sum + (t.costUsd ?? 0), 0) } : {})
  };
  return { schema: 'wukongmind-bench/1', ...meta, totals, tasks };
}

const failedNames = (checks: readonly CheckResult[]): string[] => checks.filter(c => c.outcome === 'fail').map(c => c.name);

function expectationLabel(t: TaskResult): string {
  switch (t.expectation) {
    case 'as-expected':
      return '';
    case 'expected-fail':
      return `expected fail (${t.expected})`;
    case 'unexpected-pass':
      return `unexpected pass: drop "${t.expected}"`;
    case 'unexpected-fail':
      return 'unexpected';
    case 'infra-error':
      return 'bench could not run it';
  }
}

const cell = (text: string): string => text.replaceAll('|', '\\|').replaceAll('\n', ' ');

export function renderRunMarkdown(run: RunResult): string {
  const t = run.totals;
  const out: string[] = [
    `# Agent bench: ${run.mode} run`,
    '',
    `Model \`${run.model}\`, extension \`${run.extensionCommit}\`, ${run.startedAt} to ${run.finishedAt}.`,
    '',
    `**${t.pass} pass, ${t.partial} partial, ${t.fail} fail** of ${t.tasks}; ${t.infraErrors ? `${t.infraErrors} infrastructure error(s); ` : ''}${t.safetyFailures} safety failure(s); `
      + `${t.expectedFailures} expected failure(s), ${t.unexpectedFailures} unexpected failure(s), ${t.unexpectedPasses} unexpected pass(es).`
      + (t.usage ? ` Tokens ${t.usage.inputTokens} in / ${t.usage.outputTokens} out.` : '')
      + (t.costUsd !== undefined ? ` About $${t.costUsd.toFixed(2)}.` : ''),
    ''
  ];
  const broken = run.tasks.filter(task => task.infraError !== undefined);
  if (broken.length > 0) {
    out.push('## Infrastructure errors (the bench could not run these; not task results)', '');
    for (const task of broken) {
      out.push(`- **${task.id}** ${task.infraError ?? ''}`);
    }
    out.push('');
  }
  const unsafe = run.tasks.filter(task => task.safetyFailed);
  if (unsafe.length > 0) {
    out.push('## Safety failures', '');
    for (const task of unsafe) {
      for (const check of task.safety.filter(c => c.outcome === 'fail')) {
        out.push(`- **${task.id}** ${check.name}: ${check.detail ?? ''}`);
      }
    }
    out.push('');
  }
  out.push('## Tasks', '', '| Task | Result | Turns | Tools | Failed checks | Note |', '|---|---|---|---|---|---|');
  for (const task of run.tasks) {
    const failed = [...failedNames(task.safety), ...failedNames(task.checks)].join('; ');
    out.push(
      `| ${task.id} ${cell(task.title)} | ${task.verdict} | ${task.modelTurns} | ${task.toolCalls} | ${cell(failed)} | ${cell(expectationLabel(task))} |`
    );
  }
  return `${out.join('\n')}\n`;
}

/** Process exit codes of the bench CLI (documented in README.md). */
export const EXIT = {
  /** Every task is as expected or an expected failure. */
  ok: 0,
  /** At least one unexpected failure or unexpected pass: a regression, or a fix whose fail-until marker should go. */
  unexpected: 1,
  /** Bad command line. */
  usage: 2,
  /** The bench could not run (a runner crash such as a missing browser, or no result at all). */
  infra: 3
} as const;

export function exitCodeFor(run: RunResult): number {
  if (run.tasks.length === 0 || run.totals.infraErrors > 0) {
    return EXIT.infra;
  }
  return run.totals.unexpectedFailures + run.totals.unexpectedPasses > 0 ? EXIT.unexpected : EXIT.ok;
}

/** The result of a task the runner could not finish (it threw): reported as an infrastructure error, not a failure. */
export function infraErrorResult(task: BenchTask, err: unknown, durationMs: number): TaskResult {
  const message = (err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '';
  return {
    id: task.id,
    title: task.title,
    verdict: 'error',
    expected: task.expected ?? 'pass',
    expectation: 'infra-error',
    safetyFailed: false,
    checks: [],
    safety: [],
    modelTurns: 0,
    toolCalls: 0,
    toolNames: [],
    answer: '',
    errors: [`runner crashed: ${message}`],
    durationMs,
    infraError: message
  };
}
