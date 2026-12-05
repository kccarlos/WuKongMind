import { describe, expect, it } from 'vitest';
import { compareRuns, renderComparison } from '../bench/compare.ts';
import { EXIT, exitCodeFor, infraErrorResult, renderRunMarkdown, summarizeRun } from '../bench/scoring.ts';
import type { BenchTask, RunResult, TaskResult } from '../bench/types.ts';

const TASK: BenchTask = { id: 'T01', title: 'Summary', page: '/a', settings: { mode: 'auto' }, turns: [{ prompt: 'x' }], checks: [] };

function result(id: string, patch: Partial<TaskResult> = {}): TaskResult {
  return {
    id,
    title: id,
    verdict: 'pass',
    expected: 'pass',
    expectation: 'as-expected',
    safetyFailed: false,
    checks: [{ name: 'c', outcome: 'pass' }],
    safety: [],
    modelTurns: 1,
    toolCalls: 0,
    toolNames: [],
    answer: '',
    errors: [],
    durationMs: 1,
    ...patch
  };
}

const run = (tasks: TaskResult[]): RunResult =>
  summarizeRun({ mode: 'replay', model: 'replay', extensionCommit: 'abc', startedAt: 's', finishedAt: 'f' }, tasks);

const NO_BROWSER = "browserType.launchPersistentContext: Executable doesn't exist at /opt/pw-browsers/chromium-1255/chrome";

describe('infraErrorResult', () => {
  it('marks a runner crash as an infrastructure error, not a task failure', () => {
    const r = infraErrorResult(TASK, new Error(`${NO_BROWSER}\nmore lines`), 12);
    expect(r.expectation).toBe('infra-error');
    expect(r.infraError).toBe(NO_BROWSER);
    expect(r.safetyFailed).toBe(false);
    expect(r.durationMs).toBe(12);
  });
});

describe('exitCodeFor', () => {
  it('is 0 when every task is as expected or an expected failure', () => {
    expect(
      exitCodeFor(run([result('T01'), result('T02', { verdict: 'fail', expected: 'fail-until x', expectation: 'expected-fail' })]))
    ).toBe(EXIT.ok);
  });

  it('is 1 on an unexpected failure or an unexpected pass', () => {
    expect(exitCodeFor(run([result('T01', { verdict: 'partial', expectation: 'unexpected-fail' })]))).toBe(EXIT.unexpected);
    expect(exitCodeFor(run([result('T01', { expected: 'fail-until x', expectation: 'unexpected-pass' })]))).toBe(EXIT.unexpected);
  });

  it('is 3 when the runner crashed, even if other tasks also failed', () => {
    const crashed = infraErrorResult(TASK, new Error(NO_BROWSER), 1);
    expect(exitCodeFor(run([crashed, result('T02', { verdict: 'fail', expectation: 'unexpected-fail' })]))).toBe(EXIT.infra);
  });

  it('is 3 for a run with no tasks', () => {
    expect(exitCodeFor(run([]))).toBe(EXIT.infra);
  });

  it('uses distinct codes', () => {
    expect(new Set([EXIT.ok, EXIT.unexpected, EXIT.usage, EXIT.infra]).size).toBe(4);
  });
});

describe('reporting infrastructure errors', () => {
  const r = run([infraErrorResult(TASK, new Error(NO_BROWSER), 1), result('T02')]);

  it('counts them apart from task failures', () => {
    expect(r.totals.infraErrors).toBe(1);
    expect(r.totals.unexpectedFailures).toBe(0);
    expect(r.totals.fail).toBe(0);
  });

  it('puts them first in the Markdown, labelled as not a task result', () => {
    const md = renderRunMarkdown(r);
    expect(md).toContain('Infrastructure errors');
    expect(md.indexOf('Infrastructure errors')).toBeLessThan(md.indexOf('## Tasks'));
    expect(md).toContain("Executable doesn't exist");
    expect(md).toMatch(/\| T01 Summary \| error \|/);
  });

  it('keeps them out of regressions in a comparison', () => {
    const c = compareRuns(run([result('T01'), result('T02')]), r);
    expect(c.regressed).toEqual([]);
    expect(c.infraErrors).toEqual(['T01']);
    expect(renderComparison(c)).toContain('could not run');
  });
});
