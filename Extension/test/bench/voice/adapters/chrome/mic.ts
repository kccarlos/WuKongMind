// Voice bench: the scripted microphone. The bench loads clips, then plays one by id; between clips the line is silent.
//
// Two versions with one interface (ScriptedMic):
// - installScriptedMic + pageMic: replaces getUserMedia inside the real side panel. Everything after it is the product.
// - createNodeMic: stands in for the browser's audio classes, so the real VoiceController, resampler and Live client run
//   in Node. It proves the product's code, not Chrome's audio engine.
import type { Page } from 'playwright/test';
import type { VoiceAudioContextLike, VoiceAudioWorkletNodeLike, VoiceMediaStreamLike } from '../../../../../src/sidepanel/voice-controller';
import { type CapturedPcmFrame, Pcm16ResamplerChunker } from '../../../../../src/worklets/pcm-math';
import { type Clip, pcmBytes, resample } from '../../core/audio';
import type { Clock } from '../../core/clock';
import type { EventLog } from '../../core/events';

export interface SpeechMark {
  readonly clipId: string;
  readonly edge: 'start' | 'end';
  /** When the first or last sample of the clip was on the line (ms, same clock as the event log). */
  readonly at: number;
}

export interface ScriptedMic {
  load(clip: Clip): Promise<void>;
  /** A sound for the time between the clips. Set it before the product opens the microphone. */
  background(sound: Clip): Promise<void>;
  /** Resolves when the clip has ended. Rejects when the clip is unknown, one is playing, or nobody opened the mic. */
  play(clipId: string): Promise<void>;
}

/** Writes the mic's marks to the event log. */
export function logMarks(log: EventLog): (mark: SpeechMark) => void {
  return mark => log.emit(mark.edge === 'start' ? 'speech_start' : 'speech_end', { clipId: mark.clipId }, { at: mark.at });
}

// ---------------------------------------------------------------- in the browser

interface PageMicGlobal {
  __voiceBenchMic?: {
    load(id: string, base64Pcm16: string, sampleRate: number): void;
    background(id: string): void;
    play(id: string): Promise<void>;
  };
}

/**
 * For Playwright's addInitScript, with the name of an exposed binding that receives each SpeechMark. It is sent to the
 * page as source text, so it must not use anything from outside its own body.
 */
export function installScriptedMic(bindingName: string): void {
  // The init script runs in every page; only the extension's own pages get the scripted mic.
  if (location.protocol !== 'chrome-extension:' || !navigator.mediaDevices) {
    return;
  }
  const scope = globalThis as unknown as Record<string, (mark: SpeechMark) => Promise<void>> & PageMicGlobal;
  const clips = new Map<string, { samples: Float32Array; sampleRate: number }>();
  let context: AudioContext | undefined;
  let line: MediaStreamAudioDestinationNode | undefined;
  let playing = false;
  let bedId: string | undefined;
  let bedLevel: GainNode | undefined;

  const openLine = async (): Promise<MediaStream> => {
    context ??= new AudioContext();
    await context.resume();
    // A new line for each getUserMedia call: ending a voice session stops the old line's track for good.
    line = context.createMediaStreamDestination();
    // A constant zero keeps the line running, so the product receives silence between clips, as from a quiet room.
    const silence = context.createConstantSource();
    silence.offset.value = 0;
    silence.connect(line);
    silence.start();
    const bed = clips.get(bedId ?? '');
    if (bed) {
      const buffer = context.createBuffer(1, bed.samples.length, bed.sampleRate);
      buffer.getChannelData(0).set(bed.samples);
      const loop = context.createBufferSource();
      loop.buffer = buffer;
      loop.loop = true;
      bedLevel = context.createGain();
      loop.connect(bedLevel).connect(line);
      loop.start();
    }
    return line.stream;
  };

  const realGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = constraints => (constraints?.audio ? openLine() : realGetUserMedia(constraints));

  scope.__voiceBenchMic = {
    load(id, base64Pcm16, sampleRate) {
      const bytes = Uint8Array.from(atob(base64Pcm16), char => char.charCodeAt(0));
      const view = new DataView(bytes.buffer);
      const samples = Float32Array.from({ length: bytes.length / 2 }, (_, i) => view.getInt16(i * 2, true) / 32_768);
      clips.set(id, { samples, sampleRate });
    },
    background(id) {
      bedId = id;
    },
    async play(id) {
      const clip = clips.get(id);
      if (!clip) {
        throw new Error(`scripted mic: clip ${id} was not loaded`);
      }
      if (!context || line?.stream.getAudioTracks()[0]?.readyState !== 'live') {
        throw new Error('scripted mic: nobody is listening (getUserMedia was not called, or the session ended)');
      }
      if (playing) {
        throw new Error('scripted mic: another clip is playing');
      }
      playing = true;
      const buffer = context.createBuffer(1, clip.samples.length, clip.sampleRate);
      buffer.getChannelData(0).set(clip.samples);
      const player = context.createBufferSource();
      player.buffer = buffer;
      player.connect(line);
      const ended = new Promise<void>(resolve => {
        player.onended = () => resolve();
      });
      // Start slightly ahead, at an exact time on the audio clock, and translate that time to the wall clock.
      const leadSeconds = 0.05;
      const startAt = Date.now() + leadSeconds * 1000;
      const startTime = context.currentTime + leadSeconds;
      player.start(startTime);
      // The clip brings its own noise.
      bedLevel?.gain.setValueAtTime(0, startTime);
      bedLevel?.gain.setValueAtTime(1, startTime + buffer.duration);
      const started = scope[bindingName]?.({ clipId: id, edge: 'start', at: startAt });
      await ended;
      playing = false;
      await started;
      await scope[bindingName]?.({ clipId: id, edge: 'end', at: startAt + buffer.duration * 1000 });
    }
  };
}

/** Drives the mic that installScriptedMic put into the side panel. */
export function pageMic(sidePanel: Page): ScriptedMic {
  const load = async (clip: Clip): Promise<void> => {
    const base64 = Buffer.from(pcmBytes(clip.samples)).toString('base64');
    await sidePanel.evaluate(
      ([id, pcm, rate]) => {
        (globalThis as unknown as PageMicGlobal).__voiceBenchMic?.load(id, pcm, rate);
      },
      [clip.id, base64, clip.sampleRate] as const
    );
  };
  return {
    load,
    async background(sound) {
      await load(sound);
      await sidePanel.evaluate(id => (globalThis as unknown as PageMicGlobal).__voiceBenchMic?.background(id), sound.id);
    },
    async play(clipId) {
      await sidePanel.evaluate(async id => {
        const mic = (globalThis as unknown as PageMicGlobal).__voiceBenchMic;
        if (!mic) {
          throw new Error('scripted mic: not installed in this page');
        }
        await mic.play(id);
      }, clipId);
    }
  };
}

// ---------------------------------------------------------------- in Node

export interface NodeMic extends ScriptedMic {
  /** Pass these three to VoiceController's deps. */
  readonly deps: {
    getUserMedia(): Promise<VoiceMediaStreamLike>;
    createAudioContext(options?: { sampleRate?: number }): VoiceAudioContextLike;
    createWorkletNode(): VoiceAudioWorkletNodeLike;
  };
}

const QUANTUM = 128; // samples per AudioWorklet call
const BLOCK_MS = 40;
const TAIL_MS = 200; // silence after a clip, so the last partial 40 ms frame of the clip is sent too

export function createNodeMic(options: {
  readonly clock: Clock;
  readonly onMark: (mark: SpeechMark) => void;
  /** The sound card's rate. 44.1 kHz by default, because it does not divide evenly into 16 kHz. */
  readonly micSampleRate?: number;
}): NodeMic {
  const { clock, onMark, micSampleRate = 44_100 } = options;
  const clips = new Map<string, Clip>();
  let feed: ((block: Float32Array) => void) | null = null;
  let playing = false;
  let bed: Float32Array | undefined;
  let bedAt = 0;
  const toLine = (clip: Clip): Float32Array => Float32Array.from(resample(clip.samples, clip.sampleRate, micSampleRate), s => s / 32_768);
  /** What is on the line while nobody speaks. */
  const quiet = (length: number): Float32Array => {
    const from = bedAt;
    bedAt += length;
    return Float32Array.from({ length }, (_, i) => bed?.[(from + i) % bed.length] ?? 0);
  };
  /** Only a noisy line is fed between the clips: a real one always is, but silence would only slow the tests down. */
  const feedBed = async (): Promise<void> => {
    while (feed) {
      if (!playing) {
        feed(quiet((BLOCK_MS * micSampleRate) / 1000));
      }
      await clock.sleep(BLOCK_MS);
    }
  };

  const push = async (samples: Float32Array): Promise<void> => {
    const block = (BLOCK_MS * micSampleRate) / 1000;
    for (let start = 0; start < samples.length; start += block) {
      feed?.(samples.subarray(start, start + block));
      await clock.sleep(BLOCK_MS);
    }
  };

  return {
    async load(clip) {
      clips.set(clip.id, clip);
    },
    async background(sound) {
      bed = toLine(sound);
    },
    async play(clipId) {
      const clip = clips.get(clipId);
      if (!clip) {
        throw new Error(`scripted mic: clip ${clipId} was not loaded`);
      }
      if (!feed) {
        throw new Error('scripted mic: nobody is listening (getUserMedia was not called, or the session ended)');
      }
      if (playing) {
        throw new Error('scripted mic: another clip is playing');
      }
      playing = true;
      try {
        onMark({ clipId, edge: 'start', at: clock.now() });
        await push(toLine(clip));
        onMark({ clipId, edge: 'end', at: clock.now() });
        await push(quiet((TAIL_MS * micSampleRate) / 1000));
      } finally {
        playing = false;
      }
    },
    deps: {
      getUserMedia: async () => ({ getTracks: () => [{ stop: () => undefined }] }),
      createAudioContext: contextOptions => fakeAudioContext(contextOptions?.sampleRate ?? micSampleRate),
      createWorkletNode() {
        // What src/worklets/pcm-capture-worklet.ts does with each quantum, around the same real chunker.
        const chunker = new Pcm16ResamplerChunker(micSampleRate);
        const send = (frame: CapturedPcmFrame): void => node.port.onmessage?.({ data: { type: 'pcm', ...frame } });
        const node: VoiceAudioWorkletNodeLike = {
          port: {
            onmessage: null,
            postMessage(message) {
              if ((message as { type?: string }).type === 'stop') {
                feed = null;
              }
            }
          },
          connect: () => undefined,
          disconnect: () => undefined
        };
        feed = block => {
          for (let start = 0; start < block.length; start += QUANTUM) {
            chunker.push(block.subarray(start, start + QUANTUM)).forEach(send);
          }
        };
        if (bed) {
          void feedBed();
        }
        return node;
      }
    }
  };
}

function fakeAudioContext(sampleRate: number): VoiceAudioContextLike {
  const node = { connect: () => undefined, disconnect: () => undefined };
  return {
    currentTime: 0,
    state: 'running',
    sampleRate,
    destination: {},
    audioWorklet: { addModule: async () => undefined },
    close: async () => undefined,
    createMediaStreamSource: () => node,
    createBuffer(_channels, length, rate) {
      const data = new Float32Array(length);
      return { duration: length / rate, getChannelData: () => data };
    },
    createBufferSource() {
      const source = {
        ...node,
        buffer: null,
        onended: null as (() => void) | null,
        // The voice's own sound is over at once: nobody listens to it here.
        start: () => void setImmediate(() => source.onended?.()),
        stop: () => undefined
      };
      return source;
    }
  };
}
