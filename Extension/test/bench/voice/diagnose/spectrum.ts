// Voice bench: a small radix-2 FFT. Enough for a spectrogram of a few seconds of speech.

export interface Spectrum {
  /** Power per bin, from 0 Hz up to half the sample rate. A full-scale sine has a peak of about 1. */
  readonly power: Float64Array;
  readonly hzPerBin: number;
}

const SIZE = 512;
const HANN = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / SIZE));
/** A Hann window halves the amplitude, and half of a real signal's power is in the mirrored bins. */
const SCALE = 32_768 * (SIZE / 4);

/** cos and sin of -2 pi k / n, for the first half of n. Computed once per length: a picture needs thousands of spectra. */
const turns = new Map<number, { readonly cos: Float64Array; readonly sin: Float64Array }>();
function turnsOf(n: number): { readonly cos: Float64Array; readonly sin: Float64Array } {
  const known = turns.get(n);
  if (known) {
    return known;
  }
  const angle = (k: number): number => (-2 * Math.PI * k) / n;
  const made = {
    cos: Float64Array.from({ length: n / 2 }, (_, k) => Math.cos(angle(k))),
    sin: Float64Array.from({ length: n / 2 }, (_, k) => Math.sin(angle(k)))
  };
  turns.set(n, made);
  return made;
}

/** In place, length a power of two. */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  const table = turnsOf(n);
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j] ?? 0, re[i] ?? 0];
      [im[i], im[j]] = [im[j] ?? 0, im[i] ?? 0];
    }
  }
  for (let length = 2; length <= n; length *= 2) {
    const half = length / 2;
    for (let k = 0; k < half; k += 1) {
      const cos = table.cos[(k * n) / length] ?? 0;
      const sin = table.sin[(k * n) / length] ?? 0;
      for (let start = k; start < n; start += length) {
        const other = start + half;
        const c = re[other] ?? 0;
        const d = im[other] ?? 0;
        const x = c * cos - d * sin;
        const y = c * sin + d * cos;
        re[other] = (re[start] ?? 0) - x;
        im[other] = (im[start] ?? 0) - y;
        re[start] = (re[start] ?? 0) + x;
        im[start] = (im[start] ?? 0) + y;
      }
    }
  }
}

/** The spectrum around one moment (ms). Beyond the ends of the line there is silence. */
export function spectrumAt({ samples, sampleRate }: { readonly samples: Int16Array; readonly sampleRate: number }, ms: number): Spectrum {
  const first = Math.round((ms * sampleRate) / 1000) - SIZE / 2;
  const re = new Float64Array(SIZE);
  const im = new Float64Array(SIZE);
  const power = new Float64Array(SIZE / 2);
  const hzPerBin = sampleRate / SIZE;
  let silent = true;
  for (let i = 0; i < SIZE; i += 1) {
    const sample = samples[first + i] ?? 0;
    silent &&= sample === 0;
    re[i] = sample * (HANN[i] ?? 0);
  }
  if (!silent) {
    fft(re, im);
    for (let i = 0; i < SIZE / 2; i += 1) {
      power[i] = ((re[i] ?? 0) ** 2 + (im[i] ?? 0) ** 2) / SCALE ** 2;
    }
  }
  return { power, hzPerBin };
}
