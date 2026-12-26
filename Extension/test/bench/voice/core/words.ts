// Voice bench: when each word of a clip is said. The times live in a file next to the clip (`ask.wav`, `ask.words.json`)
// and are written once, when the clip is made, by a tool that has the sound and the text. Nothing here guesses: a clip
// without such a file has no word times, because spreading the text evenly over the sound would look exact and be wrong.
import { type Clip, detectTones, GAP_MS, TONE_MS } from './audio';
import { type BenchEvent, ofType } from './events';

export const WORDS_SCHEMA = 'voice-bench-words/1';

export interface WordTime {
  readonly text: string;
  /** Milliseconds from the first sample of the clip. */
  readonly start: number;
  readonly end: number;
}

export interface ClipWords {
  readonly schema: typeof WORDS_SCHEMA;
  readonly clip: string;
  readonly language: 'zh' | 'en';
  /** What is said, with punctuation. */
  readonly text: string;
  /** `aligner`: the text was known, a tool found the times. `speech model`: the tool heard the text too, so it may be wrong. */
  readonly source: 'by hand' | 'aligner' | 'speech model';
  /** Name and version of the tool. */
  readonly tool?: string;
  /** One character of Chinese or one word of English each; Latin words and numbers stay whole. No punctuation. */
  readonly words: readonly WordTime[];
}

/**
 * The contract for a tool that finds the times: a command that is given the WAV, the text and the language as
 * `--wav <file> --text <text> --language <zh|en>` and prints a ClipWords as JSON. See diagnose/speech-tools.ts.
 */
export interface Aligner {
  readonly name: string;
  align(wavPath: string, text: string, language: 'zh' | 'en'): Promise<ClipWords>;
}

const HAN = /\p{Script=Han}/u;
const PIECE = String.raw`(?:(?!\p{Script=Han})[\p{L}\p{M}\p{N}])+`;
/** An apostrophe joins letters (don't); a point, comma or colon joins digits only (6.5, 1,000, 7:30). */
const WORD = new RegExp(String.raw`\p{Script=Han}|${PIECE}(?:(?:['’]|(?<=\p{N})[.,:](?=\p{N}))${PIECE})*`, 'gu');
const HYPHEN = /(?<=[\p{L}\p{N}])-(?=[\p{L}\p{N}])/gu;

/** The words of a text, as a sidecar has them. A hyphen separates two words. */
export function splitWords(text: string): string[] {
  return text.match(WORD) ?? [];
}

const letters = (text: string): string =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]/gu, '');

/** Where words end, counted in letters. */
function ends(words: readonly string[]): ReadonlySet<number> {
  return new Set(words.map((_, i) => letters(words.slice(0, i + 1).join('')).length));
}

/** Everything that is wrong with the word times of a clip; empty when they can be trusted to be about this clip. */
export function checkWords(words: ClipWords, clipMs?: number): string[] {
  const problems: string[] = [];
  let before = 0;
  for (const [i, word] of words.words.entries()) {
    const name = `word ${i + 1} "${word.text}"`;
    if (!Number.isFinite(word.start) || !Number.isFinite(word.end) || word.start < 0 || word.end <= word.start) {
      problems.push(`${name} has no valid time: ${word.start} to ${word.end}`);
    } else if (word.start < before) {
      problems.push(`${name} starts at ${word.start} ms, before the word in front of it ends (${before} ms)`);
    }
    if (clipMs !== undefined && word.end > clipMs) {
      problems.push(`${name} ends at ${word.end} ms, after the clip (${Math.round(clipMs)} ms)`);
    }
    before = Math.max(before, word.end);
    if (!letters(word.text) || splitWords(word.text).join('') !== word.text.replace(HYPHEN, '')) {
      problems.push(`${name} has a space or punctuation`);
    } else if ([...word.text].length > 1 && [...word.text].some(char => HAN.test(char))) {
      problems.push(`${name} is more than one Chinese character`);
    }
  }
  const [said, written] = [letters(words.words.map(word => word.text).join('')), letters(words.text)];
  if (said !== written) {
    problems.push(`the words say "${said}", the text says "${written}"`);
  } else {
    // Tools differ on "thirty-seven": one word or two are both fine.
    const found = ends(words.words.map(word => word.text));
    const allowed = ends(splitWords(words.text));
    const needed = ends(splitWords(words.text.replace(HYPHEN, '')));
    if ([...found].some(end => !allowed.has(end)) || [...needed].some(end => !found.has(end))) {
      problems.push('the text is split into other words than the bench uses (see splitWords)');
    }
  }
  return problems;
}

/** Reads a sidecar. Throws with every problem at once; pass the clip's length to check the times against it. */
export function parseWords(text: string, clipMs?: number): ClipWords {
  const value = JSON.parse(text) as Partial<ClipWords> | null;
  if (value?.schema !== WORDS_SCHEMA) {
    throw new Error(`not a words file: schema is ${JSON.stringify(value?.schema)}, expected "${WORDS_SCHEMA}"`);
  }
  const problems = [
    ...(typeof value.clip === 'string' && value.clip ? [] : ['clip is missing']),
    ...(value.language === 'zh' || value.language === 'en' ? [] : ['language must be zh or en']),
    ...(typeof value.text === 'string' ? [] : ['text is missing']),
    ...(['by hand', 'aligner', 'speech model'].includes(value.source ?? '')
      ? []
      : ['source must be "by hand", "aligner" or "speech model"']),
    ...(Array.isArray(value.words) && value.words.every(word => typeof (word as WordTime | null)?.text === 'string')
      ? []
      : ['words are missing'])
  ];
  const words = value as ClipWords;
  problems.push(...(problems.length === 0 ? checkWords(words, clipMs) : []));
  if (problems.length > 0) {
    throw new Error(`words of clip ${value.clip ?? '?'}: ${problems.join('; ')}`);
  }
  return words;
}

export const TONE_TOOL = 'toneClip';

/**
 * The words of a clip made by `toneClip`: its tone letters, with the times they were written at. They are NOT the words
 * of the task's text; whoever shows them has to say so (`tool` is TONE_TOOL).
 */
export function toneWords(clip: Clip): ClipWords {
  const tones = [...detectTones(clip.samples, clip.sampleRate)];
  const slot = TONE_MS + GAP_MS;
  return {
    schema: WORDS_SCHEMA,
    clip: clip.id,
    language: 'en',
    text: tones.join(' '),
    source: 'by hand',
    tool: TONE_TOOL,
    words: tones.map((text, i) => ({ text, start: i * slot, end: i * slot + TONE_MS }))
  };
}

/** A clip's second playing in a run has an id of its own (`yes#2`), but the same words. */
export const clipOf = (clipId: string): string => clipId.replace(/#\d+$/, '');

export interface SpokenWord extends WordTime {
  /** The clip as it was played, `#2` included. */
  readonly clipId: string;
  readonly index: number;
}

/**
 * Every word of a run at the time it was said, on the clock of the log. `speech_start` is the moment of the clip's first
 * sample, in Chrome and in Node (adapters/chrome/mic.ts), so a word is simply that plus its offset. A clip that was cut
 * off counts up to `speech_end`.
 */
export function wordsInRun(events: readonly BenchEvent[], sidecars: readonly ClipWords[]): SpokenWord[] {
  const words = new Map(sidecars.map(sidecar => [sidecar.clip, sidecar.words]));
  const over = new Map(ofType(events, 'speech_end').map(e => [e.data.clipId, e.t]));
  return ofType(events, 'speech_start')
    .flatMap(({ t, data: { clipId } }) =>
      (words.get(clipOf(clipId)) ?? []).map((word, index) => ({ text: word.text, start: t + word.start, end: t + word.end, clipId, index }))
    )
    .filter(word => word.start < (over.get(word.clipId) ?? Number.POSITIVE_INFINITY))
    .sort((a, b) => a.start - b.start);
}
