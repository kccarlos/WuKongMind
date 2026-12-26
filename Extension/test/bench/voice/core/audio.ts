// Voice bench: PCM16 mono audio without any library. WAV in and out, test clips made of tones, and a detector that reads
// the tones back. A tone clip is a word the bench can check: if "ACE" went into the microphone and "ACE" comes out of
// the socket, the audio path works, with no speech recogniser involved.

export interface Clip {
  readonly id: string;
  readonly samples: Int16Array;
  readonly sampleRate: number;
}

const WAV_HEADER_BYTES = 44;

export function encodeWav(samples: Int16Array, sampleRate: number): Uint8Array {
  const bytes = new Uint8Array(WAV_HEADER_BYTES + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const tag = (offset: number, text: string): void => bytes.set(new TextEncoder().encode(text), offset);
  tag(0, 'RIFF');
  view.setUint32(4, bytes.length - 8, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  bytes.set(pcmBytes(samples), WAV_HEADER_BYTES);
  return bytes;
}

/** Reads a PCM16 mono WAV. Other chunks (LIST and so on) are skipped; other formats are refused, not guessed. */
export function parseWav(bytes: Uint8Array): { readonly samples: Int16Array; readonly sampleRate: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number): string => new TextDecoder('latin1').decode(bytes.subarray(offset, offset + 4));
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') {
    throw new Error('not a WAV file');
  }
  let sampleRate = 0;
  for (let offset = 12; offset + 8 <= bytes.length; ) {
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (tag(offset) === 'fmt ') {
      const [format, channels, bits] = [view.getUint16(body, true), view.getUint16(body + 2, true), view.getUint16(body + 14, true)];
      if (format !== 1 || channels !== 1 || bits !== 16) {
        throw new Error(`need PCM16 mono, got format ${format}, ${channels} channel(s), ${bits} bits`);
      }
      sampleRate = view.getUint32(body + 4, true);
    } else if (tag(offset) === 'data') {
      if (sampleRate === 0) {
        throw new Error('WAV data comes before its format');
      }
      return { samples: pcmSamples(bytes.subarray(body, body + size)), sampleRate };
    }
    offset = body + size + (size % 2); // chunks are padded to an even length
  }
  throw new Error('WAV file has no data');
}

/** Int16 samples <-> little-endian bytes, the format on the wire. */
export function pcmBytes(samples: Int16Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, i) => {
    view.setInt16(i * 2, sample, true);
  });
  return bytes;
}

export function pcmSamples(bytes: Uint8Array): Int16Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Int16Array.from({ length: Math.floor(bytes.byteLength / 2) }, (_, i) => view.getInt16(i * 2, true));
}

/** Linear interpolation: enough for test tones and for playing a clip into a 44.1 or 48 kHz microphone. */
export function resample(samples: Int16Array, from: number, to: number): Int16Array {
  if (from === to) {
    return samples;
  }
  return Int16Array.from({ length: Math.floor((samples.length * to) / from) }, (_, i) => {
    const position = (i * from) / to;
    const left = Math.floor(position);
    const a = samples[left] ?? 0;
    const b = samples[left + 1] ?? a;
    return Math.round(a + (b - a) * (position - left));
  });
}

/** One letter per tone. All are multiples of 50 Hz, so each fits a whole number of cycles in a 20 ms window. */
const TONES: Readonly<Record<string, number>> = { A: 600, B: 750, C: 900, D: 1100, E: 1350, F: 1650, G: 2000, H: 2400 };
export const TONE_MS = 120;
export const GAP_MS = 60;

/** `toneClip('q1', 'ACE')`: three tones with a short silence after each. The same letters always give the same samples. */
export function toneClip(id: string, letters: string, sampleRate = 24_000): Clip {
  const toneLength = (TONE_MS * sampleRate) / 1000;
  const slot = ((TONE_MS + GAP_MS) * sampleRate) / 1000;
  const samples = new Int16Array(slot * letters.length);
  [...letters].forEach((letter, index) => {
    const frequency = TONES[letter];
    if (!frequency) {
      throw new Error(`no tone for "${letter}" (use ${Object.keys(TONES).join('')})`);
    }
    for (let i = 0; i < toneLength; i += 1) {
      samples[index * slot + i] = Math.round(10_000 * Math.sin((2 * Math.PI * frequency * i) / sampleRate));
    }
  });
  return { id, samples, sampleRate };
}

/** Goertzel: how much of the window's energy is at one frequency, 0 (none) to 1 (a pure tone). */
function shareAt(window: Int16Array, frequency: number, sampleRate: number, energy: number): number {
  const coefficient = 2 * Math.cos((2 * Math.PI * frequency) / sampleRate);
  let previous = 0;
  let beforePrevious = 0;
  for (const sample of window) {
    const current = sample + coefficient * previous - beforePrevious;
    beforePrevious = previous;
    previous = current;
  }
  const power = previous ** 2 + beforePrevious ** 2 - coefficient * previous * beforePrevious;
  return (2 * power) / (window.length * energy);
}

const WINDOW_MS = 20;
const MIN_WINDOWS = 3; // a tone fills about six windows; a click or a boundary fills one or two
const MIN_SHARE = 0.6; // relative to the window's own energy, so the clip's level does not matter
const MIN_RMS = 60; // about -55 dBFS: quieter than this is silence

/** One of the test tones is in here, whatever else is. */
export function hasTone(samples: Int16Array, sampleRate: number): boolean {
  const size = Math.round((WINDOW_MS * sampleRate) / 1000);
  for (let start = 0; start + size <= samples.length; start += size) {
    const window = samples.subarray(start, start + size);
    const energy = window.reduce((sum, sample) => sum + sample ** 2, 0);
    if (Math.sqrt(energy / size) >= MIN_RMS && Object.values(TONES).some(tone => shareAt(window, tone, sampleRate, energy) >= MIN_SHARE)) {
      return true;
    }
  }
  return false;
}

/** Reads the tone letters back from a stream, in order. Speech, noise and silence give no letters. */
export function detectTones(samples: Int16Array, sampleRate: number): string {
  const size = Math.round((WINDOW_MS * sampleRate) / 1000);
  let found = '';
  let current = '';
  let run = 0;
  for (let start = 0; start + size <= samples.length; start += size) {
    const window = samples.subarray(start, start + size);
    const energy = window.reduce((sum, sample) => sum + sample ** 2, 0);
    const letter =
      Math.sqrt(energy / size) < MIN_RMS
        ? ''
        : (Object.keys(TONES).find(name => shareAt(window, TONES[name] ?? 0, sampleRate, energy) >= MIN_SHARE) ?? '');
    run = letter === current ? run + 1 : 1;
    current = letter;
    if (letter && run === MIN_WINDOWS) {
      found += letter;
    }
  }
  return found;
}
