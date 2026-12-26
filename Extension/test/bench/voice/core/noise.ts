// Voice bench: a noisy place around the user. The noise is there for the whole run, as in a car, and each clip is mixed
// with its own fixed stretch of it: the same recipe always gives the same samples, so a run can be repeated.
//
// The clean clip stays as it is and mixing moves nothing, so the times of its words hold for the noisy one too. The same
// variant is also run clean. Only that comparison tells whether the noise or the harness is to blame.
import type { Clip } from './audio';
import { resample } from './audio';

/** Noise the bench makes itself. `road`: tyres and engine, most of it low. `fan`: an even hiss with a hum. */
export type MadeNoise = 'road' | 'fan';

export interface NoiseRecipe {
  readonly sound: MadeNoise;
  /** How much louder the speech is than the noise. 20: a quiet car. 10: a motorway. 0: equally loud. */
  readonly snrDb: number;
  readonly seed: number;
}

/** A real recording in place of the made noise. It stays on the machine of whoever runs the bench. */
export interface NoiseRecording {
  readonly name: string;
  readonly sha256: string;
  readonly samples: Int16Array;
  readonly sampleRate: number;
}

/** What the log keeps: enough to make the same sound again. */
export interface NoiseFacts {
  readonly sound: string;
  readonly snrDb: number;
  readonly seed: number;
  readonly speechDb: number;
  readonly noiseDb: number;
  readonly sha256?: string;
}

export interface NoisyClips {
  readonly clips: ReadonlyMap<string, Clip>;
  /** The same noise at the same level without speech, to be played in a loop between the clips. */
  readonly bed: Clip;
  readonly facts: NoiseFacts;
}

const BED_SECONDS = 20;
const FRAME_MS = 20;
/** Frames quieter than this part of the loudest one are pauses and do not count as speech. */
const PAUSE = 0.1;

const rms = (samples: ArrayLike<number>, from = 0, to = samples.length): number => {
  let sum = 0;
  for (let i = from; i < to; i += 1) {
    sum += (samples[i] ?? 0) ** 2;
  }
  return Math.sqrt(sum / Math.max(1, to - from));
};
const db = (level: number): number => Math.round(20 * Math.log10(Math.max(level, 1e-3) / 32_768) * 10) / 10;

/** How loud somebody speaks, pauses left out. */
export function speechLevel(samples: Int16Array, sampleRate: number): number {
  const size = Math.round((FRAME_MS * sampleRate) / 1000);
  const frames: number[] = [];
  for (let start = 0; start + size <= samples.length; start += size) {
    frames.push(rms(samples, start, start + size));
  }
  const loudest = Math.max(0, ...frames);
  const spoken = frames.filter(level => level > loudest * PAUSE);
  return Math.sqrt(spoken.reduce((sum, level) => sum + level ** 2, 0) / Math.max(1, spoken.length));
}

/** mulberry32: small, and the same everywhere. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function make(sound: MadeNoise, seed: number, length: number, sampleRate: number): Float64Array {
  const next = random(seed);
  const samples = new Float64Array(length);
  const [keep, hiss, hum, humHz] = sound === 'road' ? [0.985, 0.06, 0.1, 85] : [0.6, 0.5, 0.15, 120];
  let low = 0;
  for (let i = 0; i < length; i += 1) {
    const white = next() * 2 - 1;
    low = keep * low + (1 - keep) * white * 6;
    // A lorry passes now and then: the level swells a little over some seconds.
    const swell = sound === 'road' ? 1 + 0.1 * Math.sin((2 * Math.PI * i) / (sampleRate * 7)) : 1;
    samples[i] = swell * (low + hiss * white + hum * Math.sin((2 * Math.PI * humHz * i) / sampleRate));
  }
  return samples;
}

const clamp = (value: number): number => Math.max(-32_768, Math.min(32_767, Math.round(value)));

/** One noise level for the whole variant: the car does not grow quieter because a sentence is quieter. */
export function addNoise(clips: readonly Clip[], recipe: NoiseRecipe, recording?: NoiseRecording): NoisyClips {
  const [first] = clips;
  if (!first) {
    throw new Error('no clips to add noise to');
  }
  const { sampleRate } = first;
  if (clips.some(clip => clip.sampleRate !== sampleRate)) {
    throw new Error('the clips of a variant must have one sample rate');
  }
  const length = BED_SECONDS * sampleRate;
  const source: ArrayLike<number> = recording
    ? resample(recording.samples, recording.sampleRate, sampleRate)
    : make(recipe.sound, recipe.seed, length, sampleRate);
  const sourceLevel = rms(source);
  if (source.length < sampleRate || sourceLevel === 0) {
    throw new Error('the noise recording is silent or shorter than a second');
  }
  const levels = clips.map(clip => speechLevel(clip.samples, sampleRate));
  const speech = Math.sqrt(levels.reduce((sum, level) => sum + level ** 2, 0) / levels.length);
  const noise = speech / 10 ** (recipe.snrDb / 20);
  const gain = noise / sourceLevel;
  const at = (i: number): number => (source[i % source.length] ?? 0) * gain;

  const mixed = new Map<string, Clip>();
  let offset = Math.floor(random(recipe.seed + 1)() * source.length);
  for (const clip of clips) {
    const from = offset;
    mixed.set(clip.id, { ...clip, samples: Int16Array.from(clip.samples, (sample, i) => clamp(sample + at(from + i))) });
    offset += clip.samples.length;
  }
  return {
    clips: mixed,
    bed: { id: 'noise', samples: Int16Array.from({ length: Math.min(length, source.length) }, (_, i) => clamp(at(i))), sampleRate },
    facts: {
      sound: recording?.name ?? recipe.sound,
      snrDb: recipe.snrDb,
      seed: recipe.seed,
      speechDb: db(speech),
      noiseDb: db(noise),
      ...(recording ? { sha256: recording.sha256 } : {})
    }
  };
}
