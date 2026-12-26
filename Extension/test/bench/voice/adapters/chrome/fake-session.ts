// Voice bench: one free run in the real extension, with both models played by a script.
import { realClock } from '../../core/clock';
import { type BenchEvent, writeLog } from '../../core/events';
import type { Grade } from '../../core/grade';
import type { Script, Task, Variant } from '../../core/task';
import { createFakeModels, type FakeModelsHost, placeholderClip } from '../../fake/models';
import { fakeUpstream } from '../../servers/fake-upstream';
import { playOnStage, saveSound, startStage } from '../../servers/stage';
import { createChromeAdapter } from './adapter';

/** Scripts answer at once, so a run that is over is over soon. */
const SETTLE_MS = 3_500;
/** A script that waits for something the product never does would otherwise use up a real run's time. */
const LIMIT_MS = 90_000;

export interface FakeSession {
  readonly grade: Grade;
  readonly events: readonly BenchEvent[];
  /** Page errors, failed page tools, cards that waited for a press. */
  readonly remarks: readonly string[];
}

export async function playFakeInChrome(task: Task, variant: Variant, script: Script, logPath: string): Promise<FakeSession> {
  const clips = Object.keys(variant.says);
  const clock = realClock;
  let models: FakeModelsHost | undefined;
  const cast = (): FakeModelsHost => {
    if (!models) {
      throw new Error('voice-bench: the product called before the stage was ready');
    }
    return models;
  };
  const stage = await startStage({
    task,
    variant: { ...variant, limitMs: Math.min(variant.limitMs ?? LIMIT_MS, LIMIT_MS) },
    clock,
    backend: () => ({ next: (n, request, dir, signal) => cast().backend.next(n, request, dir, signal) }),
    voice: ({ origin, runOf }) => {
      models = createFakeModels({ clock, language: task.language, clips, runOf, origin, inNoise: variant.noise !== undefined });
      return () => fakeUpstream(cast());
    }
  });
  try {
    const adapter = await createChromeAdapter(stage);
    try {
      // The script starts when the voice does: it waits for what it hears.
      let scriptError: unknown;
      const begin = adapter.startVoice;
      adapter.startVoice = async () => {
        await begin();
        cast()
          .play(script)
          .catch((error: unknown) => {
            scriptError = error;
          });
      };
      const { grade } = await playOnStage(stage, adapter, { clip: id => placeholderClip(clips, id), settleMs: SETTLE_MS });
      const events = [...stage.log.events];
      saveSound(stage, logPath);
      if (scriptError !== undefined) {
        throw scriptError;
      }
      return { grade, events, remarks: [...stage.toolErrors.map(error => `page tool: ${error}`), ...(await adapter.remarks())] };
    } finally {
      await adapter.close();
    }
  } finally {
    // Also when it broke halfway: the log is what tells where.
    writeLog(logPath, stage.log.events);
    await stage.close();
  }
}
