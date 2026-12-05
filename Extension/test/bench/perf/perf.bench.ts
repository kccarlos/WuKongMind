// Perf bench entry (test-only): one Playwright test per configuration and run; afterAll writes the medians as JSON and
// a Markdown table. Configured through environment variables set by cli.ts:
//   PERF_RUNS (default 3), PERF_CONFIGS none,default,developer, PERF_OUT <file.json>, PERF_COMMIT <sha>.
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../../e2e/fixtures';
import { EXTENSION_DIST_DIR } from '../../e2e/helpers/extension-harness';
import { type InstrumentedDist, instrumentDist } from './instrument.ts';
import { PERF_SCHEMA, type PerfResult, aggregate, renderPerfTable } from './metrics.ts';
import { type RunOutput, runOnce } from './scenario.ts';
import { ALL_CONFIGS, type PerfConfig, metricSpecs } from './specs.ts';

const EXTENSION_ROOT = resolve(import.meta.dirname, '..', '..', '..');
const runs = Math.max(1, Number(process.env.PERF_RUNS ?? 3) || 3);
const configs = (process.env.PERF_CONFIGS ?? ALL_CONFIGS.join(','))
  .split(',')
  .map(s => s.trim())
  .filter((s): s is PerfConfig => (ALL_CONFIGS as readonly string[]).includes(s));
const outFile = resolve(
  process.env.PERF_OUT
    ?? join(EXTENSION_ROOT, 'test-results', 'bench', `perf-${new Date().toISOString().replace(/[:.]/g, '-')}`, 'result.json')
);

function extensionCommit(): string {
  if (process.env.PERF_COMMIT) {
    return process.env.PERF_COMMIT;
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

let suite: MockSuite;
let dist: InstrumentedDist;
const outputs: Array<{ config: PerfConfig; run: number; output: RunOutput }> = [];
const startedAt = new Date();

test.beforeAll(async () => {
  suite = await startMockSuite();
  dist = instrumentDist(EXTENSION_DIST_DIR);
});

test.afterAll(async () => {
  await suite?.stop();
  dist?.cleanup();
  if (outputs.length === 0) {
    return;
  }
  const finishedAt = new Date();
  // Runs are interleaved per configuration; each run's values are merged across configurations before the medians.
  const byRun = new Map<number, Record<string, number>>();
  for (const { run, output } of outputs) {
    byRun.set(run, { ...byRun.get(run), ...output.values });
  }
  const details: Record<string, unknown> = {};
  for (const { config, run, output } of outputs) {
    if (run === 1) {
      details[config] = output.details;
    }
  }
  const result: PerfResult = {
    schema: PERF_SCHEMA,
    extensionCommit: extensionCommit(),
    browserVersion: outputs.find(o => o.output.browserVersion)?.output.browserVersion ?? 'unknown',
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    runs,
    configs,
    metrics: aggregate(metricSpecs(configs), [...byRun.values()]),
    details
  };
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  const table = renderPerfTable(result);
  writeFileSync(outFile.replace(/\.json$/, '.md'), table, 'utf8');
  console.log(`\n${table}\nResult: ${outFile}`);
});

// Runs alternate between configurations (none, default, developer, none, …), so a slow patch of the machine does not
// land on one configuration only.
for (let run = 1; run <= runs; run += 1) {
  for (const config of configs) {
    test(`perf ${config} run ${run}`, async () => {
      suite.resetAll();
      outputs.push({ config, run, output: await runOnce(config, suite, dist) });
    });
  }
}
