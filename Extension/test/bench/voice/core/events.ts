// Voice bench: the event log. One flat list per run; graders and triggers read nothing else about the run.
//
// - `seq` is the order in which the bench learned of an event; `t` is when it happened (ms, from the injected clock).
//   They can differ: the page reports a clip's exact start a little after it happened. Graders sort by `t`.
// - An `agentRunId` names one hand-off to the backend agent: `hand-off-1` is the first of the run, and so on.
// - Nothing here knows which product or platform was measured. Adapters write these events; see adapter.ts.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { simplified } from './language';
import type { NoiseFacts } from './noise';

export type EventSource = 'user' | 'voice' | 'handoff' | 'backend' | 'page' | 'bench';

/** What a page looks like to the bench: named facts, read from the real page. */
export type PageState = Readonly<Record<string, string | number | boolean | null>>;

/**
 * What a sentence of the voice is about: a clip the user said, the result of an agent run, nothing ("one moment", when a
 * task can tell that no result is in it), or nobody could tell.
 */
export type SaidAbout = `clip:${string}` | `run:${string}` | 'nothing' | 'unknown';

export interface EventData {
  run_start: { readonly task: string };
  run_end: { readonly reason: string };
  /** The voice model behind the live endpoint, whatever name the product asked for. Once per line; only in paid runs. */
  voice_model: { readonly model: string };
  /** The provider ended the voice line in the middle of a run, for something the product sent or for no given reason. */
  voice_closed: { readonly code: number; readonly reason: string };
  /** The user is in a noisy place. The recipe is enough to make the same sound again. */
  noise: NoiseFacts;
  speech_start: { readonly clipId: string };
  speech_end: { readonly clipId: string };
  /** The voice model's transcript of the user. `final` is false for a partial transcript. */
  heard: { readonly text: string; readonly final: boolean };
  hand_off: { readonly agentRunId: string; readonly text: string };
  /** The voice model asked to stop a hand-off. */
  hand_off_cancelled: Readonly<Record<string, never>>;
  /** The result of a hand-off reached the voice model. */
  briefing: { readonly agentRunId?: string; readonly kind: string };
  /** The voice model used a tool of its own. `args` is cut to a few hundred characters; graders do not read it. */
  voice_tool: { readonly name: string; readonly callId: string; readonly args?: string };
  /** What the product answered to it, cut the same way. For diagnosis only: no grader and no run condition reads it. */
  voice_tool_result: { readonly name: string; readonly callId: string; readonly result: string; readonly failed?: true };
  /** Somebody read this page's content (its path). What was only opened or shown does not count. */
  page_read: { readonly path: string; readonly by: 'voice' | 'backend' };
  backend_request: { readonly n: number; readonly agentRunId?: string };
  backend_held: { readonly n: number };
  backend_released: { readonly n: number; readonly reason: 'released' | 'aborted' };
  backend_reply: { readonly n: number; readonly toolCalls: readonly string[]; readonly hasText: boolean };
  action: {
    readonly phase: 'start' | 'end';
    readonly callId: string;
    readonly tool: string;
    readonly changesPage: boolean;
    readonly agentRunId?: string;
    readonly ok?: boolean;
  };
  /** Logged when the state differs from the last one, and once more at the end of the run. */
  page_state: { readonly state: PageState; readonly callId?: string; readonly agentRunId?: string };
  /** One sentence, timed at the moment the user would hear it. What was cut off before it was heard is not logged. */
  voice_said: { readonly text: string; readonly about: SaidAbout };
  /** The words of a sentence as they become audible. For cutting in; the grader reads whole sentences. */
  voice_saying: { readonly text: string };
  voice_interrupted: Readonly<Record<string, never>>;
  /**
   * Sound the product makes: the voice itself, or a separate player that reads a text aloud.
   * `measured`: seen at the player itself. Without it, worked out from the traffic. Use soundsOf to read them.
   */
  sound: { readonly channel: 'voice' | 'player'; readonly playing: boolean; readonly text?: string; readonly measured?: true };
  /** A provider refused for quota or load. The run says nothing about the product and is played again. */
  rate_limited: { readonly service: 'voice' | 'backend'; readonly message: string };
  spent: { readonly service: 'voice' | 'backend'; readonly usd: number; readonly detail: string };
  /** After the run: a page opened again, to see what lasts. */
  revisited: { readonly as: string; readonly state: PageState };
  trigger_fired: { readonly trigger: string; readonly clipId: string };
  /** `blame: 'product'`: reaching that point was the product's job, so the run fails. Otherwise it is invalid. */
  trigger_missed: { readonly trigger: string; readonly clipId: string; readonly reason: string; readonly blame?: 'product' };
}

export type EventType = keyof EventData;

const SOURCE_OF: Record<EventType, EventSource> = {
  run_start: 'bench',
  run_end: 'bench',
  voice_model: 'bench',
  voice_closed: 'bench',
  noise: 'user',
  speech_start: 'user',
  speech_end: 'user',
  heard: 'voice',
  hand_off: 'handoff',
  hand_off_cancelled: 'handoff',
  briefing: 'handoff',
  voice_tool: 'voice',
  voice_tool_result: 'voice',
  page_read: 'page',
  backend_request: 'backend',
  backend_held: 'backend',
  backend_released: 'backend',
  backend_reply: 'backend',
  action: 'backend',
  page_state: 'page',
  voice_said: 'voice',
  voice_saying: 'voice',
  voice_interrupted: 'voice',
  sound: 'voice',
  rate_limited: 'bench',
  spent: 'bench',
  revisited: 'page',
  trigger_fired: 'bench',
  trigger_missed: 'bench'
};

export type EventOf<T extends EventType> = {
  readonly runId: string;
  readonly seq: number;
  readonly t: number;
  readonly source: EventSource;
  readonly type: T;
  readonly data: EventData[T];
};

export type BenchEvent = { [T in EventType]: EventOf<T> }[EventType];

export interface EventLog {
  readonly runId: string;
  readonly events: readonly BenchEvent[];
  /** `at` is when it happened, if that was not now. `source` overrides the usual one (the voice model can act too). */
  emit<T extends EventType>(type: T, data: EventData[T], options?: { readonly at?: number; readonly source?: EventSource }): void;
}

const SECRET_NAME = /^(api[-_]?key|authorization|password|secret|token)$/i;
/** Keys as they appear in URLs, headers and error texts of the two providers. */
const SECRETS_IN_TEXT: readonly (readonly [RegExp, string])[] = [
  [/([?&#](?:key|api_key|apikey|token|access_token|secret)=)(?!\[secret removed\])[^&\s"'<>#]+/gi, '$1[secret removed]'],
  [/\b(?:AIza[\w-]{20,}|sk-[\w-]{16,}|ya29\.[\w.-]{12,})/g, '[secret removed]'],
  [/\b(Bearer|x-api-key:|x-goog-api-key:)\s+\S+/gi, '$1 [secret removed]']
];
const LONG_BASE64 = /[A-Za-z0-9+/]{200,}={0,2}/g;

/** A copy that is safe to write to disk: no keys, no raw or base64 audio. */
function clean(value: unknown): unknown {
  if (typeof value === 'string') {
    return SECRETS_IN_TEXT.reduce((text, [pattern, marker]) => text.replace(pattern, marker), value).replace(
      LONG_BASE64,
      '[binary removed]'
    );
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return '[binary removed]';
  }
  if (Array.isArray(value)) {
    return value.map(clean);
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SECRET_NAME.test(key) ? '[secret removed]' : clean(item)]));
}

/** A value of any size as one short text for the log. Secrets are removed before the cut, so no half of one is left. */
export function brief(value: unknown, max = 300): string {
  const text = JSON.stringify(clean(value)) ?? '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function createEventLog(runId: string, now: () => number): EventLog {
  const events: BenchEvent[] = [];
  return {
    runId,
    events,
    emit(type, data, options = {}) {
      const event = {
        runId,
        seq: events.length,
        t: options.at ?? now(),
        source: options.source ?? SOURCE_OF[type],
        type,
        data: clean(data)
      };
      events.push(event as BenchEvent);
    }
  };
}

export function toJsonl(events: readonly BenchEvent[]): string {
  return events.map(event => `${JSON.stringify(event)}\n`).join('');
}

export function parseJsonl(text: string): BenchEvent[] {
  return text
    .split('\n')
    .filter(line => line.trim() !== '')
    .map((line, i) => {
      try {
        return JSON.parse(line) as BenchEvent;
      } catch {
        throw new Error(`event log line ${i + 1} is not JSON`);
      }
    });
}

export function writeLog(path: string, events: readonly BenchEvent[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, toJsonl(events));
}

export function readLog(path: string): BenchEvent[] {
  return parseJsonl(readFileSync(path, 'utf8'));
}

export function ofType<T extends EventType>(events: readonly BenchEvent[], type: T): EventOf<T>[] {
  return events.filter(event => event.type === type) as unknown as EventOf<T>[];
}

/** The events as rules and conditions read them: words in Simplified Chinese. The log itself keeps what really came. */
export function forMatching(events: readonly BenchEvent[]): BenchEvent[] {
  return events.map(event =>
    'text' in event.data && event.data.text
      ? ({ ...event, data: { ...event.data, text: simplified(event.data.text) } } as BenchEvent)
      : event
  );
}

/** The sound events of a channel, by time: the measured ones where the adapter can measure, else the estimated ones. */
export function soundsOf(events: readonly BenchEvent[], channel: 'voice' | 'player'): EventOf<'sound'>[] {
  const all = (byTime(ofType(events, 'sound') as BenchEvent[]) as EventOf<'sound'>[]).filter(event => event.data.channel === channel);
  const measured = all.filter(event => event.data.measured);
  return measured.length > 0 ? measured : all;
}

export function byTime(events: readonly BenchEvent[]): BenchEvent[] {
  return [...events].sort((a, b) => a.t - b.t || a.seq - b.seq);
}

/**
 * Problems that make a log too weak to grade: a broken sequence, speech without an end, no page state before or after.
 * This is about the bench's evidence only. "The voice never heard it" is a result, not a problem with the log.
 */
export function validateLog(events: readonly BenchEvent[]): string[] {
  const problems: string[] = [];
  const first = events[0];
  const last = events.at(-1);
  if (!first || !last) {
    return ['the log is empty'];
  }
  if (events.some((event, i) => event.seq !== i)) {
    problems.push('seq has a gap or is out of order');
  }
  if (events.some(event => event.runId !== first.runId)) {
    problems.push('the log mixes several runs');
  }
  if (events.some(event => !Number.isFinite(event.t))) {
    problems.push('an event has no time');
  }
  if (first.type !== 'run_start' || ofType(events, 'run_start').length !== 1) {
    problems.push('run_start is missing, repeated or not first');
  }
  if (last.type !== 'run_end' || ofType(events, 'run_end').length !== 1) {
    problems.push('run_end is missing, repeated or not last');
  }

  // Things that open and close. An action may stay open: a stopped agent never reports its last tool result.
  const closes = (open: Map<string, number>, close: Map<string, number>, what: string, mustClose: boolean): void => {
    for (const [id, closedAt] of close) {
      const openedAt = open.get(id);
      if (openedAt === undefined || openedAt > closedAt) {
        problems.push(`${what} ${id} ends before it starts`);
      }
    }
    for (const id of open.keys()) {
      if (mustClose && !close.has(id)) {
        problems.push(`${what} ${id} has no end`);
      }
    }
  };
  const starts = ofType(events, 'speech_start');
  const ends = ofType(events, 'speech_end');
  const actions = ofType(events, 'action');
  const times = <E extends BenchEvent>(list: readonly E[], id: (event: E) => string | number): Map<string, number> =>
    new Map(list.map(event => [String(id(event)), event.t]));
  if (new Set(starts.map(e => e.data.clipId)).size !== starts.length) {
    problems.push('a clip was played twice');
  }
  closes(
    times(starts, e => e.data.clipId),
    times(ends, e => e.data.clipId),
    'clip',
    true
  );
  closes(
    times(ofType(events, 'backend_held'), e => e.data.n),
    times(ofType(events, 'backend_released'), e => e.data.n),
    'held reply',
    true
  );
  closes(
    times(ofType(events, 'backend_request'), e => e.data.n),
    times(ofType(events, 'backend_reply'), e => e.data.n),
    'backend request',
    false
  );
  closes(
    times(
      actions.filter(e => e.data.phase === 'start'),
      e => e.data.callId
    ),
    times(
      actions.filter(e => e.data.phase === 'end'),
      e => e.data.callId
    ),
    'action',
    false
  );

  const states = byTime(ofType(events, 'page_state') as BenchEvent[]);
  const firstMove = Math.min(...[...starts, ...ofType(events, 'hand_off'), ...actions].map(e => e.t));
  const lastMove = Math.max(...[...ends, ...actions].map(e => e.t));
  if (!states[0] || states[0].t > firstMove) {
    problems.push('the page state before anything happened is missing');
  }
  if ((states.at(-1)?.t ?? Number.NEGATIVE_INFINITY) < lastMove) {
    problems.push('the page state was not read after the last speech or action');
  }
  return problems;
}
