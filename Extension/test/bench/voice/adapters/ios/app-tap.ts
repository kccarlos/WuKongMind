// Voice bench: what the iPhone app said, from the app itself. On the wire a sentence arrives long before it is played,
// and the app keeps it in a buffer, stretches it a little, and may drop it. So two taps share the work:
// - the usual one on the wire logs what the voice model heard and called, and nothing about sound;
// - a second one gets the sound and the words again when the playhead of the app's player reaches them, in the player's
//   time. (The app also tells when they have been heard to the end: `voice` and `words`.)
// Both are core/live-tap.ts, so a sentence means the same here as in Chrome.
import type { Clock } from '../../core/clock';
import type { EventLog, EventType } from '../../core/events';
import { createLiveTap, type LiveTap, type TapOptions } from '../../core/live-tap';
import type { AppEvent } from './app-link';

export interface AppTap extends LiveTap {
  /** An event of the app's own player, or a hand-off that the app made without the voice model. */
  fromApp(event: AppEvent): void;
}

/** Time as the player spends it: it runs at the playback speed. Every speed is above zero, so it can be read backwards. */
export function playerTime(start: number): {
  at(time: number): number;
  back(played: number): number;
  speed(time: number, rate: number): void;
} {
  const parts = [{ time: start, played: start, rate: 1 }];
  const at = (time: number): number => {
    const part = parts.findLast(each => each.time <= time) ?? parts[0];
    return part ? part.played + (time - part.time) * part.rate : time;
  };
  return {
    at,
    back(played) {
      const part = parts.findLast(each => each.played <= played) ?? parts[0];
      return part ? part.time + (played - part.played) / part.rate : played;
    },
    speed(time, rate) {
      const from = Math.max(time, parts.at(-1)?.time ?? time);
      parts.push({ time: from, played: at(from), rate });
    }
  };
}

/** The app's news of a cut may be on its way still. Look a little behind, so that nothing it cut off counts as said. */
const NEWS_MS = 100;
/** These come from the player. */
const HEARD_AT_THE_PLAYER: readonly EventType[] = ['voice_said', 'voice_saying', 'sound'];
/** How the app says that it did not do it. For the bench, and for the model, that is a failed call. */
const NOT_DONE = new Set(['unavailable', 'notFound', 'not_found', 'refused']);

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The same frame, with "unavailable" and the like as "failed": reading a page that was not read must not count. */
export function withFailures(frame: unknown): unknown {
  const answers = isObject(frame) && isObject(frame.toolResponse) ? frame.toolResponse.functionResponses : undefined;
  if (!Array.isArray(answers)) {
    return frame;
  }
  const functionResponses = answers.map((answer: unknown) =>
    isObject(answer) && isObject(answer.response) && NOT_DONE.has(String(answer.response.status))
      ? { ...answer, response: { ...answer.response, error: answer.response.status } }
      : answer
  );
  return { ...(frame as Json), toolResponse: { functionResponses } };
}

/** The same log for one tap: only some events, and with the player's time read as the clock's. */
function part(
  log: EventLog,
  wanted: (type: EventType) => boolean,
  at: (time: number | undefined) => number | undefined = time => time
): EventLog {
  return {
    ...log,
    emit(type, data, options = {}) {
      const time = at(options.at);
      if (wanted(type)) {
        log.emit(type, data, { ...options, ...(time === undefined ? {} : { at: time }) });
      }
    }
  };
}

export function createAppTap(options: TapOptions): AppTap {
  const { log, clock } = options;
  let byApp = false;
  const wire = createLiveTap({
    ...options,
    // The app's own hand-off is no tool call of the voice model.
    log: part(log, type => !HEARD_AT_THE_PLAYER.includes(type) && !(byApp && type === 'voice_tool'))
  });

  const player = playerTime(clock.now());
  let looking: number | undefined;
  const playerClock: Clock = { now: () => player.at(looking ?? clock.now() - NEWS_MS), sleep: clock.sleep };
  // The sound itself is reported by the app; this tap only says which words were in it.
  const ear = createLiveTap({
    ...options,
    clock: playerClock,
    log: part(
      log,
      type => type === 'voice_said' || type === 'voice_saying',
      time => player.back(time ?? playerClock.now())
    )
  });
  const hear = (at: number, serverContent: Json): void => {
    looking = at;
    ear.fromModel({ serverContent });
    looking = undefined;
  };

  let handOffs = 0;
  return {
    fromModel: frame => wire.fromModel(frame),
    fromProduct: frame => wire.fromProduct(withFailures(frame)),
    tick() {
      wire.tick();
      ear.tick();
    },
    fromApp({ event, at, ...facts }) {
      if (event === 'begins') {
        const data = Buffer.alloc(2 * Math.round(Number(facts.ms) * 24)).toString('base64');
        hear(at, { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data } }] } });
      } else if (event === 'saying') {
        hear(at, { outputTranscription: { text: String(facts.text) } });
      } else if (event === 'turnOver') {
        hear(at, { turnComplete: true });
      } else if (event === 'cut') {
        hear(at, { interrupted: true });
      } else if (event === 'rate') {
        player.speed(at, Number(facts.rate));
      } else if (event === 'handedOver') {
        handOffs += 1;
        byApp = true;
        const call = { id: `app-${handOffs}`, name: 'hand_off_to_agent', args: { request: String(facts.text) } };
        wire.fromModel({ toolCall: { functionCalls: [call] } });
        byApp = false;
      }
    }
  };
}
