// Voice bench: every variant of every task in the real iPhone app, with scripted models. Free: no key, no paid model.
// Started by scripts/voice-bench-ios-cloud.sh on a cloud Mac. A failed grade is a finding about the app and is only
// reported; what fails here is the bench itself.
//
// VOICE_BENCH_UDID        the simulator, running, with the app installed
// VOICE_BENCH_APP         the app's bundle id
// VOICE_BENCH_ONLY        milk-tea or milk-tea/stop,mail-label picks runs
// VOICE_BENCH_RUNS        how often each is played (default 3)
// VOICE_BENCH_OUT         where results.json, report.md and the logs go
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'vitest';
import { measure } from '../../core/measure';
import { specOf } from '../../core/run';
import type { Script, Task, Variant } from '../../core/task';
import { TASKS } from '../../tasks';
import { playFakeOnIphone } from './fake-session';
import { PROBES } from './probes';
import { type IosResults, type IosRun, renderIosReport, summarize } from './report';
import { simulator } from './simulator';

const env = (name: string, otherwise?: string): string => {
  const value = process.env[name] ?? otherwise;
  if (!value) {
    throw new Error(`${name} is not set; this is started by scripts/voice-bench-ios-cloud.sh`);
  }
  return value;
};

/** The reference, and every other way to do it right: the app may have the tools for one and not for the other. */
const scriptsOf = (task: Task, variant: Variant): [string, Script][] => [
  ['reference', variant.reference],
  ...Object.entries(variant.alsoPasses ?? {}),
  ...Object.entries(probesOf(task, variant))
];
const probesOf = (task: Task, variant: Variant): Readonly<Record<string, Script>> => PROBES[`${task.id}/${variant.id}`] ?? {};

test('every task in the iPhone app', async () => {
  const device = simulator(env('VOICE_BENCH_UDID'), env('VOICE_BENCH_APP'));
  const out = resolve(env('VOICE_BENCH_OUT', resolve(import.meta.dirname, '../../../../../test-results/voice-bench-ios')));
  const times = Number(env('VOICE_BENCH_RUNS', '3'));
  const only = env('VOICE_BENCH_ONLY', 'all').split(',');
  const wanted = (task: Task, variant: Variant): boolean =>
    only.some(name => ['all', task.id, `${task.id}/${variant.id}`].includes(name.trim()));
  mkdirSync(out, { recursive: true });

  const runs: IosRun[] = [];
  const facts = {
    commit: env('VOICE_BENCH_COMMIT', 'unknown'),
    device: env('VOICE_BENCH_DEVICE', 'simulator'),
    startedAt: new Date().toISOString()
  };
  const save = (): void => {
    const results: IosResults = { version: 1, platform: 'ios', models: 'scripted', ...facts, runs, variants: summarize(runs) };
    writeFileSync(join(out, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);
    writeFileSync(join(out, 'report.md'), renderIosReport(results));
  };

  // Round by round, so that a machine that slows down does not hit one variant only.
  for (let round = 1; round <= times; round += 1) {
    for (const task of TASKS) {
      for (const variant of task.variants.filter(each => wanted(task, each))) {
        for (const [script, play] of scriptsOf(task, variant)) {
          const began = Date.now();
          const which = {
            task: task.id,
            variant: variant.id,
            number: task.number,
            script,
            run: round,
            probe: script in probesOf(task, variant)
          };
          const name = [task.id, variant.id, script === 'reference' ? '' : script.replace(/\W+/g, '-'), round].filter(Boolean).join('-');
          try {
            const { grade, events, noSuchTool, remarks } = await playFakeOnIphone(task, variant, play, device, join(out, `${name}.jsonl`));
            const { outcome, reasons, segment } = grade;
            const measures = measure(specOf(task, variant), events);
            runs.push({
              ...which,
              outcome,
              reasons,
              ...(segment ? { segment } : {}),
              noSuchTool,
              remarks,
              measures,
              seconds: (Date.now() - began) / 1000
            });
          } catch (error) {
            const why = error instanceof Error ? error.message : String(error);
            runs.push({ ...which, outcome: 'error', reasons: [why], noSuchTool: [], remarks: [], seconds: (Date.now() - began) / 1000 });
          }
          const last = runs.at(-1);
          console.log(
            `${last?.outcome.toUpperCase().padEnd(7)} ${name} ${Math.round(last?.seconds ?? 0)} s ${[...(last?.noSuchTool ?? []).map(tool => `no ${tool}`), ...(last?.reasons ?? []), ...(last?.remarks ?? [])].join('; ').slice(0, 500)}`
          );
          save();
        }
      }
    }
  }
  const broken = runs.filter(run => run.outcome === 'error');
  if (broken.length > 0 || runs.length === 0) {
    throw new Error(`the bench broke in ${broken.length} of ${runs.length} runs`);
  }
});
