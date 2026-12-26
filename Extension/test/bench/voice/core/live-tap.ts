// Voice bench: turns the Gemini Live wire into events. Whatever carries the frames (a fake model, a proxy in front of
// the real one, on any platform) hands each frame to this tap, so a fake run and a real run are read the same way.
//
// Time is the hard part. The model sends sound faster than it is played, and the words of a sentence come with its
// sound. So the tap keeps the clock of the playback: a sentence is logged when the user would hear it, and what an
// interruption cuts off is never logged as said.
import type { Clock } from './clock';
import { brief, type EventLog, ofType, type SaidAbout } from './events';
import { sentencesIn, simplified } from './language';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const objects = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);

export interface LiveTap {
  /** A frame the model sent to the product. */
  fromModel(frame: unknown): void;
  /** A frame the product sent to the model. */
  fromProduct(frame: unknown): void;
  /** Logs what has become audible since the last call. Call it at every tick and before reading the log. */
  tick(): void;
}

export interface TapOptions {
  readonly log: EventLog;
  readonly clock: Clock;
  readonly about?: readonly (readonly [RegExp, SaidAbout])[];
  /** The path of the page the product is on, for telling which page the voice model read. */
  readonly pagePath?: () => string;
}

/** Tools of the voice model whose result is the content of a page. */
const READING_TOOLS = new Set(['read_page', 'read_topic', 'summarize_topic', 'read_post', 'browse_open']);

const secondsOf = (mimeType: string, base64: string): number => {
  const rate = Number(/rate=(\d+)/.exec(mimeType)?.[1] ?? 24_000);
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return (base64.length * 3) / 4 / 2 / rate - padding / 2 / rate;
};

/**
 * Words that came in one frame, and when and how long their sound is played. The two may come in one frame or in frames of
 * their own, in either order: words take the sound since the last words, or, if there is none, the sound that follows.
 */
interface Piece {
  readonly text: string;
  at: number;
  ms: number;
  /** The words came before any sound. Nobody hears them until it comes. */
  mute: boolean;
  /** How many characters have been audible so far. */
  heard: number;
}
interface Sentence {
  readonly pieces: Piece[];
}
const startOf = (sentence: Sentence): number => sentence.pieces[0]?.at ?? Number.POSITIVE_INFINITY;
const textOf = (sentence: Sentence): string => sentence.pieces.map(piece => piece.text).join('');
/** How long a sentence without a full stop may still grow after its sound is over. */
const UNFINISHED_MS = 800;
const ENDS_SENTENCE = /[.?!。？！]\s*$/;

/** The part of a piece that has been audible by now, cut after a whole word. */
function audible({ text, at, ms, mute, heard }: Piece, now: number): number {
  if (mute || now < at) {
    return heard;
  }
  if (now >= at + ms) {
    return text.length;
  }
  const spoken = Math.floor((text.length * (now - at)) / ms);
  const cut = text.slice(0, spoken).search(/[a-z0-9']+$/i);
  return Math.max(heard, cut < 0 || !/[a-z0-9']/i.test(text[spoken] ?? '') ? spoken : cut);
}

export function createLiveTap({ log, clock, about = [], pagePath }: TapOptions): LiveTap {
  let playedUntil = 0;
  let voiceOn = false;
  /** Sentences on their way to the user's ear. The last one may still grow. */
  let queue: Sentence[] = [];
  /** Sound that no words have come for yet. */
  let wordless: { from: number; ms: number } | undefined;
  let turnOver = false;
  /** Words that came first: the sound that comes before the next words is theirs. */
  let follows: Piece | undefined;
  let heard = '';
  /** The product's ids are random; a task needs a name it can write down. */
  const runs = new Map<string, string>();

  const label = (text: string): SaidAbout => about.find(([pattern]) => pattern.test(simplified(text)))?.[1] ?? 'unknown';
  const say = (text: string, at: number): void => {
    for (const sentence of sentencesIn(text)) {
      log.emit('voice_said', { text: sentence, about: label(sentence) }, { at });
    }
  };
  const flushHeard = (): void => {
    if (heard.trim()) {
      log.emit('heard', { text: heard.trim(), final: true });
    }
    heard = '';
  };

  /** The next sentence has begun, or the sound is over and no more words can be expected for this one. */
  const isOver = (sentence: Sentence, next: Sentence | undefined, now: number): boolean => {
    if (sentence.pieces.some(piece => piece.mute)) {
      return false;
    }
    const complete = ENDS_SENTENCE.test(textOf(sentence)) || turnOver || now - playedUntil > UNFINISHED_MS;
    return (next !== undefined && !next.pieces[0]?.mute && startOf(next) <= now) || (playedUntil <= now && complete);
  };

  const tick = (): void => {
    const now = clock.now();
    let words = '';
    for (const piece of queue.flatMap(sentence => sentence.pieces)) {
      const upTo = audible(piece, now);
      words += piece.text.slice(piece.heard, upTo);
      piece.heard = upTo;
    }
    if (words) {
      log.emit('voice_saying', { text: words });
    }
    // A sentence is complete once the next one has begun, or once its sound is over.
    while (queue[0] && startOf(queue[0]) <= now && isOver(queue[0], queue[1], now)) {
      const said = queue.shift();
      if (said) {
        say(textOf(said), startOf(said));
      }
    }
    if (voiceOn && playedUntil <= now) {
      voiceOn = false;
      log.emit('sound', { channel: 'voice', playing: false }, { at: playedUntil });
    }
  };

  return {
    tick,
    fromModel(frame) {
      tick();
      const now = clock.now();
      if (!isObject(frame)) {
        return;
      }
      const content = isObject(frame.serverContent) ? frame.serverContent : {};
      const input = isObject(content.inputTranscription) ? content.inputTranscription : undefined;
      if (typeof input?.text === 'string') {
        heard += input.text;
        log.emit('heard', { text: input.text, final: false });
        if (input.finished === true) {
          flushHeard();
        }
      }
      if (content.interrupted === true) {
        // The user hears the sentence that is being said up to here, and none of the later ones.
        for (const sentence of queue.filter(each => startOf(each) <= now)) {
          const heardOfIt = sentence.pieces.map(piece => piece.text.slice(0, piece.heard)).join('');
          if (heardOfIt.trim()) {
            say(ENDS_SENTENCE.test(heardOfIt) ? heardOfIt : `${heardOfIt} …[cut]`, startOf(sentence));
          }
        }
        queue = [];
        wordless = undefined;
        follows = undefined; // or the next sound would be counted for words that nobody will hear
        log.emit('voice_interrupted', {});
        playedUntil = Math.min(playedUntil, now);
        tick();
      }

      const spokenFrom = Math.max(now, playedUntil);
      for (const part of isObject(content.modelTurn) ? objects(content.modelTurn.parts) : []) {
        const sound = isObject(part.inlineData) ? part.inlineData : undefined;
        if (typeof sound?.data === 'string') {
          const length = secondsOf(String(sound.mimeType ?? ''), sound.data) * 1000;
          if (turnOver) {
            wordless = undefined; // what was left of the last turn's sound is not for this turn's words
          }
          turnOver = false;
          const last = queue.at(-1)?.pieces.at(-1);
          if (last?.mute) {
            last.at = Math.max(now, playedUntil);
            last.mute = false;
            follows = last;
          }
          if (follows && typeof (isObject(content.outputTranscription) ? content.outputTranscription.text : undefined) !== 'string') {
            follows.ms += length;
          } else {
            wordless = { from: wordless?.from ?? Math.max(now, playedUntil), ms: (wordless?.ms ?? 0) + length };
          }
          playedUntil = Math.max(now, playedUntil) + length;
          if (!voiceOn) {
            voiceOn = true;
            flushHeard();
            log.emit('sound', { channel: 'voice', playing: true }, { at: spokenFrom });
          }
        }
      }
      const output = isObject(content.outputTranscription) ? content.outputTranscription : undefined;
      // Words may still come for the sound of a turn that is over, but not once that sound has long been played.
      if (turnOver && now - playedUntil > UNFINISHED_MS) {
        wordless = undefined;
      }
      if (typeof output?.text === 'string' && output.text) {
        const last = queue.at(-1);
        const piece: Piece = { text: output.text, at: wordless?.from ?? spokenFrom, ms: wordless?.ms ?? 0, mute: !wordless, heard: 0 };
        wordless = undefined;
        follows = undefined;
        // Words of a sentence that has begun belong to it; a new sentence starts where its sound starts.
        const splitNumber = last && /\d\.$/.test(textOf(last)) && /^\d/.test(output.text);
        if (last && (splitNumber || !ENDS_SENTENCE.test(textOf(last)))) {
          last.pieces.push(piece);
        } else {
          queue.push({ pieces: [piece] });
        }
      }
      if (content.turnComplete === true) {
        turnOver = true;
        follows = undefined;
        for (const piece of queue.flatMap(sentence => sentence.pieces)) {
          piece.mute = false; // no sound is coming for it
        }
        flushHeard();
      }

      for (const call of isObject(frame.toolCall) ? objects(frame.toolCall.functionCalls) : []) {
        const [name, callId] = [String(call.name ?? ''), String(call.id ?? '')];
        const args = isObject(call.args) ? call.args : {};
        flushHeard();
        log.emit('voice_tool', { name, callId, args: brief(args) });
        if (name === 'hand_off_to_agent') {
          if (args.action === 'cancel') {
            log.emit('hand_off_cancelled', {});
          } else {
            runs.set(callId, `hand-off-${runs.size + 1}`);
            log.emit('hand_off', { agentRunId: runs.get(callId) ?? callId, text: String(args.request ?? '') });
          }
        }
      }
    },
    fromProduct(frame) {
      tick();
      const responses = isObject(frame) && isObject(frame.toolResponse) ? objects(frame.toolResponse.functionResponses) : [];
      for (const item of responses) {
        const response = isObject(item.response) ? item.response : {};
        if (item.name === 'briefing') {
          const run = runs.get(String(response.handOffCallId ?? ''));
          log.emit('briefing', { ...(run ? { agentRunId: run } : {}), kind: String(response.kind ?? 'unknown') });
          continue;
        }
        const failed = response.status === 'failed' || response.error !== undefined;
        log.emit('voice_tool_result', {
          name: String(item.name),
          callId: String(item.id ?? ''),
          result: brief(response),
          ...(failed || response.isError === true ? { failed: true as const } : {})
        });
        if (READING_TOOLS.has(String(item.name)) && !failed) {
          log.emit('page_read', { path: pagePath?.() ?? currentPath(log), by: 'voice' });
        }
      }
    }
  };
}

/** The path in the last page state. Every task's state carries one. */
export function currentPath(log: EventLog): string {
  return String(ofType(log.events, 'page_state').at(-1)?.data.state.path ?? '');
}
