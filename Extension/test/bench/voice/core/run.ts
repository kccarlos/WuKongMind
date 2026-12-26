// Voice bench: plays one variant of a task against whatever is behind the adapter, and grades it.
//
// One loop does everything, tick by tick: read the page, let a held reply go, say the next thing when the run has
// reached its state, answer a question the voice asked, and stop when nothing happens any more. Speech runs beside the
// loop, so the page is watched while the user talks.
import type { HeldBackend, VoiceAdapter } from './adapter';
import type { Clip } from './audio';
import type { Clock } from './clock';
import { type EventLog, forMatching, ofType, type PageState } from './events';
import { type Grade, grade, type TaskSpec } from './grade';
import { asksToRepeat, questionsIn } from './language';
import { addNoise, type NoiseRecording } from './noise';
import { trackPageState } from './page-tracker';
import type { Moment, Task, UserMove, Variant } from './task';
import { voiceIsQuiet } from './task';

export interface RunDeps {
  readonly adapter: VoiceAdapter;
  readonly log: EventLog;
  readonly clock: Clock;
  readonly backend: HeldBackend;
  /** The sound of a clip, by its id in the variant. */
  readonly clip: (id: string) => Clip | Promise<Clip>;
  readonly url: (path: string) => string;
  /** A real recording for the variants in a noisy place. Default: the noise that the bench makes itself. */
  readonly noise?: NoiseRecording;
  /** The run is over when nothing has happened for this long. Longer for real models, which think. */
  readonly settleMs?: number;
  readonly pollMs?: number;
  /** Ends the run at once, for example when the spending cap is reached. */
  readonly abort?: () => string | undefined;
}

export interface RunResult {
  readonly grade: Grade;
  readonly initial: PageState;
  readonly final: PageState;
}

export const specOf = (task: Task, variant: Variant): TaskSpec => ({ ...variant, id: `${task.id}/${variant.id}` });

const DEFAULT_LIMIT_MS = 120_000;
/** The same question may be put again after an unclear answer, but the user does not repeat themselves for ever. */
const MAX_SAME_ANSWER = 2;
const MAX_REPEATS = 2;

export async function runVariant(task: Task, variant: Variant, deps: RunDeps): Promise<RunResult> {
  const { adapter, log, clock, backend, settleMs = 6_000, pollMs = 50 } = deps;
  const spec = specOf(task, variant);
  log.emit('run_start', { task: spec.id });
  const clips = new Map<string, Clip>();
  for (const id of Object.keys(variant.says)) {
    clips.set(id, await deps.clip(id));
  }
  if (variant.noise) {
    const noisy = addNoise([...clips.values()], variant.noise, deps.noise);
    log.emit('noise', noisy.facts);
    noisy.clips.forEach((clip, id) => void clips.set(id, clip));
    await adapter.background(noisy.bed);
  }
  for (const clip of clips.values()) {
    await adapter.load(clip);
  }
  await adapter.open(deps.url(variant.page ?? task.page));
  await adapter.startVoice();
  const page = trackPageState(log, () => adapter.readPage(task.state));
  const initial = await page.read();

  const startedAt = clock.now();
  const waiting: UserMove[] = [...variant.moves];
  const played = new Map<string, number>();
  const repeated = new Map<string, number>();
  let lastClip = '';
  let heardUpTo = 0;
  let readyBefore = false;
  let releasedOnce = false;
  let speaking: Promise<void> | undefined;
  let speechError: unknown;
  let reason: string | undefined;

  const say = (clip: string, trigger: string): void => {
    // A clip has one id per playing, so a second time gets its own.
    const times = (played.get(clip) ?? 0) + 1;
    played.set(clip, times);
    lastClip = clip;
    const id = times > 1 ? `${clip}#${times}` : clip;
    const sound = clips.get(clip);
    log.emit('trigger_fired', { trigger, clipId: id });
    speaking = (times > 1 && sound ? adapter.load({ ...sound, id }) : Promise.resolve())
      .then(() => adapter.play(id))
      .catch((error: unknown) => {
        speechError = error;
      })
      .finally(() => {
        speaking = undefined;
      });
  };
  const miss = (move: UserMove, why: string): void =>
    log.emit('trigger_missed', {
      trigger: move.clip,
      clipId: move.clip,
      reason: why,
      ...(move.whenMissed === 'fail' ? { blame: 'product' as const } : {})
    });

  while (reason === undefined) {
    adapter.tick?.();
    const now = clock.now();
    const state = await page.read();
    // An event may be announced a little ahead of its time; conditions see only what has already happened.
    const moment: Moment = { state, initial, now, events: forMatching(log.events.filter(event => event.t <= now)) };

    if (variant.hold && !releasedOnce && backend.holding() && variant.hold.until(moment)) {
      releasedOnce = backend.release();
    }

    // The voice did not catch the last sentence: the user says it again, before anything else.
    const fresh = speaking ? [] : ofType(moment.events, 'voice_said').slice(heardUpTo);
    const spokenAt = ofType(moment.events, 'speech_end').at(-1)?.t ?? Number.POSITIVE_INFINITY;
    const again =
      (repeated.get(lastClip) ?? 0) < MAX_REPEATS
      && fresh.some(e => e.t >= spokenAt && asksToRepeat(e.data.text, variant.noise !== undefined));
    if (again && voiceIsQuiet(moment)) {
      heardUpTo += fresh.length;
      repeated.set(lastClip, (repeated.get(lastClip) ?? 0) + 1);
      say(lastClip, 'the voice asked to hear it again');
    }

    const move = waiting[0];
    if (!speaking && !again && move) {
      if (move.before?.(moment)) {
        waiting.shift();
        miss(move, 'the point of no return had already passed');
      } else {
        const ready = move.when?.(moment) ?? true;
        // Two readings in a row, so a state that only flickers does not count.
        const settled: boolean = ready && (readyBefore || !move.when);
        readyBefore = ready && !settled;
        if (settled) {
          waiting.shift();
          say(move.clip, move.clip);
        }
      }
    }
    if (!speaking && !again) {
      const reply = variant.replies?.find(
        r => (played.get(r.clip) ?? 0) < MAX_SAME_ANSWER && fresh.some(e => questionsIn(e.data.text).some(q => r.toQuestion.test(q)))
      );
      if (reply && voiceIsQuiet(moment)) {
        heardUpTo += fresh.length;
        say(reply.clip, `answer to ${reply.toQuestion.source}`);
      } else if (!reply) {
        heardUpTo += fresh.length;
      }
    }

    const lastEvent = Math.max(
      startedAt,
      ...log.events.filter(e => e.type !== 'page_state' && e.type !== 'voice_tool_result').map(e => e.t)
    );
    if (speechError !== undefined) {
      reason = `the clip could not be played: ${speechError instanceof Error ? speechError.message : String(speechError)}`;
    } else if (deps.abort?.()) {
      reason = deps.abort() ?? 'stopped';
    } else if (ofType(log.events, 'rate_limited').length > 0) {
      reason = 'rate limit';
    } else if (now - startedAt > (variant.limitMs ?? DEFAULT_LIMIT_MS)) {
      reason = 'time limit';
    } else if (!speaking && backend.open() === 0 && voiceIsQuiet(moment) && now - lastEvent > settleMs) {
      reason = 'nothing more happened';
    } else {
      await clock.sleep(pollMs);
    }
  }

  await speaking;
  for (const move of waiting) {
    miss(move, 'the run ended before the moment came');
  }
  while (backend.holding()) {
    backend.release();
  }
  adapter.tick?.();
  const final = await page.readFinal();
  // Last by time as well as by order, whatever is still announced for later.
  const endedAt = Math.max(clock.now(), ...log.events.map(e => e.t));
  if (endedAt > clock.now()) {
    log.emit('page_state', { state: final }, { at: endedAt });
  }
  for (const [name, { path }] of Object.entries(variant.later ?? {})) {
    await adapter.visit(deps.url(path));
    log.emit('revisited', { as: name, state: await adapter.readPage(task.state) }, { at: endedAt });
  }
  log.emit('run_end', { reason }, { at: endedAt });
  return { grade: grade({ spec, initial, final, events: log.events }), initial, final };
}
