// Voice bench: what the two providers charge, in USD per million tokens, read on their own pages. A model that is not in
// here is not run: a cap means nothing without a price.
//
// Two unknowns are priced at the dearest rate that could apply, so that the cap holds:
// - Gemini Live reports some tokens without saying whether they are text or sound (seen in public samples; unanswered).
//   They count as sound.
// - Google's usage reports count the whole conversation again at every turn, and people who compared them with their bill
//   say that is what is charged. So every report is added up. What it took from its cache is counted in full too, though
//   Live 1 charges a twentieth for that: its real bill can be lower than the sum here.

export interface VoicePrices {
  readonly textIn: number;
  readonly audioIn: number;
  readonly imageIn: number;
  readonly textOut: number;
  readonly audioOut: number;
  readonly source: string;
  readonly readOn: string;
}

export interface BackendPrices {
  readonly input: number;
  readonly cacheWrite: number;
  readonly cacheRead: number;
  readonly output: number;
  readonly source: string;
  readonly readOn: string;
}

/** The one the extension uses. --voice-model takes any other one with a price. */
export const VOICE_MODEL = 'gemini-3.8-live';

export const VOICE_PRICES: Readonly<Record<string, VoicePrices>> = {
  'gemini-3.8-live': {
    textIn: 0.75,
    audioIn: 3,
    imageIn: 1,
    textOut: 4.5,
    audioOut: 12,
    source: 'https://ai.google.dev/gemini-api/docs/pricing',
    readOn: '2026-12-25'
  },
  // Same setup as 3.8 Live, without a thinking level: with one, Google refuses the scheduling of tool answers, which the
  // extension uses.
  'gemini-live-1': {
    textIn: 0.75,
    audioIn: 3,
    imageIn: 1,
    textOut: 4.5,
    audioOut: 12,
    source: 'https://aistudio.google.com/docs/models/gemini-live-1',
    readOn: '2026-12-27'
  }
};

export const BACKEND_PRICES: Readonly<Record<string, BackendPrices>> = {
  'claude-sonnet-5-5': {
    input: 2,
    // The five-minute cache, which is the one the extension uses.
    cacheWrite: 2.5,
    cacheRead: 0.1,
    output: 10,
    source: 'https://platform.claude.com/docs/en/about-claude/pricing',
    readOn: '2026-12-25'
  }
};

export interface TrialPrices {
  readonly voiceModel: string;
  readonly voice: VoicePrices;
  readonly backendModel: string;
  readonly backend: BackendPrices;
}

export function pricesFor(voiceModel: string, backendModel: string): TrialPrices {
  const voice = Object.hasOwn(VOICE_PRICES, voiceModel) ? VOICE_PRICES[voiceModel] : undefined;
  const backend = Object.hasOwn(BACKEND_PRICES, backendModel) ? BACKEND_PRICES[backendModel] : undefined;
  if (!voice || !backend) {
    throw new Error(
      `no price is known for ${voice ? backendModel : voiceModel}. Look it up and add it to trial/prices.ts; nothing was run.`
    );
  }
  return { voiceModel, voice, backendModel, backend };
}

/** Why a trial that began with one voice model cannot go on with another. Undefined: it is the same. */
export const otherVoiceModel = (before: string | undefined, now: string): string | undefined =>
  before === undefined || before === now
    ? undefined
    : `this trial began with the voice model ${before} and would go on with ${now}; the scores of the two would be mixed. `
      + `Resume with --voice-model ${before}, or start a new trial.`;

/**
 * What one run may cost at most. Not a guess: the meter ends a run that gets there. About twice an expensive run, because
 * a request is only sent if its worst case (the longest answer the extension allows, $0.32) still fits.
 */
export const WORST_RUN_USD = 1;

const MILLION = 1_000_000;
const NO_VOICE_COST = { textIn: 0, audioIn: 0, textOut: 0, audioOut: 0 };

/**
 * What one run may cost, as a range. Not measured: worked out from the length of the tasks and typical sizes of the two
 * models' prompts, to be replaced by the first trial's own numbers.
 */
export function expectedRunUsd({ voice, backend }: TrialPrices, freeVoice: boolean): { readonly low: number; readonly high: number } {
  const v = freeVoice ? NO_VOICE_COST : voice;
  const cost = (run: {
    turns: number;
    text: number;
    sound: number;
    spoken: number;
    steps: number;
    prompt: number;
    added: number;
    written: number;
  }): number =>
    (run.turns * (run.text * v.textIn + run.sound * v.audioIn)
      + run.spoken * v.audioOut
      + run.prompt * backend.cacheWrite
      + run.steps * (run.prompt * backend.cacheRead + run.added * backend.cacheWrite + run.written * backend.output))
    / MILLION;
  return {
    low: cost({ turns: 3, text: 4_000, sound: 1_000, spoken: 250, steps: 4, prompt: 20_000, added: 1_000, written: 300 }),
    high: cost({ turns: 10, text: 6_000, sound: 4_000, spoken: 1_500, steps: 15, prompt: 40_000, added: 2_000, written: 500 })
  };
}
