// Voice bench: one fake run in Node, from the first word to the grade.
import { createNodeAdapter } from '../adapters/node/adapter';
import type { Clip } from '../core/audio';
import { fakeClock } from '../core/clock';
import { createEventLog, type BenchEvent } from '../core/events';
import { createLiveTap, type LiveTap } from '../core/live-tap';
import { type RunResult, runVariant, specOf } from '../core/run';
import type { Script, Task, Variant } from '../core/task';
import { createRecorder, type Recording } from '../diagnose/recorder';
import { gateBackend, matchRuns } from '../servers/backend-gate';
import { createFakeModels, placeholderClip } from './models';

const ORIGIN = 'http://voice-bench.test';

/** An assistant that hears everything and does nothing. */
export const silent: Script = async () => {};

export interface FakeRunResult extends RunResult {
  readonly events: readonly BenchEvent[];
  /** Only with `record`. */
  readonly recording?: Recording;
}

export interface FakeRunOptions {
  /** Keeps the sound of both sides. The voice hums while it speaks, so that there is something to see. */
  readonly record?: boolean;
  /** Changes the sound of a clip before it is played, for example to damage it. */
  readonly clip?: (placeholder: Clip) => Clip;
}

/** A low hum in syllables of 200 ms, starting and ending at zero. */
const hum = (length: number, sampleRate: number): Int16Array =>
  Int16Array.from({ length }, (_, i) => {
    const syllable = Math.max(0, Math.sin((2 * Math.PI * i * 2.5) / sampleRate + 0.6) + 0.6);
    const edge = Math.min(1, Math.min(i, length - 1 - i) / (sampleRate * 0.01));
    return Math.round(4_000 * syllable * edge * Math.sin((2 * Math.PI * 200 * i) / sampleRate));
  });

export async function playFake(task: Task, variant: Variant, script: Script, options: FakeRunOptions = {}): Promise<FakeRunResult> {
  const clock = fakeClock();
  const log = createEventLog(specOf(task, variant).id, clock.now);
  const runOf = matchRuns(log);
  const clips = Object.keys(variant.says);
  const models = createFakeModels({
    clock,
    language: task.language,
    clips,
    runOf,
    origin: ORIGIN,
    inNoise: variant.noise !== undefined,
    ...(options.record ? { voiceSound: hum } : {})
  });
  const backend = gateBackend(models.backend, { log, hold: variant.hold?.reply, agentRunOf: runOf });
  const listener = createLiveTap({ log, clock, about: variant.about });
  const recorder = options.record ? createRecorder(clock, { frameTime: 'beginning' }) : undefined;
  const tap: LiveTap = {
    ...listener,
    fromModel(frame) {
      recorder?.fromModel(frame);
      listener.fromModel(frame);
    },
    fromProduct(frame) {
      recorder?.fromProduct(frame);
      listener.fromProduct(frame);
    }
  };
  const adapter = createNodeAdapter({ clock, log, tap, models, backend });
  let scriptError: unknown;
  // The script starts when the voice does: it waits for what it hears.
  const begin = adapter.startVoice;
  adapter.startVoice = async () => {
    await begin();
    void models.play(script).catch((error: unknown) => {
      scriptError = error;
    });
  };
  try {
    const result = await runVariant(task, variant, {
      adapter,
      log,
      clock,
      backend,
      clip: id => {
        const placeholder = placeholderClip(clips, id);
        return options.clip?.(placeholder) ?? placeholder;
      },
      url: path => new URL(path, ORIGIN).href
    });
    if (scriptError !== undefined) {
      throw scriptError;
    }
    const recording = recorder?.recording(log.events[0]?.t ?? 0, log.events.at(-1)?.t ?? 0);
    return { ...result, events: log.events, ...(recording ? { recording } : {}) };
  } finally {
    await adapter.close();
  }
}
