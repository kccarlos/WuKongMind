// Voice bench: one timeline per run, made for a reader that has only text. It comes from the event log and, if they
// exist, the word times of the clips. It adds nothing that is not in there: what is an estimate is called one.
import { byTime, type BenchEvent, ofType, type PageState, soundsOf } from '../core/events';
import { type Grade, pageChanges } from '../core/grade';
import type { NoiseFacts } from '../core/noise';
import { type ClipWords, clipOf, type SpokenWord, TONE_TOOL, wordsInRun } from '../core/words';
import { noiseText } from './listen';

export type Lane = 'user' | 'heard' | 'voice' | 'player' | 'hand-off' | 'backend' | 'action' | 'page' | 'bench';
export const LANES: readonly Lane[] = ['user', 'heard', 'voice', 'player', 'hand-off', 'backend', 'action', 'page', 'bench'];

export interface Row {
  /** ms since run_start. */
  readonly at: number;
  /** Set when it lasts. */
  readonly until?: number;
  readonly lane: Lane;
  readonly text: string;
  /** Where in the user's speech this happened, such as `at "糖" (7/12)`. Only while a clip with word times is playing. */
  readonly word?: string;
}

/** What followed a clip, in ms from the END of the clip. A negative number happened while the user was still talking. */
export interface AfterClip {
  readonly clipId: string;
  readonly start: number;
  readonly end: number;
  readonly interrupts: boolean;
  /** Sound that was playing when the clip began. `overlap` is how long it went on from the clip's first sample. */
  readonly silent: readonly {
    readonly channel: 'voice' | 'player';
    readonly measured: boolean;
    /** Undefined: it never stopped. */
    readonly after?: number;
    readonly overlap?: number;
    readonly word?: string;
  }[];
  readonly handOff?: { readonly after: number; readonly what: string };
  readonly lastChange?: { readonly after: number; readonly what: string };
  readonly firstSentence?: { readonly after: number; readonly text: string };
}

export interface Timeline {
  readonly runId: string;
  /** The user was in a noisy place, on purpose. */
  readonly noise?: NoiseFacts;
  /** The same run in a quiet room, such as `milk-tea/stop`. */
  readonly quietTwin?: string;
  readonly rows: readonly Row[];
  readonly clips: readonly AfterClip[];
  readonly words: readonly SpokenWord[];
  /** Clips whose "words" are the tones of a placeholder. */
  readonly toneClips: readonly string[];
  readonly clipsWithoutWords: readonly string[];
  readonly backend: {
    readonly requests: number;
    readonly slowest?: { readonly n: number; readonly ms: number };
    readonly unanswered: readonly number[];
  };
  readonly endsAt: number;
  readonly grade?: Grade;
}

/** What a tool was given or answered, short enough for one line of the table. Older logs have none. */
const short = (text: string | undefined): string => (!text ? '' : text.length > 120 ? ` ${text.slice(0, 120)}…` : ` ${text}`);

const show = (value: PageState[string] | undefined): string => (value === undefined ? '(missing)' : JSON.stringify(value));

/** Page changes as text, with the action behind each. */
function changesOf(events: readonly BenchEvent[]): { at: number; seenAt: number; what: string }[] {
  const states = byTime(ofType(events, 'page_state') as BenchEvent[]) as ReturnType<typeof ofType<'page_state'>>;
  let before = states[0]?.data.state ?? {};
  return pageChanges(events).map(change => {
    const seen = states.find(e => e.data.state === change.after);
    const what = change.fields.map(field => `${field}: ${show(before[field])} -> ${show(change.after[field])}`).join('; ');
    before = change.after;
    return {
      at: change.startedAt,
      seenAt: seen?.t ?? change.startedAt,
      what: `${what}${seen?.data.callId ? ` [by ${seen.data.callId}${change.agentRunId ? `, ${change.agentRunId}` : ''}]` : ' [no action open]'}`
    };
  });
}

function rowsOf(
  events: readonly BenchEvent[],
  changes: ReturnType<typeof changesOf>,
  says: Readonly<Record<string, string>>
): Omit<Row, 'word'>[] {
  const endOf = <T extends BenchEvent>(list: readonly T[], same: (event: T) => boolean): number | undefined => list.find(same)?.t;
  const actions = ofType(events, 'action');
  const replies = ofType(events, 'backend_reply');
  const requests = ofType(events, 'backend_request');
  const runOf = (n: number): string => requests.find(e => e.data.n === n)?.data.agentRunId ?? 'unknown run';
  const textOf = (clipId: string): string => (says[clipOf(clipId)] ? `: "${says[clipOf(clipId)]}"` : '');
  const lasts = (until: number | undefined): { until?: number } => (until === undefined ? {} : { until });
  const sounds = (['voice', 'player'] as const).flatMap(channel => {
    const list = soundsOf(events, channel);
    return list.flatMap((event, i): Omit<Row, 'word'>[] => {
      if (!event.data.playing) {
        return list[i - 1]?.data.playing === false || i === 0 ? [] : [{ at: event.t, lane: channel, text: 'SILENT' }];
      }
      const text = `SOUND starts (${event.data.measured ? 'measured' : 'estimated'})${event.data.text ? `: "${event.data.text}"` : ''}`;
      return [{ at: event.t, lane: channel, text, ...lasts(list[i + 1]?.t) }];
    });
  });

  const rowsFor = (event: BenchEvent): Omit<Row, 'word'>[] => {
    const at = event.t;
    switch (event.type) {
      case 'speech_start':
        return [
          {
            at,
            lane: 'user',
            text: `STARTS clip "${event.data.clipId}"${textOf(event.data.clipId)}`,
            ...lasts(endOf(ofType(events, 'speech_end'), e => e.data.clipId === event.data.clipId))
          }
        ];
      case 'speech_end':
        return [{ at, lane: 'user', text: `ends clip "${event.data.clipId}"` }];
      case 'heard':
        return [{ at, lane: 'heard', text: `${event.data.final ? 'final' : 'partial'}: "${event.data.text}"` }];
      case 'voice_said':
        return [{ at, lane: 'voice', text: `says "${event.data.text}" (about: ${event.data.about})` }];
      case 'voice_saying':
        return []; // the same words as in voice_said, a few at a time
      case 'noise':
        return [{ at, lane: 'user', text: `is in NOISE: ${noiseText(event.data)}` }];
      case 'voice_interrupted':
        return [{ at, lane: 'voice', text: 'INTERRUPTED: the model noticed the user and dropped its own sound' }];
      case 'voice_tool':
        return event.data.name === 'hand_off_to_agent'
          ? []
          : [{ at, lane: 'voice', text: `uses its tool ${event.data.name}${short(event.data.args)}` }];
      case 'voice_tool_result':
        return [
          {
            at,
            lane: 'voice',
            text: `tool ${event.data.name} ${event.data.failed ? 'FAILED' : 'answered'}:${short(event.data.result)}`
          }
        ];
      case 'hand_off': {
        // It lasts until its result is handed over, or until the next hand-off or a cancel ends it. Progress is no result.
        const isResult = (e: BenchEvent): boolean => e.type === 'briefing' && e.data.kind !== 'agent progress';
        const isOver = (e: BenchEvent): boolean =>
          e.type === 'hand_off'
          || e.type === 'hand_off_cancelled'
          || (isResult(e) && e.type === 'briefing' && e.data.agentRunId === event.data.agentRunId);
        const until = events.find(e => e.seq > event.seq && isOver(e))?.t;
        const before = events
          .filter(e => e.seq < event.seq && (e.type === 'hand_off' || e.type === 'hand_off_cancelled' || isResult(e)))
          .at(-1);
        const replaced = before?.type === 'hand_off' ? `, REPLACING ${before.data.agentRunId}` : '';
        return [{ at, lane: 'hand-off', text: `${event.data.agentRunId} STARTS${replaced}: "${event.data.text}"`, ...lasts(until) }];
      }
      case 'hand_off_cancelled':
        return [{ at, lane: 'hand-off', text: 'CANCEL asked by the voice' }];
      case 'briefing':
        return [
          { at, lane: 'hand-off', text: `${event.data.agentRunId ?? 'unknown run'} result handed to the voice (${event.data.kind})` }
        ];
      case 'backend_request': {
        const until = endOf(replies, e => e.data.n === event.data.n);
        const text = `request ${event.data.n} (${event.data.agentRunId ?? 'unknown run'})${until === undefined ? ', NEVER answered' : ''}`;
        return [{ at, lane: 'backend', text, ...lasts(until) }];
      }
      case 'backend_held':
        return [{ at, lane: 'backend', text: `reply ${event.data.n} is ready; the bench HOLDS it on purpose` }];
      case 'backend_released':
        return [
          {
            at,
            lane: 'backend',
            text: `reply ${event.data.n} ${event.data.reason === 'released' ? 'let go by the bench' : 'dropped: the run was stopped'}`
          }
        ];
      case 'backend_reply':
        return [
          {
            at,
            lane: 'backend',
            text: `reply ${event.data.n} (${runOf(event.data.n)}): ${event.data.toolCalls.join(', ') || (event.data.hasText ? 'the answer' : 'nothing')}`
          }
        ];
      case 'action': {
        const { callId, tool, phase, ok, agentRunId = 'unknown run' } = event.data;
        const until = endOf(actions, e => e.data.phase === 'end' && e.data.callId === callId);
        const name = `${tool} ${callId}`;
        return phase === 'start'
          ? [{ at, lane: 'action', text: `${name} STARTS (${agentRunId})${until === undefined ? ', no end seen' : ''}`, ...lasts(until) }]
          : [{ at, lane: 'action', text: `${name} ends${ok === false ? ' with an ERROR' : ''}` }];
      }
      case 'page_read':
        return [{ at, lane: 'page', text: `${event.data.path} read by the ${event.data.by}` }];
      case 'revisited':
        return [{ at, lane: 'page', text: `after the run, on ${event.data.as}: ${JSON.stringify(event.data.state)}` }];
      case 'rate_limited':
        return [{ at, lane: 'bench', text: `RATE LIMIT (${event.data.service}): ${event.data.message}` }];
      case 'spent':
        return [{ at, lane: 'bench', text: `spent $${event.data.usd} (${event.data.service}: ${event.data.detail})` }];
      case 'voice_model':
        return [{ at, lane: 'bench', text: `voice model: ${event.data.model}` }];
      case 'voice_closed':
        return [
          {
            at,
            lane: 'bench',
            text: `the provider CLOSED the voice line (${event.data.code}${event.data.reason && `: ${event.data.reason}`})`
          }
        ];
      case 'trigger_fired':
        return [{ at, lane: 'bench', text: `the moment for clip "${event.data.clipId}" has come` }];
      case 'trigger_missed':
        return [{ at, lane: 'bench', text: `clip "${event.data.clipId}" was NOT played: ${event.data.reason}` }];
      case 'run_start':
        return [{ at, lane: 'bench', text: `run starts: ${event.data.task}` }];
      case 'run_end':
        return [{ at, lane: 'bench', text: `run ends: ${event.data.reason}` }];
      case 'page_state':
      case 'sound':
        return []; // shown as changes and as stretches of sound
    }
  };
  return [
    ...events.flatMap(rowsFor),
    ...sounds,
    ...changes.map(change => ({ at: change.seenAt, lane: 'page' as const, text: `CHANGED ${change.what}` }))
  ];
}

export interface TimelineOptions {
  /** Word times, one per clip. */
  readonly sidecars?: readonly ClipWords[];
  readonly grade?: Grade;
  /** The text of every clip, from the task's variant. */
  readonly says?: Readonly<Record<string, string>>;
  readonly quietTwin?: string;
}

export function buildTimeline(
  events: readonly BenchEvent[],
  { sidecars = [], grade, says = {}, quietTwin }: TimelineOptions = {}
): Timeline {
  const zero = ofType(events, 'run_start')[0]?.t ?? events[0]?.t ?? 0;
  const words = wordsInRun(events, sidecars).map(word => ({ ...word, start: word.start - zero, end: word.end - zero }));
  const starts = ofType(events, 'speech_start').sort((a, b) => a.t - b.t);
  const endOf = (clipId: string): number => ofType(events, 'speech_end').find(e => e.data.clipId === clipId)?.t ?? Number.NaN;

  const wordAt = (at: number): string | undefined => {
    const clip = starts.find(e => e.t - zero <= at && endOf(e.data.clipId) - zero > at)?.data.clipId;
    const spoken = clip ? words.filter(word => word.clipId === clip) : [];
    const last = spoken.filter(word => word.start <= at).at(-1);
    if (spoken.length === 0) {
      return undefined;
    }
    return last ? `${last.end > at ? 'at' : 'after'} "${last.text}" (${last.index + 1}/${spoken.length})` : 'before the first word';
  };
  const withWord = (at: number): { word?: string } => {
    const word = wordAt(at);
    return word ? { word } : {};
  };

  const changes = changesOf(events);
  const rows = rowsOf(events, changes, says)
    .map((row, i) => ({ row, i }))
    .sort((a, b) => a.row.at - b.row.at || a.i - b.i)
    .map(({ row }): Row => {
      const at = row.at - zero;
      return {
        ...row,
        at,
        ...(row.until === undefined ? {} : { until: row.until - zero }),
        ...(row.lane === 'user' || row.lane === 'bench' ? {} : withWord(at))
      };
    });

  const clips = starts.map((clip, i): AfterClip => {
    const { clipId } = clip.data;
    const end = endOf(clipId);
    const next = starts[i + 1]?.t ?? Number.POSITIVE_INFINITY;
    const within = <T extends { readonly t: number }>(list: readonly T[]): T[] => list.filter(e => e.t >= clip.t && e.t < next);
    const silent = (['voice', 'player'] as const).flatMap(channel => {
      const sounds = soundsOf(events, channel);
      const playing = sounds.filter(e => e.t < clip.t).at(-1);
      if (!playing?.data.playing) {
        return [];
      }
      const stop = sounds.find(e => e.t >= clip.t && !e.data.playing);
      return [
        {
          channel,
          measured: playing.data.measured === true,
          ...(stop ? { after: stop.t - end, overlap: stop.t - clip.t, ...withWord(stop.t - zero) } : {})
        }
      ];
    });
    const handOff = within(byTime(events).filter(e => e.type === 'hand_off' || e.type === 'hand_off_cancelled'))[0];
    const lastChange = within(changes.map(change => ({ ...change, t: change.at }))).at(-1);
    const sentence = within(byTime(events).filter(e => e.type === 'voice_said')).find(e => e.t >= end);
    return {
      clipId,
      start: clip.t - zero,
      end: end - zero,
      interrupts: i > 0,
      silent,
      ...(handOff ? { handOff: { after: handOff.t - end, what: handOff.type === 'hand_off' ? handOff.data.agentRunId : 'cancel' } } : {}),
      ...(lastChange ? { lastChange: { after: lastChange.t - end, what: lastChange.what } } : {}),
      ...(sentence?.type === 'voice_said' ? { firstSentence: { after: sentence.t - end, text: sentence.data.text } } : {})
    };
  });

  const requests = ofType(events, 'backend_request');
  const waits = requests.flatMap(e => {
    const reply = ofType(events, 'backend_reply').find(r => r.data.n === e.data.n);
    return reply ? [{ n: e.data.n, ms: reply.t - e.t }] : [];
  });
  const slowest = waits.reduce<(typeof waits)[number] | undefined>(
    (worst, wait) => (!worst || wait.ms > worst.ms ? wait : worst),
    undefined
  );
  const noise = ofType(events, 'noise')[0]?.data;
  const known = new Map(sidecars.map(sidecar => [sidecar.clip, sidecar]));
  const played = [...new Set(starts.map(e => clipOf(e.data.clipId)))];
  return {
    runId: events[0]?.runId ?? 'empty log',
    ...(noise ? { noise, ...(quietTwin ? { quietTwin } : {}) } : {}),
    rows,
    clips,
    words,
    toneClips: played.filter(clip => known.get(clip)?.tool === TONE_TOOL),
    clipsWithoutWords: played.filter(clip => !known.has(clip)),
    backend: {
      requests: requests.length,
      ...(slowest ? { slowest } : {}),
      unanswered: requests.filter(e => !waits.some(wait => wait.n === e.data.n)).map(e => e.data.n)
    },
    endsAt: Math.max(...events.map(e => e.t)) - zero,
    ...(grade ? { grade } : {})
  };
}

// ---------------------------------------------------------------- as text

const seconds = (ms: number): string => (ms / 1000).toFixed(3);
const signed = (ms: number): string => `${ms < 0 ? '-' : '+'}${seconds(Math.abs(ms))}`;
const plusMs = (ms: number): string => `${ms < 0 ? '' : '+'}${Math.round(ms)} ms`;

function numbersOf(clip: AfterClip): string[] {
  const name = `${clip.interrupts ? 'clip' : 'opening clip'} "${clip.clipId}" ${seconds(clip.start)} to ${seconds(clip.end)}; ms after its end:`;
  const nothing = 'none before the next clip';
  return [
    name,
    ...clip.silent.map(({ channel, measured, after, overlap, word }) => {
      const how = measured ? 'measured' : 'estimated';
      return after === undefined || overlap === undefined
        ? `  ${channel} silent           never (${how})`
        : `  ${channel} silent           ${plusMs(after)} (${how}; it talked on for ${Math.round(overlap)} ms after the user had cut in${word ? `, until ${word}` : ''})`;
    }),
    ...(clip.interrupts && clip.silent.length === 0 ? ['  voice silent           it was not talking when the user began'] : []),
    `  first hand-off/cancel  ${clip.handOff ? `${plusMs(clip.handOff.after)} (${clip.handOff.what})` : nothing}`,
    `  last page change began ${clip.lastChange ? `${plusMs(clip.lastChange.after)} (${clip.lastChange.what})` : nothing}`,
    `  first sentence         ${clip.firstSentence ? `${plusMs(clip.firstSentence.after)} "${clip.firstSentence.text}"` : nothing}`
  ];
}

export function renderHeader(timeline: Timeline): string {
  const { grade, noise, quietTwin = 'the same run without noise', backend, clipsWithoutWords, toneClips } = timeline;
  const { slowest, unanswered } = backend;
  return [
    `RUN ${timeline.runId}`,
    ...(noise ? [`NOISE on purpose: ${noiseText(noise)}. Compare with ${quietTwin} first.`] : []),
    ...(grade
      ? [
          `GRADE ${grade.outcome}${grade.segment ? `, first broken stage by the grader: ${grade.segment}` : ''}`,
          ...grade.reasons.map(reason => `  - ${reason}`),
          ...(grade.notes ?? []).map(note => `  note: ${note}`)
        ]
      : ['GRADE not given (pass the grade file to see it)']),
    '',
    'NUMBERS',
    ...timeline.clips.flatMap(numbersOf),
    `backend: ${backend.requests} requests${slowest ? `, slowest reply ${slowest.ms} ms (request ${slowest.n})` : ''}${unanswered.length > 0 ? `, never answered: ${unanswered.join(', ')}` : ''}`,
    ...(clipsWithoutWords.length > 0 ? [`word times: UNKNOWN for ${clipsWithoutWords.join(', ')} (no .words.json)`] : []),
    ...(toneClips.length > 0
      ? [
          `word times: ${toneClips.join(', ')} ${toneClips.length > 1 ? 'are placeholders' : 'is a placeholder'} made of tones; the "words" are tone letters, not the task's text`
        ]
      : [])
  ].join('\n');
}

const NOTE_WIDTH = 16;

function table(rows: readonly Row[], timeOf: (ms: number) => string, title: string): string {
  const line = (time: string, lane: string, word: string, text: string): string =>
    `${time.padStart(9)}  ${lane.padEnd(8)}  ${word.padEnd(NOTE_WIDTH)}  ${text}`.trimEnd();
  return [
    line(title, 'lane', 'user is', 'what'),
    ...rows.map(row =>
      line(
        timeOf(row.at),
        row.lane,
        row.word ?? '',
        `${row.text}${row.until === undefined ? '' : ` (${Math.round(row.until - row.at)} ms)`}`
      )
    )
  ].join('\n');
}

/** Every event of the run; the header first. */
export function renderTimeline(timeline: Timeline): string {
  return `${renderHeader(timeline)}\n\nTIMELINE (seconds from the start of the run)\n${table(timeline.rows, seconds, 'time')}\n`;
}

/** The time around one clip, word by word, in seconds from the END of the clip. */
export function renderAround(timeline: Timeline, clipId: string, aroundMs = 3_000): string {
  const clip = timeline.clips.find(c => c.clipId === clipId);
  if (!clip) {
    throw new Error(`clip "${clipId}" was not played; played: ${timeline.clips.map(c => c.clipId).join(', ') || 'none'}`);
  }
  const rows = [
    ...timeline.rows,
    ...timeline.words.map((word): Row => ({ at: word.start, until: word.end, lane: 'user', text: `word ${word.index + 1} "${word.text}"` }))
  ]
    .filter(row => (row.until ?? row.at) >= clip.start - aroundMs && row.at <= clip.end + aroundMs)
    .sort((a, b) => a.at - b.at);
  return `${numbersOf(clip).join('\n')}\n\nAROUND "${clipId}" (seconds from the END of the clip; minus = before)\n${table(rows, ms => signed(ms - clip.end), 'offset')}\n`;
}
