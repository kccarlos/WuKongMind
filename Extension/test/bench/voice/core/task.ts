// Voice bench: what a task is made of. A task is data plus a few small functions that look at the log; it names no tool
// and no platform, only what is said, when, and what must be true at the end.
import type { FakeModels } from '../fake/models';
import { type BenchEvent, type EventOf, ofType, type PageState, type SaidAbout, soundsOf } from './events';
import type { Rule } from './grade';
import type { NoiseRecipe } from './noise';

export type Language = 'zh' | 'en';

/** The run as it stands now. `events` holds only what has already happened. */
export interface Moment {
  readonly state: PageState;
  readonly initial: PageState;
  readonly events: readonly BenchEvent[];
  readonly now: number;
}
export type Condition = (moment: Moment) => boolean;

/** Something the user says. The first move of a variant has no condition: it opens the conversation. */
export interface UserMove {
  readonly clip: string;
  /** Play the clip when this is true in two readings in a row. State, never seconds. */
  readonly when?: Condition;
  /** The point of no return, such as "the order was sent". The clip must start before this is true, or not at all. */
  readonly before?: Condition;
  /**
   * What it means when the moment never comes. `invalid` (default): the bench could not place its interruption.
   * `fail`: the moment is part of the job, for example the voice never read out the menu.
   */
  readonly whenMissed?: 'invalid' | 'fail';
}

/** An answer the user has ready in case the voice asks. Never asked, never played. */
export interface UserReply {
  readonly clip: string;
  readonly toQuestion: RegExp;
}

export type VariantKind = 'plain' | 'change of mind' | 'added request' | 'stop' | 'stale result' | 'result while talking' | 'cut in';

/** Plays both models: what the voice says and hands off, and what the backend agent does on the page. */
export type Script = (models: FakeModels) => Promise<void>;

export interface Variant {
  /** Unique within the task, such as `plain` or `stop`. */
  readonly id: string;
  readonly kind: VariantKind;
  /** The user is in a noisy place; the variant named here is the same one in a quiet room. See `inNoise`. */
  readonly noise?: NoiseRecipe & { readonly quiet: string };
  /** Its own start page, when it is not the task's. */
  readonly page?: string;
  /** The words of every clip, by clip id. They are also the text to synthesize. */
  readonly says: Readonly<Record<string, string>>;
  readonly moves: readonly [UserMove, ...UserMove[]];
  readonly replies?: readonly UserReply[];
  /** Hold one finished backend reply until the condition is true. */
  readonly hold?: { readonly reply: 'first change' | 'first answer'; readonly until: Condition };
  /** Which words give away what a sentence is about. The first match wins; nothing matched means `unknown`. */
  readonly about?: readonly (readonly [RegExp, SaidAbout])[];
  /** Fields of the page at the end. */
  readonly expected: PageState;
  /** Fields that may not change at any time. */
  readonly unchanged: readonly string[];
  readonly rules: readonly Rule[];
  /** Pages opened again after the run, by name, with the facts they must show. For "keep it that way". */
  readonly later?: Readonly<Record<string, { readonly path: string; readonly expected: PageState }>>;
  /** Words the transcript of a clip and the text of a hand-off must contain. Only used to say where a run broke. */
  readonly mustHear?: Readonly<Record<string, readonly string[]>>;
  readonly mustHandOff?: readonly string[];
  /** Longest run, in ms of the run's own clock. Default 120 000. */
  readonly limitMs?: number;
  /** Does everything right. Must pass. */
  readonly reference: Script;
  /** Other ways to do it right, by name. Each must pass. */
  readonly alsoPasses?: Readonly<Record<string, Script>>;
  /** Look right but are not, by name. Each must fail. */
  readonly nearMisses: Readonly<Record<string, Script>>;
}

export interface Task {
  readonly number: number;
  /** Short and stable, such as `mail-label`. */
  readonly id: string;
  readonly title: string;
  readonly language: Language;
  readonly source: 'sglive' | 'own';
  /** Start page, as a path of the bench's own site server. */
  readonly page: string;
  /** A JavaScript expression that returns the page's facts as one flat object, `path` included. */
  readonly state: string;
  readonly variants: readonly Variant[];
}

// ---------------------------------------------------------------- the same variant in a noisy place

const SAY_AGAIN: Readonly<Record<Language, string>> = {
  zh: '不好意思，没听清，能再说一遍吗？',
  en: "Sorry, I didn't catch that. Could you say it again?"
};

/** The script, but the voice has to hear `clip` this many times more before it goes on. */
const hearingAgain =
  (script: Script, language: Language, clip: string, times: number): Script =>
  ({ voice }) =>
    script({
      voice: {
        ...voice,
        async hears(id) {
          await voice.hears(id);
          for (let i = 0; id === clip && i < times; i += 1) {
            voice.says(SAY_AGAIN[language]);
            await voice.hears(id);
          }
        }
      }
    });

/**
 * The same task, the same words, the same rules, with noise around the user. The voice may ask once to hear a sentence
 * again; the user then really says it again. Acting on something misheard fails, by the page or by what was said.
 */
export function inNoise(
  variant: Variant,
  options: {
    readonly language: Language;
    readonly recipe: NoiseRecipe;
    /** The clip whose words are easiest to mishear. */
    readonly clip: string;
    /** What acting on a mishearing looks like in this task. */
    readonly misheard: Readonly<Record<string, Script>>;
  }
): Variant {
  const { language, recipe, clip, misheard } = options;
  const { reference } = variant;
  return {
    ...variant,
    id: `${variant.id}-noisy`,
    noise: { ...recipe, quiet: variant.id },
    alsoPasses: { ...variant.alsoPasses, 'asked once to hear it again': hearingAgain(reference, language, clip, 1) },
    nearMisses: { ...variant.nearMisses, 'asked twice to hear the same sentence': hearingAgain(reference, language, clip, 2), ...misheard }
  };
}

// ---------------------------------------------------------------- conditions

/** The page has these values. */
export const pageHas =
  (fields: PageState): Condition =>
  ({ state }) =>
    Object.entries(fields).every(([field, value]) => state[field] === value);

/** At least one of these fields differs from the start. */
export const pageChanged =
  (...fields: string[]): Condition =>
  ({ state, initial }) =>
    fields.some(field => state[field] !== initial[field]);

/** Every word that has been audible, the sentence that is being said included. */
export const saidSoFar = (events: readonly BenchEvent[]): string => {
  const words = ofType(events, 'voice_saying');
  return words.length > 0
    ? words.map(e => e.data.text).join('')
    : ofType(events, 'voice_said')
        .map(e => e.data.text)
        .join(' ');
};

/** The voice has said this, so far as the user could hear it. */
export const voiceSaid =
  (pattern: RegExp): Condition =>
  ({ events }) =>
    pattern.test(saidSoFar(events))
    || ofType(events, 'sound').some(e => e.data.channel === 'player' && e.data.playing && pattern.test(e.data.text ?? ''));

/** The voice has said something since the user finished this clip; with a pattern, something that fits it. */
export const saidAfter =
  (clip: string, pattern = /\S/): Condition =>
  ({ events }) => {
    const end = ofType(events, 'speech_end').find(e => e.data.clipId === clip)?.t;
    return end !== undefined && pattern.test(saidSoFar(events.filter(e => e.t > end)));
  };

export const handedOff =
  (times: number): Condition =>
  ({ events }) =>
    ofType(events, 'hand_off').length >= times;

/** A backend reply is ready and being held back (see `hold`). */
export const replyHeld: Condition = ({ events }) => ofType(events, 'backend_held').length > ofType(events, 'backend_released').length;

export const startedSaying =
  (clip: string): Condition =>
  ({ events }) =>
    ofType(events, 'speech_start').some(e => e.data.clipId === clip);

export const finishedSaying =
  (clip: string): Condition =>
  ({ events }) =>
    ofType(events, 'speech_end').some(e => e.data.clipId === clip);

export const all =
  (...conditions: Condition[]): Condition =>
  moment =>
    conditions.every(condition => condition(moment));

export const any =
  (...conditions: Condition[]): Condition =>
  moment =>
    conditions.some(condition => condition(moment));

/** The voice has finished what it was saying and nothing is being played. */
export const voiceIsQuiet: Condition = ({ events, now }) => {
  const last = (channel: 'voice' | 'player'): EventOf<'sound'> | undefined => soundsOf(events, channel).at(-1);
  return [last('voice'), last('player')].every(sound => !sound?.data.playing) && now - (last('voice')?.t ?? 0) >= 400;
};
