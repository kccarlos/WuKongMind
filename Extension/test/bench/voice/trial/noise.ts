// Voice bench: the noisy runs of the paid trial. A real recording from outside the repository, and what a noisy run says
// next to its quiet twin: the same words and the same rules without the noise.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseWav } from '../core/audio';
import { type BenchEvent, byTime } from '../core/events';
import { asksToRepeat } from '../core/language';
import type { NoiseRecording } from '../core/noise';
import type { RunRecord } from './loop';

const SHORTEST_MS = 1_000;
/** The recording is turned up to the level of the variant. From something this quiet, only rounding errors would come out. */
const QUIET = 50;

/** `--noise`. Throws when the file cannot be used. */
export function loadNoise(path: string): NoiseRecording {
  const name = basename(path);
  const refuse = (why: string): Error => new Error(`the noise recording ${name} cannot be used: ${why}.`);
  if (!existsSync(path)) {
    throw refuse('there is no such file');
  }
  const bytes = readFileSync(path);
  let sound: ReturnType<typeof parseWav>;
  try {
    sound = parseWav(bytes);
  } catch (error) {
    throw refuse(error instanceof Error ? error.message : String(error));
  }
  const ms = (sound.samples.length * 1000) / sound.sampleRate;
  if (!(ms >= SHORTEST_MS)) {
    throw refuse(`it is ${Math.round(ms)} ms long, it needs 1 s or more`);
  }
  if (!sound.samples.some(sample => Math.abs(sample) > QUIET)) {
    throw refuse('it is silent, or nearly so');
  }
  return { name, sha256: createHash('sha256').update(bytes).digest('hex'), ...sound };
}

export type NoiseFile = Pick<NoiseRecording, 'name' | 'sha256'>;
const nameOf = (noise: NoiseFile | undefined): string =>
  noise ? `${noise.name} (sha256 ${noise.sha256.slice(0, 12)})` : 'the noise that the bench makes';

/** Why a trial that began with one noise cannot go on with another. Undefined: it is the same. */
export const otherNoise = (before: NoiseFile | undefined, now: NoiseFile | undefined): string | undefined =>
  before?.sha256 === now?.sha256
    ? undefined
    : `this trial began with ${nameOf(before)} and would go on with ${nameOf(now)}; the runs could not be compared. ${
        before ? `Resume with --noise and that file` : 'Resume without --noise'
      }, or start a new trial.`;

/** How many of the user's sentences the voice asked to hear again, counted as the grader counts them. */
export function askedAgain(events: readonly BenchEvent[]): number {
  let times = 0;
  let mayCount = false;
  for (const event of byTime(events)) {
    if (event.type === 'speech_end') {
      mayCount = true;
    } else if (mayCount && event.type === 'voice_said' && asksToRepeat(event.data.text, true)) {
      times += 1;
      mayCount = false;
    }
  }
  return times;
}

export interface PairReading {
  readonly pointsTo: 'the noise' | 'the harness' | 'chance' | 'nothing' | 'holds';
  readonly text: string;
}
type Side = Pick<RunRecord, 'outcome' | 'segment' | 'finished'> | undefined;

/** What the two results say together. One run each: a direction to look in, not a proof. */
export function readPair(quiet: Side, noisy: Side): PairReading {
  const [without, within] = [quiet, noisy].map(run => (run?.finished ? run.outcome : undefined));
  if (!without || !within) {
    return { pointsTo: 'nothing', text: `cannot tell: the ${without ? 'noisy' : 'quiet'} run is missing or not finished` };
  }
  if (without === 'invalid' || within === 'invalid') {
    return { pointsTo: 'nothing', text: `cannot tell: the ${without === 'invalid' ? 'quiet' : 'noisy'} run is invalid` };
  }
  if (without === 'pass') {
    return within === 'pass'
      ? { pointsTo: 'holds', text: 'holds at this noise level' }
      : { pointsTo: 'the noise', text: 'the noise: the recording is too hard, or the hearing too weak' };
  }
  if (within === 'pass') {
    return { pointsTo: 'chance', text: 'chance: noise does not help, so play both more often' };
  }
  const onlyNoisyMisheard = noisy?.segment === 'hear' && quiet?.segment !== 'hear';
  return {
    pointsTo: 'the harness',
    text: `the harness or the model, not the noise: it fails without it too${
      onlyNoisyMisheard ? '. Only the noisy run broke at hearing, so look at the noise again once the quiet run passes' : ''
    }`
  };
}
