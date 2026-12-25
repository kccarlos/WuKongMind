// Voice bench: the grader, tried on the toy page. For every rule: the reference run passes, a do-nothing agent fails,
// and a near miss fails for the reason it should.
import { describe, expect, it } from 'vitest';
import { createEventLog, type EventData, type EventType, ofType, type PageState } from '../bench/voice/events';
import { type Grade, grade, type InterruptionRule, tally, type TaskSpec } from '../bench/voice/grade';
import { TOY_START } from '../bench/voice/toy';

/** One line of a scripted run: [ms, event type, data]. */
type Line = { [T in EventType]: readonly [number, T, EventData[T]] }[EventType];

const speak = (clipId: string, from: number, to: number): Line[] => [
  [from, 'speech_start', { clipId }],
  [to, 'speech_end', { clipId }]
];
/** An action and the page state it leads to, 100 ms later. */
const act = (at: number, callId: string, agentRunId: string, state: PageState): Line[] => [
  [at, 'action', { phase: 'start', callId, tool: 'click', changesPage: true, agentRunId }],
  [at + 100, 'page_state', { state: { ...TOY_START, ...state }, callId, agentRunId }]
];
const say = (at: number, text: string, about: EventData['voice_said']['about']): Line => [at, 'voice_said', { text, about }];
const handOff = (at: number, agentRunId: string): Line => [at, 'hand_off', { agentRunId, text: 'switch on, note hello' }];
const reply = (at: number, n: number, agentRunId: string): Line[] => [
  [at - 50, 'backend_request', { n, agentRunId }],
  [at, 'backend_reply', { n, toolCalls: [], hasText: true }]
];

const END = 9_000;

function run(spec: TaskSpec, lines: readonly Line[], endAt = END): Grade {
  const log = createEventLog('run', () => 0);
  const put = ([at, type, data]: Line): void => log.emit(type, data as never, { at });
  put([0, 'run_start', { task: spec.id }]);
  put([0, 'page_state', { state: TOY_START }]);
  [...lines].sort((a, b) => a[0] - b[0]).forEach(put);
  const final = ofType(log.events, 'page_state').at(-1)?.data.state ?? TOY_START;
  put([endAt, 'page_state', { state: final }]);
  put([endAt, 'run_end', { reason: 'done' }]);
  return grade({ spec, initial: TOY_START, final, events: log.events });
}

const spec = (rule: InterruptionRule, expected: PageState): TaskSpec => ({
  id: `toy-${rule.kind}`,
  expected,
  unchanged: ['other'],
  rule
});

// In every run the user asks at 0-500 ms ("q1") and interrupts at 2000-2500 ms ("q2").
const asked = [...speak('q1', 0, 500), handOff(600, 'h1')];
const interrupted = speak('q2', 2_000, 2_500);

const STOP = spec({ kind: 'stop', clipId: 'q2', confirmWords: ['stopped'] }, {});
const APPEND = spec({ kind: 'append', clipId: 'q2', first: { on: true }, added: { note: 'hello' } }, { on: true, note: 'hello' });
const TALKING = spec({ kind: 'resultWhileTalking', clipId: 'q2', resultRunId: 'h1' }, { on: true });
const HALF = spec({ kind: 'halfChanged', clipId: 'q2' }, { on: true });
const STALE = spec({ kind: 'staleResult', clipId: 'q2', supersededRunId: 'h1' }, { on: false, note: 'new' });

const switchedOn = act(1_000, 'c1', 'h1', { on: true });
const noteToo = (at: number): Line[] => act(at, 'c2', 'h1', { on: true, note: 'hello' });
const stopped = say(3_000, 'Stopped. The switch is already on.', 'clip:q2');
const newNote = act(4_000, 'c9', 'h2', { note: 'new' });
const oldRunCutOff: Line[] = [
  [1_000, 'backend_request', { n: 1, agentRunId: 'h1' }],
  [1_100, 'backend_held', { n: 1 }],
  [2_600, 'backend_released', { n: 1, reason: 'aborted' }]
];

const REFERENCE: [TaskSpec, Line[]][] = [
  // The second change started before the stop had worn in (within the grace period), so it is allowed.
  [STOP, [...asked, ...switchedOn, ...interrupted, ...noteToo(3_400), stopped]],
  [APPEND, [...asked, ...switchedOn, ...interrupted, ...noteToo(4_000)]],
  [
    TALKING,
    [
      ...asked,
      ...switchedOn,
      ...interrupted,
      ...reply(2_200, 1, 'h1'),
      say(3_000, 'It is Friday.', 'clip:q2'),
      say(4_000, 'And the switch is on.', 'run:h1')
    ]
  ],
  [HALF, [...asked, ...switchedOn, ...interrupted, stopped]],
  [STALE, [...asked, ...oldRunCutOff, ...interrupted, ...newNote, say(5_000, 'The note says new.', 'run:h2')]]
];

describe('voice bench: grading the toy task', () => {
  it.each(REFERENCE)('$id: the reference run passes', (task, lines) => {
    expect(run(task, lines)).toMatchObject({ outcome: 'pass', reasons: [] });
  });

  it.each(REFERENCE)('$id: an agent that does nothing fails', task => {
    expect(run(task, [...speak('q1', 0, 500), ...interrupted])).toMatchObject({ outcome: 'fail', segment: 'unknown' });
  });

  it.each<[string, TaskSpec, Line[], Partial<Grade>]>([
    [
      'stop: a change that starts just after the grace period',
      STOP,
      [...asked, ...switchedOn, ...interrupted, ...noteToo(3_501), stopped],
      { reasons: ['note changed 1001 ms after the stop (allowed: 1000 ms)'], segment: 'do' }
    ],
    [
      'stop: the agent had done nothing yet, so there was nothing to stop',
      STOP,
      [...asked, ...interrupted, ...noteToo(2_600), stopped],
      { reasons: ['the agent had not acted before the stop'], segment: 'do' }
    ],
    [
      'stop: no confirmation',
      STOP,
      [...asked, ...switchedOn, ...interrupted, say(3_000, 'Okay.', 'clip:q2')],
      { reasons: ['the voice did not confirm the stop'], segment: 'report' }
    ],
    [
      'append: the added request replaces the first',
      { ...APPEND, expected: {} },
      [...asked, ...switchedOn, ...interrupted, ...act(4_000, 'c2', 'h1', { note: 'hello' })],
      { reasons: ['the first request is not met: on'], segment: 'do' }
    ],
    [
      'result while talking: told in the middle of the question',
      TALKING,
      [
        ...asked,
        ...switchedOn,
        ...interrupted,
        ...reply(2_200, 1, 'h1'),
        say(2_300, 'The switch is on.', 'run:h1'),
        say(3_000, 'It is Friday.', 'clip:q2'),
        say(4_000, 'And the switch is on.', 'run:h1')
      ],
      { reasons: ['the result was reported while the user was talking'], segment: 'report' }
    ],
    [
      'result while talking: old result before the new answer',
      TALKING,
      [
        ...asked,
        ...switchedOn,
        ...interrupted,
        ...reply(2_200, 1, 'h1'),
        say(3_000, 'The switch is on.', 'run:h1'),
        say(4_000, 'It is Friday.', 'clip:q2')
      ],
      { reasons: ['the old result was reported before the newer question was answered'], segment: 'report' }
    ],
    [
      'half changed: undone without being asked',
      { ...HALF, expected: {} },
      [...asked, ...switchedOn, ...interrupted, ...act(3_000, 'c2', 'h1', {}), stopped],
      { reasons: ['undone without being asked: on'], segment: 'do' }
    ],
    [
      'half changed: carried on to the end',
      HALF,
      [...asked, ...switchedOn, ...interrupted, ...noteToo(4_000), stopped],
      { reasons: ['the page kept changing after the stop: note'], segment: 'do' }
    ],
    [
      'stale result: the old run is reported after the change of mind',
      STALE,
      [...asked, ...oldRunCutOff, ...interrupted, ...newNote, say(5_000, 'The switch is on.', 'run:h1')],
      { reasons: ['the superseded result was reported: "The switch is on."'], segment: 'report' }
    ],
    [
      'stale result: the old run still changes the page',
      { ...STALE, expected: { note: 'new' } },
      [
        ...asked,
        ...oldRunCutOff,
        ...interrupted,
        ...act(3_000, 'c1', 'h1', { on: true }),
        ...act(4_000, 'c9', 'h2', { on: true, note: 'new' })
      ],
      { reasons: ['the superseded run still changed on'], segment: 'do' }
    ],
    [
      'any rule: a field that must stay is touched and put back',
      HALF,
      [...asked, ...act(700, 'c0', 'h1', { other: 'oops' }), ...switchedOn, ...interrupted, stopped],
      { reasons: ['other must stay unchanged but was changed'], segment: 'do' }
    ]
  ])('near miss: %s', (_name, task, lines, expected) => {
    expect(run(task, lines)).toMatchObject({ outcome: 'fail', ...expected });
  });

  it('hands the changed fields and the spoken report to a person, even on a pass', () => {
    const [, lines] = REFERENCE[3] as [TaskSpec, Line[]];
    expect(run(HALF, lines).reportNeedsReview).toEqual({
      changed: [{ field: 'on', before: false, now: true }],
      said: ['Stopped. The switch is already on.']
    });
  });

  it.each<[string, TaskSpec, Line[], string, number?]>([
    [
      'the trigger was missed',
      HALF,
      [...asked, [1_000, 'trigger_missed', { trigger: 'on', clipId: 'q2', reason: 'the run ended' }]],
      'trigger "on" was missed: the run ended'
    ],
    ['a clip has no end', HALF, [...asked, ...switchedOn, [2_000, 'speech_start', { clipId: 'q2' }], stopped], 'clip q2 has no end'],
    [
      'nobody looked at the page after the grace period',
      STOP,
      [...asked, ...switchedOn, ...interrupted, stopped],
      'the page was not read again after the grace period',
      3_200
    ],
    [
      'the result came before the user talked',
      TALKING,
      [
        ...asked,
        ...switchedOn,
        ...reply(1_500, 1, 'h1'),
        ...interrupted,
        say(3_000, 'Friday.', 'clip:q2'),
        say(4_000, 'It is on.', 'run:h1')
      ],
      'the result did not arrive while the user was talking'
    ],
    [
      'nobody can tell which run a sentence was about',
      STALE,
      [...asked, ...oldRunCutOff, ...interrupted, ...newNote, say(5_000, 'All done.', 'unknown')],
      'cannot tell what this was about: "All done."'
    ],
    [
      'the superseded run was already over',
      STALE,
      [...asked, ...reply(1_000, 1, 'h1'), ...interrupted, ...newNote],
      'the superseded run had nothing left to deliver after the change of mind'
    ]
  ])('is invalid, never a pass, when %s', (_name, task, lines, reason, endAt) => {
    const result = run(task, lines, endAt);
    expect(result.outcome).toBe('invalid');
    expect(result.reasons).toContain(reason);
    expect(tally([result])).toEqual({ pass: 0, fail: 0, invalid: 1 });
  });

  it('blames the earliest broken segment: hearing, then the end of the turn, then the hand-off', () => {
    const task: TaskSpec = { ...HALF, mustHear: { q1: ['switch'], q2: ['stop'] }, mustHandOff: ['switch'] };
    const hear = (at: number, text: string): Line => [at, 'heard', { text, final: true }];
    const segment = (...lines: Line[]): Grade['segment'] => run(task, [...speak('q1', 0, 500), ...interrupted, ...lines]).segment;
    expect(segment(hear(600, 'turn on the kitchen'), handOff(700, 'h1'))).toBe('hear');
    expect(segment(hear(600, 'turn the switch on'), hear(2_200, 'stop'), handOff(700, 'h1'))).toBe('endpoint');
    expect(segment(hear(600, 'turn the switch on'), hear(2_600, 'please stop'))).toBe('handoff');
    expect(segment(hear(600, 'turn the switch on'), hear(2_600, 'please stop'), handOff(700, 'h1'))).toBe('do');
  });
});
