// Agent bench command line (test-only). Runs with Node's built-in TypeScript support: `node test/bench/cli.ts …`.
//   cli.ts replay|live|agent [--tasks T01,T07] [--model id] [--record] [--out file.json] [--run-dir dir] [--recordings dir]
//   cli.ts compare <before.json> <after.json> [--fail-on-regression]
// The package.json scripts bench:replay, bench:live, bench:agent and bench:compare wrap these. See README.md.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { compareRuns, hasRegressions, renderComparison } from './compare.ts';
import { playwrightLauncher } from './launch.ts';
import { EXIT, exitCodeFor } from './scoring.ts';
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
      return EXIT.ok;
    }
    if (/fable|mythos/i.test(model)) {
      console.error(`bench:live does not run ${model}; pick a Sonnet-class model (default claude-sonnet-5-5).`);
      return EXIT.usage;
    }
  }
  // The CLI picks the result path, so it can read the result afterwards and exit with its code.
  const runDir = resolve(
    flag('run-dir') ?? join(EXTENSION_ROOT, 'test-results', 'bench', `${mode}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  );
  const outFile = resolve(flag('out') ?? join(runDir, 'result.json'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BENCH_MODE: mode,
    BENCH_MODEL: model,
    ...(flag('tasks') ? { BENCH_TASKS: flag('tasks') } : {}),
    ...(has('record') ? { BENCH_RECORD: '1' } : {}),
    BENCH_OUT: outFile,
    BENCH_RUN_DIR: runDir,
    ...(flag('recordings') ? { BENCH_RECORDINGS: resolve(flag('recordings') ?? '') } : {}),
    // Node's fetch follows HTTPS_PROXY only when asked to (live mode behind a proxy).
    ...(mode === 'live' && process.env.HTTPS_PROXY ? { NODE_USE_ENV_PROXY: '1' } : {})
  };
  const launch = playwrightLauncher(EXTENSION_ROOT, process.execPath, existsSync);
  if ('error' in launch) {
    console.error(`bench: ${launch.error} Exit ${EXIT.infra} (infrastructure error).`);
    return EXIT.infra;
  }
  const result = spawnSync(launch.command, [...launch.args], {
    cwd: EXTENSION_ROOT,
    env,
    stdio: 'inherit'
  });
  if (result.error) {
    console.error(`bench: could not start Playwright: ${result.error.message}. Exit ${EXIT.infra} (infrastructure error).`);
    return EXIT.infra;
  }
  if (!existsSync(outFile)) {
    console.error(`bench: no result was written (${outFile}); the run did not finish. Exit ${EXIT.infra} (infrastructure error).`);
    return EXIT.infra;
  }
  const run = readRun(outFile);
  const code = exitCodeFor(run);
  const t = run.totals;
  const why =
    code === EXIT.infra
      ? `${t.infraErrors} task(s) could not run (infrastructure error, not a task result); see the result's first section`
      : code === EXIT.unexpected
        ? `${t.unexpectedFailures} unexpected failure(s), ${t.unexpectedPasses} unexpected pass(es)`
        : 'every task as expected';
  console.log(`bench: ${why}. Exit ${code}. Result: ${outFile}`);
  return code;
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
        return EXIT.usage;
      }
      const comparison = compareRuns(readRun(before), readRun(after));
      console.log(renderComparison(comparison));
      return has('fail-on-regression') && hasRegressions(comparison) ? EXIT.unexpected : EXIT.ok;
    }
    default:
      console.error('usage: cli.ts replay|live|agent [--tasks T01,T07] [--model id] [--record] [--out file] | compare <a> <b>');
      return EXIT.usage;
  }
}

process.exitCode = main();
