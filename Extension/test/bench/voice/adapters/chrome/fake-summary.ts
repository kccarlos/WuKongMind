// Voice bench: the results of the free runs in Chromium, as files (one per run, so that several workers can write them)
// and as one table.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const FAKE_DIR = resolve(import.meta.dirname, '../../../../../test-results/voice-bench');
const SUFFIX = '.result.json';

export interface FakeRunResult {
  readonly task: string;
  readonly variant: string;
  readonly number: number;
  /** `error`: the bench itself broke. `not run`: the time was up. */
  readonly outcome: 'pass' | 'fail' | 'invalid' | 'error' | 'not run';
  readonly reasons: readonly string[];
  readonly remarks: readonly string[];
  readonly seconds: number;
}

export const fileBase = (task: string, variant: string): string => join(FAKE_DIR, `${task}-${variant}`);

export function saveResult(result: FakeRunResult): void {
  mkdirSync(FAKE_DIR, { recursive: true });
  writeFileSync(`${fileBase(result.task, result.variant)}${SUFFIX}`, `${JSON.stringify(result, null, 2)}\n`);
}

export function readResults(dir = FAKE_DIR): FakeRunResult[] {
  return existsSync(dir)
    ? readdirSync(dir)
        .filter(name => name.endsWith(SUFFIX))
        .map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')) as FakeRunResult)
        .sort((a, b) => a.number - b.number || a.variant.localeCompare(b.variant))
    : [];
}

const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ');

export function renderFakeSummary(results: readonly FakeRunResult[]): string {
  const count = (outcome: FakeRunResult['outcome']): number => results.filter(result => result.outcome === outcome).length;
  const rows = results.map(({ task, variant, outcome, reasons, remarks, seconds }) => {
    const why = [...reasons, ...remarks].join('; ').slice(0, 400);
    return `| ${task} | ${variant} | ${outcome.toUpperCase()} | ${Math.round(seconds)} s | ${cell(why)} |`;
  });
  return [
    '## Voice bench: scripted models in the real extension',
    '',
    `${count('pass')} pass, ${count('fail')} fail, ${count('invalid')} invalid, ${count('error')} error, ${count('not run')} not run.`,
    '',
    'Each script does everything right, so a FAIL is a place where the real extension behaves unlike the bench expects:'
      + ' something to look at, not a broken build. Only an ERROR fails the job.',
    '',
    '| Task | Variant | Result | Time | Why |',
    '|---|---|---|---|---|',
    ...rows,
    ''
  ].join('\n');
}
