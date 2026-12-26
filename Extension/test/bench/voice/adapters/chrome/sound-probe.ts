// Voice bench: hears when the side panel really makes a sound, and when it really stops. The wire tells when the voice
// was cut off; only the page knows when its player obeyed.
//
// The product plays both the voice and the read-aloud text through Web Audio (or, without a Google voice, through
// speechSynthesis). The probe watches the players' own calls and events, so it measures up to the sound card, not the
// loudspeaker.

export interface SoundMark {
  readonly channel: 'voice' | 'player';
  readonly playing: boolean;
  /** Same clock as the event log. */
  readonly at: number;
  /** Known only when the browser itself reads the text aloud. */
  readonly text?: string;
}

/**
 * For Playwright's addInitScript, with the name of an exposed binding that receives each SoundMark. It is sent to the
 * page as source text, so it must not use anything from outside its own body.
 *
 * How it tells the sounds apart: the product creates a context with a sample rate for each player, and the first one after
 * it asked for the microphone is the voice's. Contexts without a sample rate only listen (the microphone's line, the
 * capture).
 */
export function installSoundProbe(bindingName: string): void {
  const RealContext = globalThis.AudioContext;
  if (location.protocol !== 'chrome-extension:' || !RealContext) {
    return;
  }
  // Between two pieces of one text there may be a short gap; only a longer one is an end.
  const GAP_MS = 250;
  const report = (mark: SoundMark): void =>
    void (globalThis as unknown as Record<string, ((mark: SoundMark) => unknown) | undefined>)[bindingName]?.(mark);
  const channels = { voice: { on: false, timer: undefined as unknown }, player: { on: false, timer: undefined as unknown } };

  const turnOn = (channel: SoundMark['channel'], at: number, text?: string): void => {
    const state = channels[channel];
    clearTimeout(state.timer as number);
    state.timer = undefined;
    if (!state.on) {
      state.on = true;
      report({ channel, playing: true, at, ...(text ? { text } : {}) });
    }
  };
  const turnOff = (channel: SoundMark['channel'], at: number, waitMs: number): void => {
    const state = channels[channel];
    if (!state.on || state.timer !== undefined) {
      return;
    }
    const off = (): void => {
      state.on = false;
      state.timer = undefined;
      report({ channel, playing: false, at });
    };
    if (waitMs > 0) {
      state.timer = setTimeout(off, waitMs);
    } else {
      off();
    }
  };

  let voiceIsNext = false;
  const devices = navigator.mediaDevices;
  if (devices) {
    const getUserMedia = devices.getUserMedia.bind(devices);
    devices.getUserMedia = constraints => {
      voiceIsNext ||= Boolean(constraints?.audio);
      return getUserMedia(constraints);
    };
  }

  const watch = (context: AudioContext): void => {
    const channel = voiceIsNext ? 'voice' : 'player';
    voiceIsNext = false;
    const playing = new Set<AudioScheduledSourceNode>();
    const createBufferSource = context.createBufferSource.bind(context);
    context.createBufferSource = () => {
      const node = createBufferSource();
      const start = node.start.bind(node);
      const stop = node.stop.bind(node);
      const remove = (waitMs: number): void => {
        if (playing.delete(node) && playing.size === 0) {
          turnOff(channel, Date.now(), waitMs);
        }
      };
      node.start = (when = 0, ...rest) => {
        start(when, ...rest);
        playing.add(node);
        if (context.state === 'running') {
          turnOn(channel, Date.now() + Math.round(Math.max(0, when - context.currentTime) * 1000));
        }
      };
      node.stop = (when = 0) => {
        stop(when);
        if (when <= context.currentTime) {
          remove(0);
        }
      };
      node.addEventListener('ended', () => remove(GAP_MS));
      return node;
    };
    context.addEventListener('statechange', () => {
      if (playing.size > 0) {
        if (context.state === 'running') {
          turnOn(channel, Date.now());
        } else {
          turnOff(channel, Date.now(), 0);
        }
      }
    });
  };

  globalThis.AudioContext = class extends RealContext {
    constructor(options?: AudioContextOptions) {
      super(options);
      if (options?.sampleRate) {
        watch(this);
      }
    }
  };

  const synthesis = globalThis.speechSynthesis;
  if (synthesis) {
    const speak = synthesis.speak.bind(synthesis);
    const cancel = synthesis.cancel.bind(synthesis);
    let speaking = 0;
    synthesis.speak = utterance => {
      const end = (): void => {
        speaking = Math.max(0, speaking - 1);
        if (speaking === 0) {
          turnOff('player', Date.now(), GAP_MS);
        }
      };
      utterance.addEventListener('start', () => {
        speaking += 1;
        turnOn('player', Date.now(), utterance.text);
      });
      utterance.addEventListener('pause', () => turnOff('player', Date.now(), 0));
      utterance.addEventListener('resume', () => turnOn('player', Date.now(), utterance.text));
      utterance.addEventListener('end', end);
      utterance.addEventListener('error', end);
      speak(utterance);
    };
    synthesis.cancel = () => {
      cancel();
      if (speaking > 0) {
        speaking = 0;
        turnOff('player', Date.now(), 0);
      }
    };
  }
}
