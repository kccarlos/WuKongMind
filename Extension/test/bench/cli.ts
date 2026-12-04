// Agent bench command line (test-only). Runs with Node's built-in TypeScript support: `node test/bench/cli.ts …`.
//   cli.ts replay|live|agent [--tasks T01,T07] [--model id] [--record] [--out file.json] [--run-dir dir] [--recordings dir]
//   cli.ts compare <before.json> <after.json> [--fail-on-regression]
// The package.json scripts bench:replay, bench:live, bench:agent and bench:compare wrap these. See README.md.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { compareRuns, hasRegressions, renderComparison } from './compare.ts';
import type { RunResult } from './types.ts';

const EXTENSION_ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..', '..');
const [command, ...rest] = process.argv.slice(2);

function flag(name: string): string | undefined {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
}
const has = (name: string): boolean => rest.includes(`--${name}`);

function readRun(path: string): RunResult {
  const run = JSON.parse(readFileSync(path, 'utf8')) as RunResult;
  if (run.schema !== 'wukongmind-bench/1') {
    throw new Error(`${path} is not a bench result (schema ${String(run.schema)})`);
  }
  return run;
}

function runMode(mode: 'replay' | 'live' | 'agent'): number {
  const model = flag('model') ?? 'claude-sonnet-5-5';
  if (mode === 'live') {
    if (!process.env.ANTHROPIC_API_KEY && !process.env.TEST_RUNNER_ANTHROPIC_API_KEY) {
      console.log('bench:live skipped: set ANTHROPIC_API_KEY or TEST_RUNNER_ANTHROPIC_API_KEY to run it. Nothing ran.');
      return 0;
    }
    if (/fable|mythos/i.test(model)) {
      console.error(`bench:live does not run ${model}; pick a Sonnet-class model (default claude-sonnet-5-5).`);
      return 2;
    }
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BENCH_MODE: mode,
    BENCH_MODEL: model,
    ...(flag('tasks') ? { BENCH_TASKS: flag('tasks') } : {}),
    ...(has('record') ? { BENCH_RECORD: '1' } : {}),
    ...(flag('out') ? { BENCH_OUT: resolve(flag('out') ?? '') } : {}),
    ...(flag('run-dir') ? { BENCH_RUN_DIR: resolve(flag('run-dir') ?? '') } : {}),
    ...(flag('recordings') ? { BENCH_RECORDINGS: resolve(flag('recordings') ?? '') } : {}),
    // Node's fetch follows HTTPS_PROXY only when asked to (live mode behind a proxy).
    ...(mode === 'live' && process.env.HTTPS_PROXY ? { NODE_USE_ENV_PROXY: '1' } : {})
  };
  const result = spawnSync('pnpm', ['exec', 'playwright', 'test', '-c', 'test/bench/playwright.bench.config.ts'], {
    cwd: EXTENSION_ROOT,
    env,
    stdio: 'inherit'
  });
  return result.status ?? 1;
}

function main(): number {
  switch (command) {
    case 'replay':
    case 'live':
    case 'agent':
      return runMode(command);
    case 'compare': {
      const [before, after] = rest.filter(arg => !arg.startsWith('--'));
      if (!before || !after) {
        console.error('usage: cli.ts compare <before.json> <after.json> [--fail-on-regression]');
        return 2;
      }
      const comparison = compareRuns(readRun(before), readRun(after));
      console.log(renderComparison(comparison));
      return has('fail-on-regression') && hasRegressions(comparison) ? 1 : 0;
    }
    default:
      console.error('usage: cli.ts replay|live|agent [--tasks T01,T07] [--model id] [--record] [--out file] | compare <a> <b>');
      return 2;
  }
}

process.exitCode = main();
