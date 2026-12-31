// Voice bench: one free run in the real iPhone app, with both models played by a script.
import { realClock } from '../../core/clock';
import { type BenchEvent, ofType, writeLog } from '../../core/events';
import type { Grade } from '../../core/grade';
import type { Script, Task, Variant } from '../../core/task';
import { createFakeModels, type FakeModelsHost, placeholderClip } from '../../fake/models';
import { fakeUpstream } from '../../servers/fake-upstream';
import { playOnStage, startStage } from '../../servers/stage';
import { createIosAdapter } from './adapter';
import { type AppTap, createAppTap } from './app-tap';
import { matchNewestRequest } from './runs';
import type { Simulator } from './simulator';

/** The app itself hands words to the Agent when the voice model leaves them for 4 s. A run may not end before that. */
const SETTLE_MS = 6_000;
const LIMIT_MS = 90_000;
/** How long a step of the Agent may take before the run no longer waits for it. A slow machine must not end a run. */
const STEP_MS = 20_000;

export interface IosSession {
  readonly grade: Grade;
  readonly events: readonly BenchEvent[];
  readonly noSuchTool: readonly string[];
  readonly remarks: readonly string[];
}

const short = (text: string): string =>
  text
    .replace(/<\/?untrusted_web_content[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);

/** The names of the tools that the app declares to the voice model. */
const declaredIn = (frame: unknown): string[] | undefined => {
  const setup = (frame as { setup?: { tools?: { functionDeclarations?: { name?: string }[] }[] } } | null)?.setup;
  return setup?.tools?.flatMap(tool => tool.functionDeclarations ?? []).map(each => String(each.name));
};

export async function playFakeOnIphone(
  task: Task,
  variant: Variant,
  script: Script,
  device: Simulator,
  logPath: string
): Promise<IosSession> {
  const clips = Object.keys(variant.says);
  const clock = realClock;
  let models: FakeModelsHost | undefined;
  let tap: AppTap | undefined;
  let declared: readonly string[] = [];
  const noSuchTool = new Set<string>();
  const cast = <T>(player: T | undefined): T => {
    if (!player) {
      throw new Error('voice-bench: the app called before the stage was ready');
    }
    return player;
  };
  const stage = await startStage({
    task,
    variant: { ...variant, limitMs: Math.min(variant.limitMs ?? LIMIT_MS, LIMIT_MS) },
    clock,
    tap: options => {
      tap = createAppTap(options);
      return tap;
    },
    runOf: matchNewestRequest,
    backend: () => ({ next: (n, request, dir, signal) => cast(models).backend.next(n, request, dir, signal) }),
    voice: ({ origin, runOf }) => {
      models = createFakeModels({ clock, language: task.language, clips, runOf, origin, inNoise: variant.noise !== undefined });
      return () => fakeUpstream(cast(models));
    },
    watchers: [
      {
        fromProduct(frame) {
          declared = declaredIn(frame) ?? declared;
        },
        // The scripts use the extension's tool names. The app's are the same where it has the tool; where it has none,
        // nothing is put in its place.
        fromModel(frame) {
          const calls = (frame as { toolCall?: { functionCalls?: { name?: string }[] } } | null)?.toolCall?.functionCalls ?? [];
          for (const { name = '' } of calls) {
            if (!declared.includes(name)) {
              noSuchTool.add(name);
            }
          }
        }
      }
    ]
  });
  try {
    const adapter = await createIosAdapter(stage, cast(tap), device);
    try {
      // The script starts when the voice does: it waits for what it hears.
      let scriptError: unknown;
      const begin = adapter.startVoice;
      adapter.startVoice = async () => {
        await begin();
        cast(models)
          .play(script)
          .catch((error: unknown) => {
            scriptError = error;
          });
      };
      // The app is busy as long as a step is open, also while the model has nothing to do.
      const working = (): boolean => {
        const actions = ofType(stage.log.events, 'action');
        const last = actions.at(-1);
        return last?.data.phase === 'start' && clock.now() - last.t < STEP_MS;
      };
      const backend = { ...stage.backend, open: () => stage.backend.open() + (working() ? 1 : 0) };
      const { grade } = await playOnStage({ ...stage, backend }, adapter, { clip: id => placeholderClip(clips, id), settleMs: SETTLE_MS });
      const remarks = new Set([
        ...(scriptError === undefined
          ? []
          : [`the script could not go on: ${short(scriptError instanceof Error ? scriptError.message : String(scriptError))}`]),
        ...stage.toolErrors.map(error => `page tool: ${short(error)}`),
        ...adapter.remarks()
      ]);
      return { grade, events: [...stage.log.events], noSuchTool: [...noSuchTool], remarks: [...remarks] };
    } finally {
      await adapter.close();
    }
  } finally {
    // Also when it broke halfway: the log is what tells where.
    writeLog(logPath, stage.log.events);
    await stage.close();
  }
}
