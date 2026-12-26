// Voice bench: measures PCM16 sound. Plain arithmetic, no model and no library: how loud, how long, where it is quiet,
// where it is damaged, and who talks over whom. It cannot tell what is said or how it sounds to a person.
//
// A run in noise has no silence to measure against. There the log says when the user spoke, everything else is noise, and
// speech is what rises above it. Loudness is then compared without the rumble below 300 Hz, where a car or a fan is loud
// and speech has little to lose: speech as loud as the road is hidden in the plain numbers and clear without the rumble.
import { type Spectrum, spectrumAt } from './spectrum';

export interface Line {
  readonly samples: Int16Array;
  readonly sampleRate: number;
}

/** A piece of time, in ms from the first sample. */
export interface Span {
  readonly start: number;
  readonly end: number;
}

export interface SoundReport {
  readonly ms: number;
  readonly sampleRate: number;
  /** dBFS; undefined when every sample is zero. */
  readonly peakDb?: number;
  readonly rmsDb?: number;
  /** Mean of all samples as a share of full scale. A healthy recording is within 0.01 of zero. */
  readonly dcOffset: number;
  /** Loudness of the quiet parts. Undefined when no part is clearly quieter than the rest, or all quiet parts are zero. */
  readonly noiseFloorDb?: number;
  /** Share of the time that is exactly zero, as only made or muted sound is. */
  readonly zeroShare: number;
  /** Above this a window of `judged` counts as sound. */
  readonly thresholdDb: number;
  /** The sound that thresholdDb is about: the line itself, or the line without its rumble when it is noisy on purpose. */
  readonly judged: Line;
  /** Only for a line that is noisy on purpose. */
  readonly inNoise?: {
    /** A word that is no louder than this in `judged` cannot be told from the noise. */
    readonly hidesBelowDb: number;
    /** How far each clip stands above the noise, in dB of the line itself. Undefined: it does not. */
    readonly clips: readonly { readonly clip: Span; readonly db?: number }[];
    /** Exactly zero, though noise never stops: sound was lost or came late. */
    readonly dead: readonly Span[];
  };
  readonly loudness: { readonly windowMs: number; readonly db: readonly (number | undefined)[] };
  /** In noise: one stretch per clip, because a pause cannot be told from a soft word. */
  readonly sounding: readonly Span[];
  /** Quiet between two sounding stretches, at least MIN_PAUSE_MS long. */
  readonly pauses: readonly Span[];
  /** Tops cut flat: at least four equal samples in a row at the loudest level of the file. */
  readonly clipping: { readonly count: number; readonly levelDb?: number; readonly places: readonly Span[] };
  /** Sounding, but without the peaks of a voice or tone: hiss, wind, static. */
  readonly noisy: readonly Span[];
  /** One sample jumps far more than its neighbours: a cut in the middle of a wave. */
  readonly clicks: readonly number[];
  /** The level of the sounding parts changes by 15 dB or more from one 100 ms to the next. */
  readonly levelJumps: readonly { readonly at: number; readonly db: number }[];
}

const WINDOW_MS = 20;
/** Shorter gaps belong to the speech: stop consonants and breaths. */
export const MIN_PAUSE_MS = 200;
const MIN_SOUND_MS = 40;
const FULL_SCALE = 32_768;
const FLAT_RUN = 4;
/** White noise is near 0.56, a voice or a tone below 0.1. */
const NOISY_FLATNESS = 0.3;
const MIN_NOISY_MS = 100;
const RUMBLE_HZ = 300;
/** Speech has to be this much louder than the loudest twentieth of the noise. No made noise gets there by itself. */
const ABOVE_NOISE_DB = 3;
/** The noise of a clip and the noise around it are two pieces, so there is a jump where they meet, up to one frame late. */
const SEAM_MS = 60;

const db = (amplitude: number): number | undefined => (amplitude > 0 ? 20 * Math.log10(amplitude / FULL_SCALE) : undefined);
const quantile = (values: readonly number[], q: number): number | undefined =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))];

function rms(samples: Int16Array): number {
  let sum = 0;
  for (const sample of samples) {
    sum += sample * sample;
  }
  return samples.length > 0 ? Math.sqrt(sum / samples.length) : 0;
}

/** Loudness between two times, in dBFS. */
export function levelBetween({ samples, sampleRate }: Line, { start, end }: Span): number | undefined {
  return db(rms(samples.subarray(Math.round((start * sampleRate) / 1000), Math.round((end * sampleRate) / 1000))));
}

/** Joins spans that are closer than `gapMs` and drops what is then shorter than `minMs`. */
function joined(spans: readonly Span[], gapMs: number, minMs: number): Span[] {
  const result: Span[] = [];
  for (const span of spans) {
    const last = result.at(-1);
    if (last && span.start - last.end < gapMs) {
      result[result.length - 1] = { start: last.start, end: Math.max(last.end, span.end) };
    } else {
      result.push(span);
    }
  }
  return result.filter(span => span.end - span.start >= minMs);
}

function clippingOf({ samples, sampleRate }: Line, counts: (place: Span) => boolean): SoundReport['clipping'] {
  let [top, bottom] = [0, 0];
  for (const sample of samples) {
    top = Math.max(top, sample);
    bottom = Math.min(bottom, sample);
  }
  const places: Span[] = [];
  let count = 0;
  // Quiet sound has few steps, so equal samples mean nothing there.
  for (const level of [top, bottom].filter(value => Math.abs(value) >= FULL_SCALE / 10)) {
    let run = 0;
    for (let i = 0; i <= samples.length; i += 1) {
      if (i < samples.length && Math.abs((samples[i] ?? 0) - level) <= 1) {
        run += 1;
        continue;
      }
      const place = { start: ((i - run) * 1000) / sampleRate, end: (i * 1000) / sampleRate };
      if (run >= FLAT_RUN && counts(place)) {
        count += 1;
        places.push(place);
      }
      run = 0;
    }
  }
  const levelDb = count > 0 ? db(Math.max(top, -bottom)) : undefined;
  return {
    count,
    ...(levelDb === undefined ? {} : { levelDb }),
    places: joined(
      places.sort((a, b) => a.start - b.start),
      50,
      0
    )
  };
}

function clicksOf({ samples, sampleRate }: Line): number[] {
  const around = Math.round(sampleRate * 0.005);
  const jump = (i: number): number => Math.abs((samples[i] ?? 0) - (samples[i - 1] ?? 0));
  const found: number[] = [];
  for (let i = 1; i < samples.length; i += 1) {
    if (jump(i) < 3_000) {
      continue;
    }
    let [sum, n] = [0, 0];
    for (let k = Math.max(1, i - around); k <= Math.min(samples.length - 1, i + around); k += 1) {
      if (Math.abs(k - i) > 1) {
        sum += jump(k) ** 2;
        n += 1;
      }
    }
    const at = (i * 1000) / sampleRate;
    if (jump(i) > 8 * Math.sqrt(sum / Math.max(1, n)) && at - (found.at(-1) ?? Number.NEGATIVE_INFINITY) > 5) {
      found.push(at);
    }
  }
  return found;
}

/** Geometric over arithmetic mean of the power between 100 Hz and 7 kHz: 0 for one tone, about 0.56 for white noise. */
function flatness({ power, hzPerBin }: Spectrum): number {
  const band = power.slice(Math.ceil(100 / hzPerBin), Math.floor(7_000 / hzPerBin));
  const mean = band.reduce((sum, value) => sum + value, 0) / band.length;
  return mean > 0 ? Math.exp(band.reduce((sum, value) => sum + Math.log(value + 1e-9), 0) / band.length) / mean : 0;
}

/** Without what is below 300 Hz: a Butterworth high-pass of second order. */
function withoutRumble({ samples, sampleRate }: Line): Line {
  const w = Math.tan((Math.PI * RUMBLE_HZ) / sampleRate);
  const scale = 1 / (1 + Math.SQRT2 * w + w * w);
  const [a1, a2] = [2 * scale * (w * w - 1), scale * (1 - Math.SQRT2 * w + w * w)];
  let [x1, x2, y1, y2] = [0, 0, 0, 0];
  const filtered = Int16Array.from(samples, x => {
    const y = scale * (x - 2 * x1 + x2) - a1 * y1 - a2 * y2;
    [x2, x1, y2, y1] = [x1, x, y1, y];
    return Math.max(-FULL_SCALE, Math.min(FULL_SCALE - 1, Math.round(y)));
  });
  return { samples: filtered, sampleRate };
}

const touches = (a: Span, b: Span): boolean => a.start < b.end && b.start < a.end;
const powerOf = (levels: readonly (number | undefined)[]): number =>
  levels.reduce<number>((sum, level) => sum + (level === undefined ? 0 : 10 ** (level / 10)), 0) / Math.max(1, levels.length);

/** `noisyClips`: only for a line that is noisy on purpose: when the user spoke, from the log. */
export function measure(line: Line, noisyClips?: readonly Span[]): SoundReport {
  const { samples, sampleRate } = line;
  const ms = (samples.length * 1000) / sampleRate;
  const size = Math.round((WINDOW_MS * sampleRate) / 1000);
  const windowsOf = (sound: Int16Array): (number | undefined)[] =>
    Array.from({ length: Math.floor(sound.length / size) }, (_, i) => db(rms(sound.subarray(i * size, (i + 1) * size))));
  const windows = windowsOf(samples);
  const judged = noisyClips ? withoutRumble(line) : line;
  const levelsOf = noisyClips ? windowsOf(judged.samples) : windows;
  const spanOf = (i: number): Span => ({ start: i * WINDOW_MS, end: (i + 1) * WINDOW_MS });
  const onlyNoise = (i: number): boolean =>
    windows[i] !== undefined
    && noisyClips?.some(({ start, end }) => touches(spanOf(i), { start: start - SEAM_MS, end: end + SEAM_MS })) === false;

  const heard = windows.filter(level => level !== undefined);
  const loudest = quantile(heard, 0.95);
  const quietest = quantile(heard, 0.1);
  const bedPower = powerOf(windows.filter((_, i) => onlyNoise(i)));
  const noiseFloorDb = noisyClips
    ? bedPower > 0
      ? 10 * Math.log10(bedPower)
      : undefined
    : loudest !== undefined && quietest !== undefined && loudest - quietest >= 10
      ? quietest
      : undefined;
  const hidesBelowDb =
    quantile(
      levelsOf.flatMap((level, i) => (level !== undefined && onlyNoise(i) ? [level] : [])),
      0.95
    ) ?? -50;
  const thresholdDb = Math.max(
    -50,
    noisyClips
      ? hidesBelowDb + ABOVE_NOISE_DB
      : noiseFloorDb === undefined
        ? (loudest ?? 0) - 30
        : Math.min(noiseFloorDb + 10, (loudest ?? 0) - 6)
  );

  const loud = levelsOf.map((level, i) => {
    const isLoud = level !== undefined && level > thresholdDb;
    return isLoud && (!noisyClips || noisyClips.some(clip => touches(spanOf(i), { start: clip.start, end: clip.end + SEAM_MS })));
  });
  const stretches = joined(
    loud.flatMap((isLoud, i) => (isLoud ? [spanOf(i)] : [])),
    MIN_PAUSE_MS,
    MIN_SOUND_MS
  );
  const within = (clip: Span): Span[] => stretches.filter(span => touches(span, clip));
  const sounding = noisyClips
    ? noisyClips.flatMap(clip => {
        const [first, last] = [within(clip)[0], within(clip).at(-1)];
        return first && last ? [{ start: first.start, end: last.end }] : [];
      })
    : stretches;
  const noisy = joined(
    loud.flatMap((isLoud, i) => (isLoud && flatness(spectrumAt(judged, (i + 0.5) * WINDOW_MS)) > NOISY_FLATNESS ? [spanOf(i)] : [])),
    WINDOW_MS + 1,
    MIN_NOISY_MS
  );

  const levels = levelsOf.flatMap((level, i) => (loud[i] && level !== undefined ? [{ at: i * WINDOW_MS, level }] : []));
  const middle = (from: number): number =>
    quantile(
      levels.slice(from, from + 5).map(window => window.level),
      0.5
    ) ?? 0;
  const levelJumps: { at: number; db: number }[] = [];
  for (let i = 5; i + 5 <= levels.length; i += 1) {
    const step = middle(i) - middle(i - 5);
    const at = levels[i]?.at ?? 0;
    if (Math.abs(step) >= 15 && at - (levelJumps.at(-1)?.at ?? Number.NEGATIVE_INFINITY) > 200) {
      levelJumps.push({ at, db: step });
    }
  }

  const windowMs = Math.max(100, Math.ceil(ms / 30 / 100) * 100);
  let sum = 0;
  let peak = 0;
  for (const sample of samples) {
    sum += sample;
    peak = Math.max(peak, Math.abs(sample));
  }
  const [peakDb, rmsDb] = [db(peak), db(rms(samples))];
  const overNoise = (clip: Span): number | undefined => {
    const power = powerOf(windows.filter((_, i) => loud[i] && touches(spanOf(i), clip))) - bedPower;
    return power > 0 && bedPower > 0 ? 10 * Math.log10(power / bedPower) : undefined;
  };
  const [firstSound, lastSound] = [windows.findIndex(level => level !== undefined), windows.findLastIndex(level => level !== undefined)];
  const clicks = clicksOf(line);
  return {
    ms,
    sampleRate,
    ...(peakDb === undefined ? {} : { peakDb }),
    ...(rmsDb === undefined ? {} : { rmsDb }),
    dcOffset: samples.length > 0 ? sum / samples.length / FULL_SCALE : 0,
    ...(noiseFloorDb === undefined ? {} : { noiseFloorDb }),
    zeroShare: windows.length > 0 ? windows.filter(level => level === undefined).length / windows.length : 0,
    thresholdDb,
    judged,
    ...(noisyClips
      ? {
          inNoise: {
            hidesBelowDb,
            clips: noisyClips.map(clip => {
              const above = overNoise(clip);
              return { clip, ...(above === undefined ? {} : { db: above }) };
            }),
            dead: joined(
              windows.flatMap((level, i) => (level === undefined && i > firstSound && i < lastSound ? [spanOf(i)] : [])),
              WINDOW_MS + 1,
              MIN_SOUND_MS
            )
          }
        }
      : {}),
    loudness: {
      windowMs,
      db: Array.from({ length: Math.ceil(ms / windowMs) }, (_, i) => levelBetween(line, { start: i * windowMs, end: (i + 1) * windowMs }))
    },
    sounding,
    pauses: sounding.slice(1).map((span, i) => ({ start: sounding[i]?.end ?? 0, end: span.start })),
    // Between the clips, damage would be damage to the noise. Nobody has to understand that.
    clipping: clippingOf(line, place => noisyClips?.some(clip => touches(place, clip)) ?? true),
    noisy,
    // The same for clicks, and at the ends of a clip two pieces of noise meet.
    clicks: noisyClips ? clicks.filter(at => noisyClips.some(clip => at > clip.start + SEAM_MS && at < clip.end - SEAM_MS)) : clicks,
    levelJumps
  };
}

export interface Turn {
  readonly user: Span;
  /** The voice was sounding when the user began: how long it went on, from the user's first and from their last sound. */
  readonly talkedOver?: { readonly afterStart: number; readonly afterEnd: number };
  /** From the user's last sound to the first new sound of the voice, unless the user speaks again first. */
  readonly answerAfter?: number;
}

/** Two lines of one run, on the same clock. */
export function measureTurns(
  user: SoundReport,
  voice: SoundReport
): { readonly turns: readonly Turn[]; readonly together: readonly Span[] } {
  const together = user.sounding.flatMap(u =>
    voice.sounding
      .map(v => ({ start: Math.max(u.start, v.start), end: Math.min(u.end, v.end) }))
      .filter(span => span.end - span.start >= MIN_SOUND_MS)
  );
  const turns = user.sounding.map((span, i): Turn => {
    const during = voice.sounding.find(v => v.start < span.start && v.end > span.start);
    const next = voice.sounding.find(v => v !== during && v.start >= span.start);
    const until = user.sounding[i + 1]?.start ?? Number.POSITIVE_INFINITY;
    return {
      user: span,
      ...(during ? { talkedOver: { afterStart: during.end - span.start, afterEnd: during.end - span.end } } : {}),
      ...(next && next.start < until ? { answerAfter: next.start - span.end } : {})
    };
  });
  return { turns, together };
}
