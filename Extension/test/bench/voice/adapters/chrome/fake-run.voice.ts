// Voice bench: the free proof in the real extension. No key, no paid model, nothing beyond this machine.
//   1. audio path: a clip played into the side panel's microphone arrives at the live endpoint, twice;
//   2. every variant of every task, with the script that does everything right.
// A failed grade in step 2 is a finding about the extension and is only reported. What fails a test here is the bench:
// no browser, no sound, a crash.
//
// VOICE_BENCH_ONLY=milk-tea or milk-tea/stop,mail-label picks runs. VOICE_BENCH_MINUTES (default 10) is the time after
// which no further run is started.
import { existsSync } from 'node:fs';
import { test } from 'playwright/test';
import { ofType, readLog } from '../../core/events';
import type { Grade } from '../../core/grade';
import type { Task, Variant } from '../../core/task';
import { buildTimeline, renderTimeline } from '../../diagnose/timeline';
import { TASKS } from '../../tasks';
import { toy } from '../../tasks/toy';
import { type FakeSession, playFakeInChrome } from './fake-session';
import { type FakeRunResult, fileBase, saveResult } from './fake-summary';

const only = (process.env.VOICE_BENCH_ONLY ?? '')
  .split(',')
  .map(name => name.trim())
  .filter(Boolean);
const wanted = (task: Task, variant: Variant): boolean =>
  only.length === 0 || only.some(name => name === task.id || name === `${task.id}/${variant.id}`);
const deadline = Number(process.env.VOICE_BENCH_STARTED ?? Date.now()) + Number(process.env.VOICE_BENCH_MINUTES ?? 10) * 60_000;

/** Into the output of the job, folded: whoever reads it there need not download anything. */
function printTimeline(task: Task, variant: Variant, path: string, grade?: Grade): void {
  if (existsSync(path)) {
    const timeline = buildTimeline(readLog(path), { says: variant.says, ...(grade ? { grade } : {}) });
    console.log(`::group::timeline of ${task.id}/${variant.id}\n${renderTimeline(timeline)}\n::endgroup::`);
  }
}

async function play(task: Task, variant: Variant): Promise<FakeSession> {
  const started = Date.now();
  const save = (outcome: FakeRunResult['outcome'], reasons: readonly string[], remarks: readonly string[] = []): void => {
    saveResult({
      task: task.id,
      variant: variant.id,
      number: task.number,
      outcome,
      reasons,
      remarks,
      seconds: (Date.now() - started) / 1000
    });
    console.log(`${outcome.toUpperCase().padEnd(7)} ${task.id}/${variant.id}${reasons.length > 0 ? `: ${reasons.join('; ')}` : ''}`);
  };
  const path = `${fileBase(task.id, variant.id)}.jsonl`;
  try {
    const session = await playFakeInChrome(task, variant, variant.reference, path);
    if (session.grade.outcome !== 'pass') {
      printTimeline(task, variant, path, session.grade);
    }
    save(session.grade.outcome, session.grade.reasons, session.remarks);
    return session;
  } catch (error) {
    printTimeline(task, variant, path);
    save('error', [error instanceof Error ? error.message : String(error)]);
    throw error;
  }
}

test('audio path @audio', async () => {
  const [variant] = toy.variants;
  if (!variant) {
    throw new Error('the toy task has no variant');
  }
  const { events, grade } = await play(toy, variant);
  // The scripted voice hands off only once it has heard the first clip, and the second one is played because the page
  // changed. Reasons are printed with the result; here only the sound counts.
  if (ofType(events, 'hand_off').length === 0) {
    throw new Error(`the first clip did not arrive at the live endpoint: ${grade.reasons.join('; ')}`);
  }
  if (ofType(events, 'speech_end').length > 1 && ofType(events, 'voice_said').length === 0) {
    throw new Error(`the second clip or the answer did not get through: ${grade.reasons.join('; ')}`);
  }
});

test.describe('references', () => {
  for (const task of TASKS) {
    for (const variant of task.variants.filter(each => wanted(task, each))) {
      test(`${task.number} ${task.id} ${variant.id} @task`, async () => {
        if (Date.now() > deadline) {
          saveResult({
            task: task.id,
            variant: variant.id,
            number: task.number,
            outcome: 'not run',
            reasons: ['the time was up'],
            remarks: [],
            seconds: 0
          });
          test.skip(true, 'the time was up');
        }
        await play(task, variant);
      });
    }
  }
});
