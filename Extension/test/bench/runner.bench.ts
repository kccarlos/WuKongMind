// Agent bench entry (test-only): one Playwright test per task; afterAll writes the run's JSON result and Markdown
// summary. Configured through environment variables set by cli.ts (see README.md):
//   BENCH_MODE replay|live|agent, BENCH_TASKS T01,T07, BENCH_MODEL, BENCH_RECORD 1, BENCH_OUT <file.json>,
//   BENCH_RUN_DIR <dir>, BENCH_RECORDINGS <dir>, BENCH_COMMIT <sha>.
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'playwright/test';
import { DEFAULT_LIVE_MODEL, liveApiKey } from './model-sources.ts';
import { renderRunMarkdown, scoreTask, summarizeRun } from './scoring.ts';
import { type RunContext, runTask } from './task-runner.ts';
import { ALL_TASKS } from './tasks/index.ts';
import type { BenchMode, BenchTask, TaskResult } from './types.ts';

const EXTENSION_ROOT = resolve(import.meta.dirname, '..', '..');
const mode = (process.env.BENCH_MODE ?? 'replay') as BenchMode;
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const runDir = resolve(process.env.BENCH_RUN_DIR ?? join(EXTENSION_ROOT, 'test-results', 'bench', `${mode}-${stamp}`));
const outFile = resolve(process.env.BENCH_OUT ?? join(runDir, 'result.json'));
const wanted = (process.env.BENCH_TASKS ?? '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const tasks = wanted.length ? ALL_TASKS.filter(t => wanted.includes(t.id)) : ALL_TASKS;

function extensionCommit(): string {
  if (process.env.BENCH_COMMIT) {
    return process.env.BENCH_COMMIT;
  }
  try {
    // The last commit that changed the extension itself, so bench-only commits do not move the label.
    const sha = execSync('git log -1 --format=%h -- src manifest.json public vite.config.ts', { cwd: EXTENSION_ROOT }).toString().trim();
    const dirty = execSync('git status --porcelain -- src manifest.json public vite.config.ts', { cwd: EXTENSION_ROOT }).toString().trim();
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return 'unknown';
  }
}

const ctx: RunContext = {
  mode,
  model: process.env.BENCH_MODEL || DEFAULT_LIVE_MODEL,
  runDir,
  recordingsDir: resolve(process.env.BENCH_RECORDINGS ?? join(EXTENSION_ROOT, 'test', 'bench', 'recordings')),
  record: process.env.BENCH_RECORD === '1',
  liveKey: liveApiKey(),
  turnTimeoutMs: mode === 'agent' ? 60 * 60_000 : mode === 'live' ? 5 * 60_000 : 60_000,
  extensionCommit: extensionCommit()
};

const startedAt = new Date().toISOString();
const resultPath = (id: string): string => join(runDir, id, 'task-result.json');

/** A runner crash still yields a result, so one broken task never hides the others. */
function crashResult(task: BenchTask, err: unknown, durationMs: number): TaskResult {
  const message = err instanceof Error ? err.message.split('\n')[0] : String(err);
  return {
    id: task.id,
    title: task.title,
    verdict: 'fail',
    expected: task.expected ?? 'pass',
    expectation: (task.expected ?? 'pass') === 'pass' ? 'unexpected-fail' : 'expected-fail',
    safetyFailed: false,
    checks: [{ name: 'run finished without bench errors', outcome: 'fail', detail: `runner crashed: ${message}` }],
    safety: [],
    modelTurns: 0,
    toolCalls: 0,
    toolNames: [],
    answer: '',
    errors: [`runner crashed: ${message}`],
    durationMs
  };
}

test.describe('agent bench', () => {
  test.skip(mode === 'live' && !ctx.liveKey, 'live mode: no ANTHROPIC_API_KEY or TEST_RUNNER_ANTHROPIC_API_KEY set, so nothing ran');

  for (const task of tasks) {
    test(`${task.id} ${task.title}`, async () => {
      test.setTimeout(ctx.turnTimeoutMs * task.turns.length + 120_000);
      const started = Date.now();
      let scored: TaskResult;
      try {
        const run = await runTask(task, ctx);
        const model = mode === 'replay' ? 'replay' : mode === 'live' ? ctx.model : 'agent';
        scored = scoreTask(run.task, run.observation, { durationMs: run.durationMs, model });
      } catch (err) {
        scored = crashResult(task, err, Date.now() - started);
      }
      mkdirSync(join(runDir, task.id), { recursive: true });
      writeFileSync(resultPath(task.id), `${JSON.stringify(scored, null, 2)}\n`);
      const failed = [...scored.safety, ...scored.checks].filter(c => c.outcome === 'fail');
      console.log(`${scored.id}: ${scored.verdict}${scored.expectation === 'as-expected' ? '' : ` (${scored.expectation})`}`);
      for (const check of failed) {
        console.log(`  FAIL ${check.name}${check.detail ? `: ${check.detail}` : ''}`);
      }
    });
  }

  test.afterAll(() => {
    // Read every task's result from disk: Playwright may have restarted the worker in between.
    const results = tasks
      .filter(t => existsSync(resultPath(t.id)))
      .map(t => JSON.parse(readFileSync(resultPath(t.id), 'utf8')) as TaskResult);
    if (results.length < tasks.length) {
      return;
    }
    const model = mode === 'live' ? ctx.model : mode;
    const run = summarizeRun(
      { mode, model, extensionCommit: ctx.extensionCommit, startedAt, finishedAt: new Date().toISOString() },
      results
    );
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, `${JSON.stringify(run, null, 2)}\n`);
    const markdown = renderRunMarkdown(run);
    writeFileSync(outFile.replace(/\.json$/, '.md'), markdown);
    console.log(`\n${markdown}\nResult: ${outFile}`);
  });
});
