// Voice bench: the course of the paid trial, one run after the other. No browser, clock or provider in here: `play` makes
// one attempt at one run, and the rest is bookkeeping that can be tested.
//
// Three things end a trial early: the money, a provider that keeps refusing, and a bench that keeps breaking. What was
// finished stays, and --resume goes on from there.
import { type BenchEvent, ofType } from '../core/events';
import type { Grade } from '../core/grade';
import type { NoiseFacts } from '../core/noise';
import type { Spending, StopReason } from './meter';
import { askedAgain, type NoiseFile } from './noise';
import { type PlannedRun, quietTwinOf } from './plan';

/** One attempt at one run. Exactly one of `grade`, `refused`, `stopped`, `hopeless` and `error` says how it ended. */
export interface Attempt {
  readonly spending: Spending;
  readonly events: readonly BenchEvent[];
  readonly remarks: readonly string[];
  readonly grade?: Grade;
  /** Quota or load. Says nothing about the product. */
  readonly refused?: string;
  readonly stopped?: StopReason;
  /** The key or the account does not work. */
  readonly hopeless?: string;
  /** The bench itself broke. */
  readonly error?: string;
}

export interface RunRecord {
  readonly id: string;
  readonly task: string;
  readonly kind: string;
  /** Missing in results from before it could be chosen: those are gemini-3.8-live. */
  readonly voiceModel?: string;
  readonly outcome: Grade['outcome'];
  readonly segment?: Grade['segment'];
  readonly reasons: readonly string[];
  readonly notes: readonly string[];
  readonly reportNeedsReview?: Grade['reportNeedsReview'];
  /** All attempts together. */
  readonly usd: number;
  readonly estimatedUsd: number;
  readonly tries: number;
  /** False: --resume plays it again. */
  readonly finished: boolean;
  /** Only for a run in noise. */
  readonly noise?: {
    /** The run to compare it with. */
    readonly quiet: string;
    readonly snrDb: number;
    /** As mixed. Missing when the run did not get that far. */
    readonly facts?: NoiseFacts;
    /** Sentences that the voice asked to hear again. */
    readonly askedAgain: number;
  };
}

export interface TrialState {
  readonly startedAt: string;
  /** One for the whole trial. */
  readonly voiceModel?: string;
  readonly spentUsd: number;
  /** Set aside while a run is under way. Still there when the process was killed; then it counts as spent. */
  readonly reservedUsd: number;
  readonly runs: readonly RunRecord[];
  /** The recording given with --noise. Missing: the bench made the noise itself. */
  readonly noise?: NoiseFile;
  /** Why the trial ended before its last run. */
  readonly ended?: string;
}

export interface TrialDeps {
  play(run: PlannedRun, budget: { readonly capLeftUsd: number; readonly attempt: number }): Promise<Attempt>;
  sleep(ms: number): Promise<void>;
  /** Called after every change, so that nothing is lost. */
  save(state: TrialState): void;
  say(line: string): void;
}

export interface TrialLimits {
  readonly capUsd: number;
  /** The most one run can cost; the meter ends a run there. */
  readonly worstRunUsd: number;
}

const WAITS_MS = [30_000, 60_000, 120_000, 240_000, 480_000];
const MAX_REFUSALS = 3;
const MAX_ERRORS = 3;

export const QUOTA_ADVICE =
  'Daily quotas start again at midnight Pacific time. They belong to the Google project (or the Anthropic organisation), so another key of the same one does not help. Go on later with --resume.';

export const freshTrial = (startedAt: string, voiceModel: string, noise?: NoiseFile): TrialState => ({
  startedAt,
  voiceModel,
  spentUsd: 0,
  reservedUsd: 0,
  runs: [],
  ...(noise ? { noise: { name: noise.name, sha256: noise.sha256 } } : {})
});
function noiseOf(run: PlannedRun, events: readonly BenchEvent[]): RunRecord['noise'] {
  const quiet = quietTwinOf(run);
  const { noise } = run.variant;
  const facts = ofType(events, 'noise')[0]?.data;
  return quiet && noise ? { quiet, snrDb: noise.snrDb, ...(facts ? { facts } : {}), askedAgain: askedAgain(events) } : undefined;
}
const usd = (value: number): string => `$${value.toFixed(2)}`;

export async function runTrial(plan: readonly PlannedRun[], limits: TrialLimits, before: TrialState, deps: TrialDeps): Promise<TrialState> {
  const { capUsd, worstRunUsd } = limits;
  const { ended: _ended, ...kept } = before;
  // A run that was cut off with the process counts as its worst case: nobody knows better.
  let state: TrialState = { ...kept, spentUsd: before.spentUsd + before.reservedUsd, reservedUsd: 0 };
  const update = (change: Partial<TrialState>): void => {
    state = { ...state, ...change };
    deps.save(state);
  };
  const record = (run: PlannedRun, result: Omit<RunRecord, 'id' | 'task' | 'kind'>): void =>
    update({
      runs: [
        ...state.runs.filter(each => each.id !== run.id),
        {
          id: run.id,
          task: run.task.id,
          kind: run.variant.kind,
          ...(state.voiceModel ? { voiceModel: state.voiceModel } : {}),
          ...result
        }
      ]
    });
  const stop = (reason: string): TrialState => {
    deps.say(`STOPPED: ${reason}`);
    update({ ended: reason });
    return state;
  };

  const todo = plan.filter(run => !state.runs.some(each => each.id === run.id && each.finished));
  let refusals = 0;
  let errorsInARow = 0;
  for (const [index, run] of todo.entries()) {
    let [tries, spent, estimated] = [0, 0, 0];
    for (;;) {
      if (state.spentUsd + worstRunUsd > capUsd) {
        return stop(
          `${usd(state.spentUsd)} spent, and one more run can cost up to ${usd(worstRunUsd)}: that could pass the cap of ${usd(capUsd)}. ${todo.length - index} run(s) left.`
        );
      }
      deps.say(`${index + 1}/${todo.length} ${run.id}${tries > 0 ? `, try ${tries + 1}` : ''}`);
      update({ reservedUsd: worstRunUsd });
      const attempt = await deps.play(run, { capLeftUsd: capUsd - state.spentUsd, attempt: tries + 1 });
      update({ spentUsd: state.spentUsd + attempt.spending.usd, reservedUsd: 0 });
      tries += 1;
      spent += attempt.spending.usd;
      estimated += attempt.spending.estimatedUsd;
      const noise = noiseOf(run, attempt.events);
      const sums = { usd: spent, estimatedUsd: estimated, tries, ...(noise ? { noise } : {}) };
      const unfinished = (reason: string): void =>
        record(run, { outcome: 'invalid', reasons: [reason], notes: attempt.remarks, ...sums, finished: false });

      if (attempt.hopeless) {
        unfinished(attempt.hopeless);
        return stop(`a provider turns this key or account down: ${attempt.hopeless}`);
      }
      if (attempt.stopped?.limit === 'cap') {
        unfinished(attempt.stopped.message);
        return stop(
          `${attempt.stopped.message} (${usd(state.spentUsd)} of ${usd(capUsd)}) in the middle of ${run.id}; the run does not count.`
        );
      }
      if (attempt.refused) {
        unfinished(attempt.refused);
        if (tries >= MAX_REFUSALS) {
          return stop(`${run.id} was refused ${tries} times: ${attempt.refused}. ${QUOTA_ADVICE}`);
        }
        const wait = WAITS_MS[Math.min(refusals, WAITS_MS.length - 1)] ?? 0;
        refusals += 1;
        deps.say(`  refused (${attempt.refused}); the whole run is played again in ${wait / 1000} s`);
        await deps.sleep(wait);
        continue;
      }
      if (attempt.error !== undefined) {
        unfinished(`the bench broke: ${attempt.error}`);
        errorsInARow += 1;
        deps.say(`  ERROR ${attempt.error}`);
        if (errorsInARow >= MAX_ERRORS) {
          return stop(`the bench broke in ${errorsInARow} runs in a row; the last time: ${attempt.error}`);
        }
        break;
      }
      errorsInARow = 0;
      const { grade } = attempt;
      if (attempt.stopped || !grade) {
        record(run, {
          outcome: 'invalid',
          reasons: [attempt.stopped?.message ?? 'no grade'],
          notes: attempt.remarks,
          ...sums,
          finished: true
        });
      } else {
        record(run, {
          outcome: grade.outcome,
          ...(grade.segment ? { segment: grade.segment } : {}),
          reasons: grade.reasons,
          notes: [...(grade.notes ?? []), ...attempt.remarks],
          ...(grade.reportNeedsReview ? { reportNeedsReview: grade.reportNeedsReview } : {}),
          ...sums,
          finished: true
        });
      }
      const last = state.runs.at(-1);
      deps.say(
        `  ${last?.outcome.toUpperCase()} ${usd(spent)}, ${usd(state.spentUsd)} in all${last?.reasons.length ? `: ${last.reasons.join('; ')}` : ''}`
      );
      break;
    }
  }
  return state;
}
