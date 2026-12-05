// Perf bench command line (test-only). Runs with Node's built-in TypeScript support: `node test/bench/perf/cli.ts …`.
//   cli.ts run [--runs 3] [--configs none,default,developer] [--out file.json]
//   cli.ts compare <before.json> <after.json> [--fail-on-regression]
// The package.json scripts bench:perf and bench:perf:compare wrap these. See ../README.md, "Perf bench".
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { EXIT } from '../scoring.ts';
import { PERF_SCHEMA, type PerfResult, comparePerf, hasPerfRegressions, renderPerfComparison } from './metrics.ts';

const EXTENSION_ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..', '..', '..');
const [command, ...rest] = process.argv.slice(2);

function flag(name: string): string | undefined {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
}
const has = (name: string): boolean => rest.includes(`--${name}`);

function readResult(path: string): PerfResult {
  const result = JSON.parse(readFileSync(path, 'utf8')) as PerfResult;
  if (result.schema !== PERF_SCHEMA) {
    throw new Error(`${path} is not a perf bench result (schema ${String(result.schema)})`);
  }
  return result;
}

function run(): number {
  const outFile = resolve(
    flag('out') ?? join(EXTENSION_ROOT, 'test-results', 'bench', `perf-${new Date().toISOString().replace(/[:.]/g, '-')}`, 'result.json')
  );
  // Like the agent bench: the locally installed Playwright with the current Node, never through pnpm.
  const cli = join(EXTENSION_ROOT, 'node_modules', 'playwright', 'cli.js');
  if (!existsSync(cli)) {
    console.error(`bench:perf: ${cli} is missing: run pnpm install in Extension/ first. Exit ${EXIT.infra}.`);
    return EXIT.infra;
  }
  if (!existsSync(join(EXTENSION_ROOT, 'dist', 'manifest.json'))) {
    console.error(`bench:perf: no dist/ build: run pnpm build first (bench:perf does). Exit ${EXIT.infra}.`);
    return EXIT.infra;
  }
  const result = spawnSync(process.execPath, [cli, 'test', '-c', 'test/bench/perf/playwright.perf.config.ts'], {
    cwd: EXTENSION_ROOT,
    env: {
      ...process.env,
      PERF_OUT: outFile,
      ...(flag('runs') ? { PERF_RUNS: flag('runs') } : {}),
      ...(flag('configs') ? { PERF_CONFIGS: flag('configs') } : {})
    },
    stdio: 'inherit'
  });
  if (result.error || result.status !== 0 || !existsSync(outFile)) {
    console.error(`bench:perf: the run did not finish (${result.error?.message ?? `exit ${result.status}`}). Exit ${EXIT.infra}.`);
    return EXIT.infra;
  }
  console.log(`bench:perf: done. Result: ${outFile}`);
  return EXIT.ok;
}

function main(): number {
  switch (command) {
    case 'run':
      return run();
    case 'compare': {
      const [before, after] = rest.filter(arg => !arg.startsWith('--'));
      if (!before || !after) {
        console.error('usage: cli.ts compare <before.json> <after.json> [--fail-on-regression]');
        return EXIT.usage;
      }
      const comparison = comparePerf(readResult(before), readResult(after));
      console.log(renderPerfComparison(comparison));
      return has('fail-on-regression') && hasPerfRegressions(comparison) ? EXIT.unexpected : EXIT.ok;
    }
    default:
      console.error(
        'usage: cli.ts run [--runs 3] [--configs none,default,developer] [--out file] | compare <a> <b> [--fail-on-regression]'
      );
      return EXIT.usage;
  }
}

process.exitCode = main();
