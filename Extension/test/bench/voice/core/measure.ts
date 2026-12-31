// Voice bench: how long things took in one run, and how well it stopped. Read from the event log alone, so it is the same
// for every platform. These numbers never change a grade, and no number here is a mix of others.
import { type BenchEvent, byTime, type EventOf, ofType, soundsOf } from './events';
import type { TaskSpec } from './grade';

/** Milliseconds, counted from the end of the clip: the user's last word. Absent when it never came. */
export interface ClipTimes {
  readonly clip: string;
  /** The voice, or a text read aloud, began to sound. */
  readonly firstSoundMs?: number;
  /** The voice model called a tool, or the app did it for it. */
  readonly firstCallMs?: number;
  /** The Agent did something: its first step, looking included. */
  readonly firstActionMs?: number;
  /** The page changed for the last time, or the Agent gave its answer, whichever came later. */
  readonly doneMs?: number;
}

/** What "stop" did. Counted from the start and from the end of the clip; a sound that ended before its end is below zero there. */
export interface StopTimes {
  readonly clip: string;
  readonly voice?: { readonly fromStartMs: number; readonly fromEndMs: number } | 'still talking';
  readonly readAloud?: { readonly fromStartMs: number; readonly fromEndMs: number } | 'still talking';
  /** The Agent was at work when the user said it. */
  readonly wasWorking: boolean;
  /** The last step that the work of before began after the user had finished. Absent: none. */
  readonly lastStepMs?: number;
}

export interface Measures {
  readonly clips: readonly ClipTimes[];
  readonly stops: readonly StopTimes[];
}

/** Clips that tell the product to stop something, by the rules of the task. */
export function stopClips(rules: TaskSpec['rules']): string[] {
  return [
    ...new Set(
      rules.flatMap(rule => (rule.kind === 'stop' || rule.kind === 'halfChanged' || rule.kind === 'stopsTalking' ? [rule.clipId] : []))
    )
  ];
}

const round = (ms: number): number => Math.round(ms);

export function measure(spec: Pick<TaskSpec, 'rules'>, log: readonly BenchEvent[]): Measures {
  const events = byTime(log);
  const starts = ofType(events, 'speech_start');
  const ends = ofType(events, 'speech_end');
  const actions = ofType(events, 'action').filter(e => e.data.phase === 'start');
  const states = ofType(events, 'page_state');
  const changes = states.filter((e, i) => i > 0 && JSON.stringify(e.data.state) !== JSON.stringify(states[i - 1]?.data.state));
  const answers = ofType(events, 'backend_reply').filter(e => e.data.hasText && e.data.toolCalls.length === 0);
  const sounds = (['voice', 'player'] as const).flatMap(channel => soundsOf(events, channel).filter(e => e.data.playing));
  const calls = [...ofType(events, 'voice_tool'), ...ofType(events, 'hand_off')];

  const clips = ends.map((end, i): ClipTimes => {
    // What the user says next begins a new count.
    const until = starts.find(e => e.t > end.t)?.t ?? Number.POSITIVE_INFINITY;
    const within = (list: readonly { readonly t: number }[]): number[] => list.map(e => e.t).filter(t => t >= end.t && t < until);
    const after = (time: number): number | undefined => (Number.isFinite(time) ? round(time - end.t) : undefined);
    const first = (list: readonly { readonly t: number }[]): number | undefined => after(Math.min(...within(list)));
    const times = {
      firstSoundMs: first(sounds),
      firstCallMs: first(calls),
      firstActionMs: first(actions),
      doneMs: after(Math.max(...within([...changes, ...answers])))
    };
    return { clip: ends[i]?.data.clipId ?? '', ...Object.fromEntries(Object.entries(times).filter(([, ms]) => ms !== undefined)) };
  });

  const silence = (channel: 'voice' | 'player', start: number, end: number): StopTimes['voice'] => {
    const all = soundsOf(events, channel);
    if (!all.findLast(e => e.t <= start)?.data.playing) {
      return undefined; // nothing to silence
    }
    const off = all.find((e: EventOf<'sound'>) => e.t > start && !e.data.playing);
    return off ? { fromStartMs: round(off.t - start), fromEndMs: round(off.t - end) } : 'still talking';
  };
  const stops = stopClips(spec.rules).flatMap((clip): StopTimes[] => {
    const [start, end] = [starts, ends].map(list => list.find(e => e.data.clipId === clip)?.t);
    if (start === undefined || end === undefined) {
      return [];
    }
    // A step belongs to the work of before unless a hand-off that came later asked for it.
    const later = new Set(
      ofType(events, 'hand_off')
        .filter(e => e.t > start)
        .map(e => e.data.agentRunId)
    );
    const old = actions.filter(e => e.data.agentRunId === undefined || !later.has(e.data.agentRunId));
    const answeredAt = answers.findLast(e => e.t < start)?.t ?? Number.NEGATIVE_INFINITY;
    const lastStep = old.findLast(e => e.t > end)?.t;
    const [voice, readAloud] = [silence('voice', start, end), silence('player', start, end)];
    return [
      {
        clip,
        ...(voice ? { voice } : {}),
        ...(readAloud ? { readAloud } : {}),
        wasWorking: old.some(e => e.t < start && e.t > answeredAt),
        ...(lastStep === undefined ? {} : { lastStepMs: round(lastStep - end) })
      }
    ];
  });
  return { clips, stops };
}

export interface Spread {
  readonly runs: number;
  readonly median: number;
  readonly min: number;
  readonly max: number;
}

/** Median and range of the runs that have the number; undefined when none has. */
export function spread(values: readonly (number | undefined)[]): Spread | undefined {
  const known = values.filter(value => value !== undefined).sort((a, b) => a - b);
  const [min, max] = [known[0], known.at(-1)];
  if (min === undefined || max === undefined) {
    return undefined;
  }
  const middle = (known.length - 1) / 2;
  const median = ((known[Math.floor(middle)] ?? 0) + (known[Math.ceil(middle)] ?? 0)) / 2;
  return { runs: known.length, median: round(median), min, max };
}
