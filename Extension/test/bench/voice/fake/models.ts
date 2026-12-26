// Voice bench: both models, played by a script. Free, exact, and good for one thing: proving that the bench is right.
// The reference script must pass, a silent one must not, and each near miss must fail.
//
// The fake voice model hears real sound: every clip is a short word of tones, and `hears` resolves when that word came
// out of the wire. If the product's microphone path is broken, the fake model hears nothing, as a real one would.
import type { RelayReply, ReplySource } from '../../harness/relay-server';
import { type Clip, detectTones, hasTone, pcmBytes, pcmSamples, toneClip } from '../core/audio';
import type { Clock } from '../core/clock';
import type { Script } from '../core/task';

const LETTERS = 'ABCDEFGH';
const MIC_RATE = 16_000;
const VOICE_RATE = 24_000;
/** How fast the fake voice speaks. Slow enough that there is time to cut in, fast enough to keep a run short. */
const MS_PER_CHARACTER = { zh: 120, en: 40 };

const END_OF_TURN_MS = 300;

/** The placeholder sound of a clip: three tones that no other clip of the variant has. */
export function placeholderClip(ids: readonly string[], id: string): Clip {
  const index = ids.indexOf(id.replace(/#\d+$/, ''));
  if (index < 0 || index >= 56) {
    throw new Error(`no placeholder sound for clip ${id}`);
  }
  const first = Math.floor(index / 7);
  const second = index % 7;
  return toneClip(id, `${LETTERS[first]}${LETTERS[second >= first ? second + 1 : second]}${LETTERS[first]}`);
}

/** One hand-off, as the backend model that got it. Every call resolves false once the product has stopped the run. */
export interface FakeRun {
  /** Runs JavaScript in the page. `click`, `choose`, `type` and `need` are ready to use; see PAGE_HELPERS. */
  does(code: string): Promise<boolean>;
  /** Reads the page. */
  reads(): Promise<boolean>;
  opens(path: string): Promise<boolean>;
  /** Saves CSS for every page of the site, so that it is there next time too. */
  savesStyle(name: string, css: string): Promise<boolean>;
  /** Ends the run with its answer. */
  answers(text: string): Promise<boolean>;
}

export interface FakeVoice {
  /** Resolves when the whole clip has been heard. Clips are heard in the order they are waited for. */
  hears(clip: string): Promise<void>;
  /** Speaks. Resolves at once; the sound takes its time. */
  says(text: string): void;
  /** Sends its transcript of the user, a piece at a time. `finished` means that it believes the user is done. */
  writesDown(text: string, finished?: boolean): void;
  /** Resolves when everything it was saying is over or has been cut off. */
  fallsSilent(): Promise<void>;
  handsOff(request: string): FakeRun;
  /** Stops the running hand-off. */
  stopsAgent(): void;
  /** Uses one of its own tools and waits for the result. */
  uses(tool: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Resolves when a hand-off's result has been handed to the voice. */
  isBriefed(times?: number): Promise<void>;
  /** From now on it keeps talking when the user cuts in, as a broken one does. */
  ignoresTheUser(): void;
  waits(ms: number): Promise<void>;
}

export interface FakeModels {
  readonly voice: FakeVoice;
}

/** What the page code of a script can use. It touches the page only as a user's hands could: click, choose, type. */
export const PAGE_HELPERS = `
const need = selector => { const found = document.querySelector(selector); if (!found) throw new Error('not on the page: ' + selector); return found; };
const click = selector => need(selector).click();
const choose = (selector, value) => { const list = need(selector); list.value = value; list.dispatchEvent(new Event('change', { bubbles: true })); };
const type = (selector, value) => { const field = need(selector); field.focus(); field.value = value; field.dispatchEvent(new Event('input', { bubbles: true })); };
const withText = (selector, text) => { const found = [...document.querySelectorAll(selector)].find(node => node.textContent.includes(text)); if (!found) throw new Error('not on the page: ' + text); return found; };
`;

type Frame = Record<string, unknown>;

export interface FakeModelsHost extends FakeModels {
  /** Connects the voice to the product: `send` carries frames to it. */
  connect(send: (frame: Frame) => void): void;
  /** A frame from the product. */
  receive(frame: unknown): void;
  /** The backend model, for the gate and the relay. */
  readonly backend: ReplySource;
  /** Plays the script. Rejects when the script asks for something impossible, such as a button that is not there. */
  play(script: Script): Promise<void>;
}

interface Waiting {
  readonly reply: (reply: RelayReply) => void;
}

export interface FakeModelsOptions {
  readonly clock: Clock;
  readonly language: 'zh' | 'en';
  readonly clips: readonly string[];
  readonly runOf: (request: unknown) => string | undefined;
  readonly origin: string;
  /** The sound of the voice, by its length in samples. Default: silence, which is enough when nobody records the run. */
  /** The user is in a noisy place, so loud is not the same as speaking. */
  readonly inNoise?: boolean;
  readonly voiceSound?: (length: number, sampleRate: number) => Int16Array;
}

export function createFakeModels({
  clock,
  language,
  clips,
  runOf,
  origin,
  inNoise = false,
  voiceSound
}: FakeModelsOptions): FakeModelsHost {
  let send: (frame: Frame) => void = () => {
    throw new Error('fake voice: the product has not connected');
  };

  // ---- the voice's ears
  let sound: Int16Array[] = [];
  let loud = false;
  let polite = true;
  const listeners: { letters: string; wake: () => void }[] = [];
  const lettersOf = (clip: string): string => detectTones(placeholderClip(clips, clip).samples, VOICE_RATE);

  const listen = (samples: Int16Array): void => {
    const isLoud = inNoise ? hasTone(samples, MIC_RATE) : samples.some(sample => Math.abs(sample) > 500);
    sound.push(samples);
    if (isLoud && !loud && polite && speakingUntil > clock.now()) {
      speakingUntil = clock.now();
      send({ serverContent: { interrupted: true } });
    }
    if (!isLoud) {
      // The end of a tone, or silence: a word may be complete.
      const heard = sound.length > 1 && loud ? detectTones(concat(sound), MIC_RATE) : '';
      const next = listeners[0];
      if (next && heard.endsWith(next.letters)) {
        listeners.shift();
        sound = [];
        next.wake();
      } else if (!loud && sound.length > 60) {
        sound = sound.slice(-5); // long silence: nothing to keep
      }
    }
    loud = isLoud;
  };

  // ---- the voice's mouth
  let speakingUntil = 0;
  const speak = (text: string): void => {
    const ms = text.length * MS_PER_CHARACTER[language];
    const length = Math.round((ms * VOICE_RATE) / 1000);
    const samples = voiceSound?.(length, VOICE_RATE) ?? new Int16Array(length);
    speakingUntil = Math.max(clock.now(), speakingUntil) + ms;
    send({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: `audio/pcm;rate=${VOICE_RATE}`, data: Buffer.from(pcmBytes(samples)).toString('base64') } }]
        },
        outputTranscription: { text }
      }
    });
  };

  // ---- its tools
  let calls = 0;
  let handOffs = 0;
  let briefings = 0;
  const results = new Map<string, (response: Record<string, unknown>) => void>();
  const callTool = (name: string, args: Record<string, unknown>): string => {
    calls += 1;
    const id = `call-${calls}`;
    send({ toolCall: { functionCalls: [{ id, name, args }] } });
    return id;
  };

  // ---- the backend model
  const asking = new Map<string, Waiting>();
  const stopped = new Set<string>();
  const wakeRun = new Map<string, () => void>();

  /** Resolves when the product asks the backend model for this run's next step; false when the run is over. */
  const asked = async (run: string): Promise<boolean> => {
    while (!asking.has(run) && !stopped.has(run)) {
      await new Promise<void>(resolve => wakeRun.set(run, resolve));
    }
    return !stopped.has(run);
  };
  const step = async (run: string, reply: RelayReply): Promise<boolean> => {
    if (!(await asked(run))) {
      return false;
    }
    const waiting = asking.get(run);
    asking.delete(run);
    waiting?.reply(reply);
    return reply.tool_calls ? asked(run) : true;
  };
  const wake = (run: string): void => {
    const resolve = wakeRun.get(run);
    wakeRun.delete(run);
    resolve?.();
  };

  const voice: FakeVoice = {
    async hears(clip) {
      await new Promise<void>(resolve => listeners.push({ letters: lettersOf(clip), wake: resolve }));
      // The end of a turn is known only after a moment of silence.
      await clock.sleep(END_OF_TURN_MS);
    },
    says: speak,
    writesDown: (text, finished = false) =>
      send({ serverContent: { inputTranscription: { text, ...(finished ? { finished: true } : {}) } } }),
    async fallsSilent() {
      while (speakingUntil > clock.now()) {
        await clock.sleep(20);
      }
    },
    handsOff(request) {
      callTool('hand_off_to_agent', { request });
      handOffs += 1;
      const run = `hand-off-${handOffs}`;
      const runJs = (code: string): RelayReply => ({ tool_calls: [{ name: 'run_js', arguments: { code: `${PAGE_HELPERS}\n${code}` } }] });
      return {
        does: code => step(run, runJs(code)),
        reads: () => step(run, { tool_calls: [{ name: 'read_page', arguments: { mode: 'text' } }] }),
        opens: path => step(run, { tool_calls: [{ name: 'navigate', arguments: { url: new URL(path, origin).href } }] }),
        savesStyle: (name, css) =>
          step(run, { tool_calls: [{ name: 'script_save', arguments: { name, css, match_rules: [`${origin}/*`] } }] }),
        answers: text => step(run, { text })
      };
    },
    stopsAgent: () => void callTool('hand_off_to_agent', { action: 'cancel' }),
    uses: (tool, args = {}) =>
      new Promise(resolve => {
        results.set(callTool(tool, args), resolve);
        // The product holds a tool's result until the turn that asked for it is over.
        send({ serverContent: { turnComplete: true } });
      }),
    async isBriefed(times = 1) {
      while (briefings < times) {
        await clock.sleep(20);
      }
    },
    ignoresTheUser() {
      polite = false;
    },
    waits: ms => clock.sleep(ms)
  };

  return {
    voice,
    connect(toProduct) {
      send = toProduct;
    },
    receive(frame) {
      const message = (frame ?? {}) as {
        realtimeInput?: { audio?: { data?: string } };
        toolResponse?: { functionResponses?: { id?: string; name?: string; response?: Record<string, unknown> }[] };
      };
      const audio = message.realtimeInput?.audio?.data;
      if (audio) {
        listen(pcmSamples(Buffer.from(audio, 'base64')));
      }
      for (const item of message.toolResponse?.functionResponses ?? []) {
        if (item.name === 'briefing' && item.response?.kind === 'agent answer') {
          briefings += 1;
        }
        results.get(item.id ?? '')?.(item.response ?? {});
        results.delete(item.id ?? '');
      }
    },
    backend: {
      next(_n, request, _dir, signal) {
        const run = runOf(request) ?? 'unknown run';
        return new Promise<RelayReply>(resolve => {
          const giveUp = (): void => {
            stopped.add(run);
            asking.delete(run);
            wake(run);
            resolve({ text: '' });
          };
          if (signal?.aborted) {
            giveUp();
            return;
          }
          signal?.addEventListener('abort', giveUp, { once: true });
          asking.set(run, { reply: resolve });
          wake(run);
        });
      }
    },
    play: script => script({ voice })
  };
}

function concat(parts: readonly Int16Array[]): Int16Array {
  const whole = new Int16Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}
