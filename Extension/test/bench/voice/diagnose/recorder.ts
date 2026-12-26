// Voice bench: records a run as sound, for the audio tool. The event log never holds audio, so without this there is
// nothing to look at. It is handed the same frames as the LiveTap and needs nothing else, on any platform.
//
// Two lines on one clock: what the product sent to the model (the user, 16 kHz) and what the model sent back (the voice,
// 24 kHz). The voice arrives faster than it is played, so it is placed where the player puts it: behind the sound that
// is still playing. An interruption cuts off the rest, as the product's player does (flush in voice-controller.ts).
// Both are worked out from the traffic. Nobody measured a loudspeaker, and a separate read-aloud player is not in here.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { encodeWav, pcmSamples } from '../core/audio';
import type { Clock } from '../core/clock';

export const USER_RATE = 16_000;
export const VOICE_RATE = 24_000;
/** Frames come a little early or late. Closer than this to the end of the last one, a frame simply follows it. */
const JITTER_MS = 100;

interface Piece {
  /** Position on the line, in samples since the clock's zero. */
  readonly at: number;
  samples: Int16Array;
}

export interface Recording {
  /** Both have the same length, and sample 0 of both is the moment `from`. */
  readonly user: { readonly samples: Int16Array; readonly sampleRate: number };
  readonly voice: { readonly samples: Int16Array; readonly sampleRate: number };
}

export interface Recorder {
  /** The same two frames as LiveTap's. */
  fromProduct(frame: unknown): void;
  fromModel(frame: unknown): void;
  /** The sound between two times of the clock. Take the times of `run_start` and `run_end`, so that the log lines up. */
  recording(from: number, to: number): Recording;
}

interface WireAudio {
  readonly mimeType?: string;
  readonly data?: string;
}
interface Wire {
  readonly realtimeInput?: { readonly audio?: WireAudio };
  readonly serverContent?: {
    readonly interrupted?: boolean;
    readonly modelTurn?: { readonly parts?: readonly { readonly inlineData?: WireAudio }[] };
  };
}

function pcmOf(audio: WireAudio | undefined, sampleRate: number): Int16Array | undefined {
  if (typeof audio?.data !== 'string') {
    return undefined;
  }
  const rate = Number(/rate=(\d+)/.exec(audio.mimeType ?? '')?.[1] ?? sampleRate);
  if (rate !== sampleRate) {
    throw new Error(`recorder: expected sound at ${sampleRate} Hz, got ${rate}`);
  }
  return pcmSamples(Buffer.from(audio.data, 'base64'));
}

export interface RecorderOptions {
  /**
   * When a frame of the user's sound comes by: at the end of the time it covers, as from a real microphone (default),
   * or at the beginning, as from the scripted microphone in Node, which hands a block over and then lets the time pass.
   */
  readonly frameTime?: 'end' | 'beginning';
}

export function createRecorder(clock: Clock, { frameTime = 'end' }: RecorderOptions = {}): Recorder {
  const user: Piece[] = [];
  const voice: Piece[] = [];
  const position = (ms: number, rate: number): number => Math.round((ms * rate) / 1000);
  const endOf = (line: readonly Piece[]): number => {
    const last = line.at(-1);
    return last ? last.at + last.samples.length : Number.NEGATIVE_INFINITY;
  };

  return {
    fromProduct(frame) {
      const samples = pcmOf((frame as Wire | null)?.realtimeInput?.audio, USER_RATE);
      if (samples) {
        const began = position(clock.now(), USER_RATE) - (frameTime === 'end' ? samples.length : 0);
        const end = endOf(user);
        user.push({ at: began - end < position(JITTER_MS, USER_RATE) ? end : began, samples });
      }
    },
    fromModel(frame) {
      const content = (frame as Wire | null)?.serverContent;
      const now = position(clock.now(), VOICE_RATE);
      if (content?.interrupted) {
        while ((voice.at(-1)?.at ?? -1) >= now) {
          voice.pop();
        }
        const cut = voice.at(-1);
        if (cut) {
          cut.samples = cut.samples.subarray(0, now - cut.at);
        }
      }
      for (const part of content?.modelTurn?.parts ?? []) {
        const samples = pcmOf(part.inlineData, VOICE_RATE);
        if (samples) {
          voice.push({ at: Math.max(now, endOf(voice)), samples });
        }
      }
    },
    recording(from, to) {
      const line = (pieces: readonly Piece[], sampleRate: number): Recording['user'] => {
        const first = position(from, sampleRate);
        const samples = new Int16Array(Math.max(0, position(to - from, sampleRate)));
        for (const piece of pieces) {
          const skip = Math.max(0, first - piece.at);
          const at = piece.at + skip - first;
          samples.set(piece.samples.subarray(skip, skip + Math.max(0, samples.length - at)), Math.min(at, samples.length));
        }
        return { samples, sampleRate };
      };
      return { user: line(user, USER_RATE), voice: line(voice, VOICE_RATE) };
    }
  };
}

/** `run.jsonl` gets `run.user.wav` and `run.voice.wav` next to it. */
export const recordingPaths = (logPath: string): { readonly user: string; readonly voice: string } => {
  const base = logPath.replace(/\.jsonl$/, '');
  return { user: `${base}.user.wav`, voice: `${base}.voice.wav` };
};

export function writeRecording(logPath: string, { user, voice }: Recording): void {
  const paths = recordingPaths(logPath);
  mkdirSync(dirname(logPath), { recursive: true });
  writeFileSync(paths.user, encodeWav(user.samples, user.sampleRate));
  writeFileSync(paths.voice, encodeWav(voice.samples, voice.sampleRate));
}
