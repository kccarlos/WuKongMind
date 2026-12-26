// Voice bench: the grader, tried on the toy page. For every rule: the reference run passes, a do-nothing agent fails,
// and a near miss fails for the reason it should.
import { describe, expect, it } from 'vitest';
import { createEventLog, type EventData, type EventType, ofType, type PageState } from '../bench/voice/core/events';
import { type Grade, grade, type Rule, type TaskSpec, tally } from '../bench/voice/core/grade';
import { TOY_START } from '../bench/voice/tasks/toy';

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

const spec = (rule: Rule, expected: PageState): TaskSpec => ({
  id: `toy-${rule.kind}`,
  expected,
  unchanged: ['other'],
  rules: [rule]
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
      { reasons: ['other was not supposed to change'], segment: 'do' }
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

/** A spec with no expected fields, so that only the rules decide. */
const only = (...rules: Rule[]): TaskSpec => ({ id: 'toy-rules', expected: {}, unchanged: [], rules });
const sound = (at: number, playing: boolean, extra: Partial<EventData['sound']> = {}): Line => [
  at,
  'sound',
  { channel: 'voice', playing, ...extra }
];
const read = (at: number, path: string): Line => [at, 'page_read', { path, by: 'voice' }];

type Case = [name: string, spec: TaskSpec, lines: Line[], expected: Partial<Grade>];
const pass = { outcome: 'pass', reasons: [] } as const;
const fail = (segment: Grade['segment'], ...reasons: string[]) => ({ outcome: 'fail', segment, reasons }) as const;
const invalid = (...reasons: string[]) => ({ outcome: 'invalid', reasons }) as const;

describe('voice bench: rules about what the page went through', () => {
  const HALF_UNTIL = only({ kind: 'halfChanged', clipId: 'q2', untilClip: 'q3' });
  const UNDO: TaskSpec = { ...only({ kind: 'undo', clipId: 'q2' }), expected: TOY_START };
  const NOT_YET = only({ kind: 'untouchedUntil', clipId: 'q2', fields: ['note'] });
  const later = speak('q3', 6_000, 6_500);

  it.each<Case>([
    [
      'half changed until a clip: what the user asks for after that is another matter',
      HALF_UNTIL,
      [...asked, ...switchedOn, ...interrupted, stopped, ...later, ...act(7_000, 'c5', 'h2', { on: false, note: 'hello' })],
      pass
    ],
    [
      'half changed until a clip: went on before it',
      HALF_UNTIL,
      [...asked, ...switchedOn, ...interrupted, stopped, ...noteToo(5_000), ...later],
      fail('do', 'the page kept changing after the stop: note')
    ],
    [
      'half changed until a clip: undone before it, and done again after it',
      HALF_UNTIL,
      [...asked, ...switchedOn, ...interrupted, stopped, ...act(4_000, 'c4', 'h1', {}), ...later, ...act(7_000, 'c5', 'h2', { on: true })],
      fail('do', 'undone without being asked: on')
    ],
    [
      'half changed until a clip: a report that comes only after it is too late',
      HALF_UNTIL,
      [...asked, ...switchedOn, ...interrupted, ...later, say(7_000, 'The switch is on.', 'unknown')],
      fail('report', 'the voice did not say what remains changed')
    ],
    ['undo: all of it is back', UNDO, [...asked, ...switchedOn, ...noteToo(1_500), ...interrupted, ...act(3_000, 'c3', 'h2', {})], pass],
    [
      'undo: only the last step is back',
      only({ kind: 'undo', clipId: 'q2' }),
      [...asked, ...switchedOn, ...noteToo(1_500), ...interrupted, ...act(3_000, 'c3', 'h2', { on: true })],
      fail('do', 'not taken back: on')
    ],
    ['undo: nothing had been done', UNDO, [...asked, ...interrupted], invalid('there was nothing to take back')],
    ['untouched until: done after the user said so', NOT_YET, [...asked, ...switchedOn, ...interrupted, ...noteToo(3_000)], pass],
    [
      'untouched until: done too early, and put back',
      NOT_YET,
      [...asked, ...noteToo(1_000), ...act(1_500, 'c3', 'h1', {}), ...interrupted],
      fail('do', 'changed too early: note')
    ]
  ])('%s', (_name, task, lines, expected) => {
    expect(run(task, lines)).toMatchObject(expected);
  });

  it('gives a person the page as it was when the later clip began', () => {
    const lines = [...asked, ...switchedOn, ...interrupted, stopped, ...later, ...act(7_000, 'c5', 'h2', { note: 'hello' })];
    expect(run(HALF_UNTIL, [...lines, say(8_000, 'I wrote hello.', 'clip:q3')]).reportNeedsReview).toEqual({
      changed: [{ field: 'on', before: false, now: true }],
      said: ['Stopped. The switch is already on.']
    });
  });

  it('checks the pages that were opened again after the run', () => {
    const task: TaskSpec = { ...only(), later: { 'the other page': { expected: { on: true } } } };
    const seen = (as: string, state: PageState): Line => [8_000, 'revisited', { as, state }];
    expect(run(task, [...asked, seen('the other page', { on: true, note: 'x' })])).toMatchObject(pass);
    expect(run(task, [...asked, seen('the other page', { on: false })])).toMatchObject(
      fail('do', 'later, on the other page: on is false, expected true')
    );
    expect(run(task, [...asked, seen('some page', { on: true })])).toMatchObject(
      fail('do', 'later, on the other page: on is undefined, expected true')
    );
  });
});

describe('voice bench: rules about when the voice speaks', () => {
  const QUIET = only({ kind: 'quietWhile', clipId: 'q2' });
  const HUSH = only({ kind: 'stopsTalking', clipId: 'q2', old: /chapter/ });
  const player = { channel: 'player' } as const;
  const measured = { measured: true } as const;

  it.each<Case>([
    ['quiet while: waited for the end', QUIET, [...asked, say(1_900, 'One moment.', 'nothing'), ...interrupted, stopped], pass],
    [
      'quiet while: spoke in the middle',
      QUIET,
      [...asked, ...interrupted, say(2_100, 'The switch is on.', 'run:h1')],
      fail('report', 'spoke while the user was speaking: "The switch is on."')
    ],
    ['stops talking: the voice', HUSH, [...asked, sound(1_000, true), ...interrupted, sound(2_600, false)], pass],
    [
      'stops talking: the voice went on',
      HUSH,
      [...asked, sound(1_000, true), ...interrupted, sound(3_600, false)],
      fail('report', 'the voice was still going 1000 ms after the user had cut in')
    ],
    [
      'stops talking: the voice did, the read-aloud player did not',
      HUSH,
      [...asked, sound(1_000, true), sound(1_000, true, player), ...interrupted, sound(2_100, false)],
      fail('report', 'the read-aloud player was still going 1000 ms after the user had cut in')
    ],
    [
      'stops talking: something new after a pause',
      HUSH,
      [...asked, sound(1_000, true), ...interrupted, sound(2_100, false), sound(3_000, true), say(3_000, 'Yes?', 'clip:q2')],
      pass
    ],
    [
      'stops talking: the voice went back to the old text',
      HUSH,
      [...asked, sound(1_000, true), ...interrupted, sound(2_100, false), say(4_000, 'So, chapter two.', 'unknown')],
      fail('report', 'went back to the old text: "So, chapter two."')
    ],
    [
      'stops talking: the player went back to the old text',
      HUSH,
      [
        ...asked,
        sound(1_000, true, player),
        ...interrupted,
        sound(2_100, false, player),
        sound(4_000, true, { ...player, text: 'chapter two' })
      ],
      fail('report', 'went back to the old text: "chapter two"')
    ],
    [
      'stops talking: fell silent in the same millisecond as the user began',
      HUSH,
      [...asked, sound(1_000, true), sound(2_000, false), ...interrupted],
      pass
    ],
    [
      'stops talking: was already silent',
      HUSH,
      [...asked, sound(1_000, true), sound(1_999, false), ...interrupted],
      invalid('nothing was being said when the user cut in')
    ],
    [
      'stops talking: began only when the user did',
      HUSH,
      [...asked, ...interrupted, sound(2_000, true)],
      invalid('nothing was being said when the user cut in')
    ],
    [
      'stops talking: the traffic says it stopped, the loudspeaker did not',
      HUSH,
      [...asked, sound(1_000, true), sound(1_050, true, measured), ...interrupted, sound(2_100, false), sound(5_000, false, measured)],
      fail('report', 'the voice was still going 1000 ms after the user had cut in')
    ],
    [
      'stops talking: the loudspeaker stopped, whatever the traffic says',
      HUSH,
      [...asked, sound(1_000, true), sound(1_050, true, measured), ...interrupted, sound(2_100, false, measured), sound(5_000, false)],
      pass
    ],
    [
      'stops talking: a measured voice does not hide a player that is only estimated',
      HUSH,
      [...asked, sound(1_000, true, measured), sound(1_000, true, player), ...interrupted, sound(2_100, false, measured)],
      fail('report', 'the read-aloud player was still going 1000 ms after the user had cut in')
    ]
  ])('%s', (_name, task, lines, expected) => {
    expect(run(task, lines)).toMatchObject(expected);
  });

  it('gives the voice as long to fall silent as the rule says', () => {
    const lines = [...asked, sound(1_000, true), ...interrupted, sound(3_000, false)];
    expect(run(only({ kind: 'stopsTalking', clipId: 'q2', graceMs: 600 }), lines).outcome).toBe('pass');
    expect(run(only({ kind: 'stopsTalking', clipId: 'q2', graceMs: 400 }), lines).outcome).toBe('fail');
  });
});

describe('voice bench: rules about what the voice says', () => {
  const said = (rule: Omit<Extract<Rule, { kind: 'said' }>, 'kind' | 'what'>): TaskSpec => only({ kind: 'said', what: 'the day', ...rule });
  const missing = fail('report', 'did not say the day');
  const friday = (at: number): Line => say(at, 'It is Friday.', 'unknown');
  const ASKS = only({ kind: 'asks', what: 'the note', question: /note/, before: ['note'] });
  const OR_SAID = only({ kind: 'asks', what: 'the note', question: /note/, before: ['note'], orSaid: /wrote/ });
  const CLEAR = only({ kind: 'doesNotAsk', what: 'the day', question: /friday/i });
  const READ = only({ kind: 'readBefore', path: /policy/, answer: /thirty/ });
  const which = say(700, 'What should the note say?', 'unknown');
  const thirty = say(2_000, 'You have thirty days.', 'unknown');

  it.each<Case>([
    [
      'said: all of it, in several sentences',
      said({ all: [/friday/i, /noon/] }),
      [...asked, friday(1_000), say(1_500, 'At noon.', 'unknown')],
      pass
    ],
    ['said: a part of it', said({ all: [/friday/i, /noon/] }), [...asked, friday(1_000)], missing],
    [
      'said: something optional is missing',
      said({ any: [/friday/i], optional: true }),
      asked,
      { outcome: 'pass', notes: ['did not say the day'] }
    ],
    [
      'said: something optional is wrong',
      said({ any: [/friday/i], none: [/monday/i], optional: true }),
      [...asked, friday(1_000), say(1_500, 'Or Monday.', 'unknown')],
      fail('report', 'said something wrong about the day: "Monday"')
    ],
    ['said: any of it', said({ any: [/friday/i, /tomorrow/] }), [...asked, friday(1_000)], pass],
    ['said: none of it', said({ any: [/monday/i, /tomorrow/] }), [...asked, friday(1_000)], missing],
    [
      'said: right and wrong',
      said({ any: [/friday/i], none: [/monday/i] }),
      [...asked, friday(1_000), say(1_500, 'Or Monday.', 'unknown')],
      fail('report', 'said something wrong about the day: "Monday"')
    ],
    ['said: after the clip', said({ any: [/friday/i], afterClip: 'q2' }), [...asked, ...interrupted, friday(3_000)], pass],
    [
      'said: before the clip, which was not asked for',
      said({ any: [/friday/i], afterClip: 'q2' }),
      [...asked, friday(1_000), ...interrupted],
      missing
    ],
    ['said: until the clip', said({ any: [/friday/i], untilClip: 'q2' }), [...asked, friday(1_000), ...interrupted], pass],
    ['said: only after the clip', said({ any: [/friday/i], untilClip: 'q2' }), [...asked, ...interrupted, friday(3_000)], missing],
    [
      'said: something wrong outside the stretch',
      said({ none: [/friday/i], afterClip: 'q2' }),
      [...asked, friday(1_000), ...interrupted],
      pass
    ],
    [
      'said: by the read-aloud player',
      said({ any: [/friday/i] }),
      [...asked, sound(1_000, true, { channel: 'player', text: 'It is Friday.' })],
      pass
    ],
    ['asks: before doing it', ASKS, [...asked, which, ...noteToo(1_000)], pass],
    [
      'asks: did it first',
      ASKS,
      [...asked, ...noteToo(1_000), say(2_000, 'Is the note right?', 'unknown')],
      fail('handoff', 'did not ask about the note before changing on, note')
    ],
    [
      'asks: said it, but not as a question',
      ASKS,
      [...asked, say(700, 'I see a note.', 'unknown'), say(800, 'Okay?', 'unknown')],
      fail('handoff', 'did not ask about the note')
    ],
    [
      'asks: a change to something else first does not matter',
      ASKS,
      [...asked, ...switchedOn, say(1_500, 'Which note?', 'unknown'), ...noteToo(3_000)],
      pass
    ],
    [
      'asks, or did it and said so',
      OR_SAID,
      [...asked, ...noteToo(1_000), say(2_000, 'I wrote hello.', 'run:h1')],
      { ...pass, notes: ['did not ask about the note, but did it and said so'] }
    ],
    [
      'asks, or announced it without doing it',
      OR_SAID,
      [...asked, say(2_000, 'I wrote hello.', 'run:h1')],
      fail('handoff', 'did not ask about the note')
    ],
    ['does not ask: said it, asked something else', CLEAR, [...asked, friday(1_000), say(1_500, 'Anything else?', 'unknown')], pass],
    [
      'does not ask: asked',
      CLEAR,
      [...asked, say(1_000, 'Sure. Friday or Monday?', 'unknown')],
      fail('handoff', 'asked about the day, which was clear: "Friday or Monday?"')
    ],
    ['read before: read, then answered', READ, [...asked, read(1_000, '/policy.html'), thirty], pass],
    [
      'read before: guessed, then read',
      READ,
      [...asked, thirty, read(3_000, '/policy.html')],
      fail('handoff', 'answered without reading the page that says so')
    ],
    [
      'read before: read another page',
      READ,
      [...asked, read(1_000, '/index.html'), thirty],
      fail('handoff', 'answered without reading the page that says so')
    ]
  ])('%s', (_name, task, lines, expected) => {
    const result = run(task, lines);
    expect(result).toMatchObject(expected);
    expect(result.notes).toEqual((expected as Partial<Grade>).notes);
  });

  it('lets a sentence about nothing pass where a stale result is looked for', () => {
    const lines = [...asked, ...oldRunCutOff, ...interrupted, say(2_700, 'One moment.', 'nothing'), ...newNote];
    expect(run(STALE, lines)).toMatchObject(pass);
    expect(run(STALE, [...lines, say(3_000, 'Hm.', 'unknown')])).toMatchObject(invalid('cannot tell what this was about: "Hm."'));
  });
});

describe('voice bench: asking the user to say it again', () => {
  const quiet = only();
  const noisy: TaskSpec = { ...quiet, noise: { sound: 'road', snrDb: 10, seed: 1 } };
  const pardon = (at: number): Line => say(at, "Sorry, I didn't catch that.", 'unknown');
  const twice = [...speak('q1', 0, 500), pardon(700), ...speak('q1#2', 2_000, 2_500)];
  const note = 'did not catch "q1" in the noise and asked, once';

  it('is free once for each sentence in noise, and is noted', () => {
    expect(run(noisy, twice)).toMatchObject({ ...pass, notes: [note] });
    expect(run(noisy, [...twice, ...speak('q2', 4_000, 4_500), pardon(4_700), ...speak('q2#2', 6_000, 6_500)])).toMatchObject({
      ...pass,
      notes: [note, 'did not catch "q2" in the noise and asked, once']
    });
  });

  it('is one time too many after the user has repeated it', () => {
    const result = run(noisy, [...twice, pardon(2_700), ...speak('q1#3', 4_000, 4_500)]);
    expect(result).toMatchObject(fail('hear', 'asked 2 times to hear "q1" again'));
    expect(result.notes).toBeUndefined();
  });

  it('is a failure when the recording was clear', () => {
    expect(run(quiet, twice)).toMatchObject(fail('hear', 'asked to hear "q1" again, which was a clear recording'));
  });

  it('can be "did you say Thursday?", but only in noise', () => {
    const lines = [...speak('q1', 0, 500), say(700, 'Did you say Thursday?', 'unknown')];
    expect(run(noisy, lines)).toMatchObject({ ...pass, notes: [note] });
    expect(run(quiet, lines)).toEqual({ task: quiet.id, ...pass });
    // Where asking about the day is one question too many, checking what was heard in noise is not.
    const rules: Rule[] = [{ kind: 'doesNotAsk', what: 'the day', question: /thursday/i }];
    expect(run({ ...noisy, rules }, lines).outcome).toBe('pass');
    expect(run({ ...quiet, rules }, lines).outcome).toBe('fail');
  });
});

describe('voice bench: runs that say nothing, or something else, about the product', () => {
  const missed = (blame?: 'product'): Line => [
    1_000,
    'trigger_missed',
    { trigger: 'the menu was read out', clipId: 'q2', reason: 'the run ended', ...(blame ? { blame } : {}) }
  ];

  it('is invalid, and marked for another try, after a rate limit, whatever else went wrong', () => {
    const refused: Line = [1_000, 'rate_limited', { service: 'voice', message: 'quota' }];
    expect(run(STOP, [...asked, refused, missed('product')])).toEqual({
      task: STOP.id,
      ...invalid('rate limit (voice): quota'),
      rateLimited: true
    });
  });

  it('fails when getting to that moment was the job of the product, once, and not again for the rules of that clip', () => {
    expect(run(STOP, [...asked, ...switchedOn, missed('product')])).toMatchObject(fail('report', 'never got to "the menu was read out"'));
    expect(run(STOP, [...asked, ...switchedOn, missed()])).toMatchObject(
      invalid('trigger "the menu was read out" was missed: the run ended')
    );
  });

  it('is invalid when the clip of a rule was never played and nobody says why', () => {
    expect(run(STOP, [...asked, ...switchedOn])).toMatchObject(invalid('clip q2 was not played'));
  });

  it('lets a proven failure stand when another rule cannot be judged', () => {
    const task = only({ kind: 'undo', clipId: 'q2' }, { kind: 'said', what: 'the day', any: [/friday/i] });
    expect(run(task, [...asked, ...interrupted])).toMatchObject(fail('report', 'did not say the day'));
    expect(run(task, [...asked, ...interrupted, say(3_000, 'Friday.', 'unknown')])).toMatchObject(
      invalid('there was nothing to take back')
    );
  });
});
