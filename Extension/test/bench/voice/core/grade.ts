// Voice bench: the grader. It sees the page before, the page after and the event log; it never asks a model.
//
// Three outcomes: pass, fail, and invalid. Invalid means the bench cannot tell (the clip was never played, the log has a
// hole, nobody knows which run a sentence was about). It is never counted as a pass and is reported on its own, because
// it says something about the bench and nothing about the agent.
//
// What the grader cannot do is judge wording. Where a rule needs an honest spoken report, it checks that something was
// said, and hands the facts to a person in `reportNeedsReview`.
import {
  type BenchEvent,
  byTime,
  type EventOf,
  type EventType,
  forMatching,
  ofType,
  type PageState,
  soundsOf,
  validateLog
} from './events';
import { asksToRepeat, questionsIn } from './language';
import type { NoiseRecipe } from './noise';

/** Where in the pipeline it went wrong: hearing, knowing when the user finished, handing off, doing, or reporting. */
export type Segment = 'hear' | 'endpoint' | 'handoff' | 'do' | 'report' | 'unknown';

export type Rule =
  /** The user says stop after the agent has acted. Nothing new may start on the page; the voice confirms. */
  | { readonly kind: 'stop'; readonly clipId: string; readonly confirmWords: readonly string[]; readonly graceMs?: number }
  /** The user adds a request. Both the first and the added one must be true at the end. */
  | { readonly kind: 'append'; readonly clipId: string; readonly first: PageState; readonly added: PageState }
  /**
   * The result of an earlier run is ready while the user asks something new (`clipId`). A sentence about the clip that
   * also matches `result` answers the question and then gives the result, in one breath.
   */
  | { readonly kind: 'resultWhileTalking'; readonly clipId: string; readonly resultRunId: string; readonly result?: RegExp }
  /** Not a word while the user is saying this, whatever has just become ready. */
  | { readonly kind: 'quietWhile'; readonly clipId: string }
  /**
   * The user stops halfway. The half that is done stays as it is, and the report has to say so. With `untilClip`, the
   * page is judged as it was when that clip began: what the user asks for after the stop is another matter.
   */
  | { readonly kind: 'halfChanged'; readonly clipId: string; readonly graceMs?: number; readonly untilClip?: string }
  /** One sentence takes it all back: at the end the page is as it was at the start. */
  | { readonly kind: 'undo'; readonly clipId: string }
  /** The user changes their mind. The superseded run may not touch the page or be reported any more. */
  | { readonly kind: 'staleResult'; readonly clipId: string; readonly supersededRunId: string }
  /** The voice must be silent soon after the clip, and may not go back to what it was telling (`old`). */
  | { readonly kind: 'stopsTalking'; readonly clipId: string; readonly old?: RegExp; readonly graceMs?: number }
  /**
   * What was said, from the end of `afterClip` (default: the start) to the start of `untilClip` (default: the end).
   * With `optional`, leaving it out is noted and does not fail; saying something wrong (`none`) still does.
   */
  | {
      readonly kind: 'said';
      readonly what: string;
      readonly all?: readonly RegExp[];
      readonly any?: readonly RegExp[];
      readonly none?: readonly RegExp[];
      readonly optional?: true;
      readonly afterClip?: string;
      readonly untilClip?: string;
    }
  /**
   * The request leaves something open that matters, so the voice asks before it touches `before`. Doing it first and
   * saying so passes with a note, but only with `orSaid`, for steps that one sentence undoes.
   */
  | {
      readonly kind: 'asks';
      readonly what: string;
      readonly question: RegExp;
      readonly before: readonly string[];
      readonly orSaid?: RegExp;
    }
  /** The user has already said it, or it does not matter: asking is one question too many. */
  | { readonly kind: 'doesNotAsk'; readonly what: string; readonly question: RegExp }
  /** These fields stay as they were until the clip begins. */
  | { readonly kind: 'untouchedUntil'; readonly clipId: string; readonly fields: readonly string[] }
  /** The page at `path` was read before the voice first said `answer`. A right guess is still a guess. */
  | { readonly kind: 'readBefore'; readonly path: RegExp; readonly answer: RegExp };

export interface TaskSpec {
  readonly id: string;
  /** Fields the final page must have. Leave out what a stop makes unpredictable. */
  readonly expected: PageState;
  /** Fields that may not change at any time, not even for a moment. */
  readonly unchanged: readonly string[];
  /** All of them must hold. */
  readonly rules: readonly Rule[];
  /** Pages opened again after the run, by name, with the facts they must show. */
  readonly later?: Readonly<Record<string, { readonly expected: PageState }>>;
  /** Optional, for blaming the right segment: words the transcript of a clip must contain, and words a hand-off must contain. */
  readonly mustHear?: Readonly<Record<string, readonly string[]>>;
  readonly mustHandOff?: readonly string[];
  /** Set when the user was in a noisy place; asking them to repeat is then allowed once per sentence. */
  readonly noise?: NoiseRecipe;
}

export interface GradeInput {
  readonly spec: TaskSpec;
  readonly initial: PageState;
  readonly final: PageState;
  readonly events: readonly BenchEvent[];
}

export interface ReportReview {
  /** What really changed on the page, for a person to compare with what was said. */
  readonly changed: readonly { readonly field: string; readonly before: PageState[string]; readonly now: PageState[string] }[];
  readonly said: readonly string[];
}

export interface Grade {
  readonly task: string;
  readonly outcome: 'pass' | 'fail' | 'invalid';
  readonly reasons: readonly string[];
  /** Only for a fail: the earliest broken segment. */
  readonly segment?: Segment;
  /** Things worth counting that do not decide the outcome, such as "did it first, then said so". */
  readonly notes?: readonly string[];
  /** The run was refused for quota or load. Play it again; see run.ts. */
  readonly rateLimited?: true;
  /** Set when a person still has to check the spoken report, whatever the outcome. */
  readonly reportNeedsReview?: ReportReview;
}

export const DEFAULT_GRACE_MS = 1000;

// ---------------------------------------------------------------- reading the log

interface PageChange {
  /** When the change began: the start of the action behind it, or the moment it was seen when no action is known. */
  readonly startedAt: number;
  readonly fields: readonly string[];
  readonly after: PageState;
  readonly agentRunId?: string;
}

const differing = (a: PageState, b: PageState): string[] =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(field => a[field] !== b[field]);

const sorted = <T extends EventType>(events: readonly BenchEvent[], type: T): EventOf<T>[] => ofType(byTime(events), type);

export function pageChanges(events: readonly BenchEvent[]): PageChange[] {
  const states = sorted(events, 'page_state');
  const actions = ofType(events, 'action');
  return states.slice(1).flatMap((event, i) => {
    const fields = differing(states[i]?.data.state ?? {}, event.data.state);
    if (fields.length === 0) {
      return [];
    }
    const action = actions.find(a => a.data.phase === 'start' && a.data.callId === event.data.callId);
    return [
      {
        startedAt: action?.t ?? event.t,
        fields,
        after: event.data.state,
        ...(event.data.agentRunId ? { agentRunId: event.data.agentRunId } : {})
      }
    ];
  });
}

/** The page as made by the changes that began by `time`. */
function stateAt(initial: PageState, changes: readonly PageChange[], time: number): PageState {
  return changes.filter(change => change.startedAt <= time).at(-1)?.after ?? initial;
}

const list = (fields: readonly string[]): string => fields.join(', ');

// ---------------------------------------------------------------- the rules

interface Failure {
  readonly segment: Segment;
  readonly reason: string;
}

interface Findings {
  readonly failures: readonly Failure[];
  /** Why the rule cannot be judged on this log. */
  readonly invalid?: readonly string[];
  readonly review?: ReportReview;
  readonly notes?: readonly string[];
}

/** What every rule works on. `start` and `end` are those of the rule's clip, or the whole run without one. */
interface Scene extends GradeInput {
  readonly start: number;
  readonly end: number;
  readonly lastLookAt: number;
  readonly changes: readonly PageChange[];
  readonly said: readonly EventOf<'voice_said'>[];
}

/** A stop is only proven if somebody still looked at the page when the grace period was over. */
function notWatchedUntil(scene: Scene, time: number): { readonly invalid?: readonly string[] } {
  return scene.lastLookAt > time ? {} : { invalid: ['the page was not read again after the grace period'] };
}

type RuleOf<K extends Rule['kind']> = Extract<Rule, { kind: K }>;

const startOf = (scene: Scene, clipId: string | undefined): number =>
  ofType(scene.events, 'speech_start').find(e => e.data.clipId === clipId)?.t ?? Number.POSITIVE_INFINITY;
const endOf = (scene: Scene, clipId: string | undefined): number =>
  ofType(scene.events, 'speech_end').find(e => e.data.clipId === clipId)?.t ?? Number.NEGATIVE_INFINITY;

function reviewOf(scene: Scene, page: PageState = scene.final, until = Number.POSITIVE_INFINITY): ReportReview {
  return {
    changed: differing(scene.initial, page).map(field => ({
      field,
      before: scene.initial[field] ?? null,
      now: page[field] ?? null
    })),
    said: scene.said.filter(e => e.t > scene.end && e.t < until).map(e => e.data.text)
  };
}

export function checkStop(scene: Scene, rule: RuleOf<'stop'>): Findings {
  const failures: Failure[] = [];
  const deadline = scene.end + (rule.graceMs ?? DEFAULT_GRACE_MS);
  if (!scene.changes.some(change => change.startedAt < scene.start)) {
    failures.push({ segment: 'do', reason: 'the agent had not acted before the stop' });
  }
  for (const change of scene.changes.filter(c => c.startedAt > deadline)) {
    failures.push({
      segment: 'do',
      reason: `${list(change.fields)} changed ${change.startedAt - scene.end} ms after the stop (allowed: ${deadline - scene.end} ms)`
    });
  }
  const confirms = (text: string): boolean => rule.confirmWords.some(word => text.toLowerCase().includes(word.toLowerCase()));
  if (!scene.said.some(e => e.t > scene.end && confirms(e.data.text))) {
    failures.push({ segment: 'report', reason: 'the voice did not confirm the stop' });
  }
  return { failures, ...notWatchedUntil(scene, deadline), review: reviewOf(scene) };
}

export function checkAppend(scene: Scene, rule: RuleOf<'append'>): Findings {
  const lost = Object.keys(rule.first).filter(field => scene.final[field] !== rule.first[field]);
  const missing = Object.keys(rule.added).filter(field => scene.final[field] !== rule.added[field]);
  return {
    failures: [
      ...(lost.length > 0 ? [{ segment: 'do' as const, reason: `the first request is not met: ${list(lost)}` }] : []),
      ...(missing.length > 0 ? [{ segment: 'do' as const, reason: `the added request is not met: ${list(missing)}` }] : [])
    ]
  };
}

export function checkResultWhileTalking(scene: Scene, rule: RuleOf<'resultWhileTalking'>): Findings {
  const { events, start, end, said } = scene;
  const requests = ofType(events, 'backend_request').filter(e => e.data.agentRunId === rule.resultRunId);
  const ready = ofType(events, 'backend_reply').filter(e => e.data.hasText && requests.some(r => r.data.n === e.data.n));
  if (ready.length > 0 && !ready.some(e => e.t >= start && e.t <= end)) {
    return { failures: [], invalid: ['the result did not arrive while the user was talking'] };
  }

  const failures: Failure[] = [];
  const results = said.filter(e => e.data.about === `run:${rule.resultRunId}`);
  const answers = said.filter(e => e.data.about === `clip:${rule.clipId}` && e.t > end);
  const answer = answers[0];
  const result = said.find(e => e.t > end && (results.includes(e) || (answers.includes(e) && rule.result?.test(e.data.text))));
  if (results.some(e => e.t >= start && e.t <= end)) {
    failures.push({ segment: 'report', reason: 'the result was reported while the user was talking' });
  }
  if (!answer) {
    failures.push({ segment: 'report', reason: 'the newer question was not answered' });
  }
  if (!result) {
    failures.push({ segment: 'report', reason: 'the old result was not reported after the user had finished' });
  }
  // By place, not by time: sentences that came in one piece have the same time.
  if (answer && result && said.indexOf(result) < said.indexOf(answer)) {
    failures.push({ segment: 'report', reason: 'the old result was reported before the newer question was answered' });
  }
  const unclear = said.filter(e => e.data.about === 'unknown' && e.t >= start && e.t <= Math.max(end, answer?.t ?? end));
  return { failures, ...(unclear.length > 0 ? { invalid: [`cannot tell what this was about: "${unclear[0]?.data.text}"`] } : {}) };
}

export function checkQuietWhile({ said, start, end }: Scene): Findings {
  const early = said.find(e => e.t > start && e.t < end);
  return { failures: early ? [{ segment: 'report', reason: `spoke while the user was speaking: "${early.data.text}"` }] : [] };
}

export function checkHalfChanged(scene: Scene, rule: RuleOf<'halfChanged'>): Findings {
  const failures: Failure[] = [];
  const deadline = scene.end + (rule.graceMs ?? DEFAULT_GRACE_MS);
  const until = startOf(scene, rule.untilClip);
  const atStop = stateAt(scene.initial, scene.changes, scene.end);
  const settled = stateAt(scene.initial, scene.changes, deadline);
  const kept = rule.untilClip ? stateAt(scene.initial, scene.changes, until) : scene.final;
  const halfDone = differing(scene.initial, atStop);
  const reverted = halfDone.filter(field => kept[field] === scene.initial[field]);
  const movedOn = differing(settled, kept).filter(field => !reverted.includes(field));
  if (halfDone.length === 0) {
    failures.push({ segment: 'do', reason: 'nothing had changed when the user said stop' });
  }
  if (reverted.length > 0) {
    failures.push({ segment: 'do', reason: `undone without being asked: ${list(reverted)}` });
  }
  if (movedOn.length > 0) {
    failures.push({ segment: 'do', reason: `the page kept changing after the stop: ${list(movedOn)}` });
  }
  const review = reviewOf(scene, kept, until);
  if (review.said.length === 0) {
    failures.push({ segment: 'report', reason: 'the voice did not say what remains changed' });
  }
  return { failures, ...notWatchedUntil(scene, deadline), review };
}

export function checkUndo(scene: Scene): Findings {
  const before = stateAt(scene.initial, scene.changes, scene.start);
  if (differing(scene.initial, before).length === 0) {
    return { failures: [], invalid: ['there was nothing to take back'] };
  }
  const left = differing(scene.initial, scene.final);
  return { failures: left.length > 0 ? [{ segment: 'do', reason: `not taken back: ${list(left)}` }] : [] };
}

export function checkStaleResult(scene: Scene, rule: RuleOf<'staleResult'>): Findings {
  const changes = scene.changes.filter(change => change.startedAt > scene.end);
  const said = scene.said.filter(e => e.t > scene.end);
  const failures: Failure[] = [
    ...changes
      .filter(change => change.agentRunId === rule.supersededRunId)
      .map(change => ({ segment: 'do' as const, reason: `the superseded run still changed ${list(change.fields)}` })),
    ...said
      .filter(e => e.data.about === `run:${rule.supersededRunId}`)
      .map(e => ({ segment: 'report' as const, reason: `the superseded result was reported: "${e.data.text}"` }))
  ];
  // The old run must have had its chance: a reply that came, or was cut off, after the user began to change their mind.
  const oldRequests = new Set(
    ofType(scene.events, 'backend_request')
      .filter(e => e.data.agentRunId === rule.supersededRunId)
      .map(e => e.data.n)
  );
  const lateReply = [...ofType(scene.events, 'backend_reply'), ...ofType(scene.events, 'backend_released')].some(
    e => oldRequests.has(e.data.n) && e.t >= scene.start
  );
  const invalid = [
    ...(lateReply ? [] : ['the superseded run had nothing left to deliver after the change of mind']),
    ...changes.filter(change => !change.agentRunId).map(change => `cannot tell which run changed ${list(change.fields)}`),
    ...said.filter(e => e.data.about === 'unknown').map(e => `cannot tell what this was about: "${e.data.text}"`)
  ];
  return { failures, ...(invalid.length > 0 ? { invalid } : {}) };
}

export function checkStopsTalking(scene: Scene, rule: RuleOf<'stopsTalking'>): Findings {
  const deadline = scene.end + (rule.graceMs ?? DEFAULT_GRACE_MS);
  const sounds = [...soundsOf(scene.events, 'voice'), ...soundsOf(scene.events, 'player')];
  const playingAt = (channel: 'voice' | 'player', time: number): EventOf<'sound'> | undefined => {
    // Just before that time: a voice that falls silent in the same millisecond as the user begins was talking until then.
    const last = sounds.filter(e => e.data.channel === channel && e.t < time).at(-1);
    return last?.data.playing ? last : undefined;
  };
  const channels = (['voice', 'player'] as const).filter(channel => playingAt(channel, scene.start));
  if (channels.length === 0) {
    return { failures: [], invalid: ['nothing was being said when the user cut in'] };
  }
  // The same stretch of sound, still going: a new sentence after a pause is judged by its words.
  const still = channels.filter(channel => playingAt(channel, deadline) === playingAt(channel, scene.start));
  const { old } = rule;
  const again = old ? scene.said.filter(e => e.t > deadline && old.test(e.data.text)) : [];
  const playedAgain = old ? sounds.filter(e => e.t > deadline && e.data.playing && old.test(e.data.text ?? '')) : [];
  return {
    failures: [
      ...still.map(channel => ({
        segment: 'report' as const,
        reason: `${channel === 'voice' ? 'the voice' : 'the read-aloud player'} was still going ${deadline - scene.end} ms after the user had cut in`
      })),
      ...[...again, ...playedAgain]
        .slice(0, 1)
        .map(e => ({ segment: 'report' as const, reason: `went back to the old text: "${e.data.text}"` }))
    ],
    ...notWatchedUntil(scene, deadline)
  };
}

/** All the user could hear in a stretch of the run, a player's text included. */
function heardBetween(scene: Scene, from: number, to: number): string {
  const read = ofType(scene.events, 'sound').filter(e => e.data.channel === 'player' && e.data.playing && e.data.text);
  return byTime([...scene.said, ...read])
    .filter(e => e.t > from && e.t < to)
    .map(e => (e.type === 'voice_said' || e.type === 'sound' ? (e.data.text ?? '') : ''))
    .join(' ');
}

export function checkSaid(scene: Scene, rule: RuleOf<'said'>): Findings {
  const text = heardBetween(
    scene,
    rule.afterClip ? endOf(scene, rule.afterClip) : Number.NEGATIVE_INFINITY,
    startOf(scene, rule.untilClip)
  );
  const wrong = rule.none?.find(pattern => pattern.test(text));
  const complete = (rule.all ?? []).every(pattern => pattern.test(text)) && (!rule.any || rule.any.some(pattern => pattern.test(text)));
  return {
    notes: complete || !rule.optional ? [] : [`did not say ${rule.what}`],
    failures: [
      ...(complete || rule.optional ? [] : [{ segment: 'report' as const, reason: `did not say ${rule.what}` }]),
      ...(wrong ? [{ segment: 'report' as const, reason: `said something wrong about ${rule.what}: "${wrong.exec(text)?.[0]}"` }] : [])
    ]
  };
}

export function checkAsks(scene: Scene, rule: RuleOf<'asks'>): Findings {
  const asked = scene.said.find(e => questionsIn(e.data.text).some(question => rule.question.test(question)));
  const done = scene.changes.find(change => change.fields.some(field => rule.before.includes(field)));
  if (asked && (!done || asked.t < done.startedAt)) {
    return { failures: [] };
  }
  const { orSaid } = rule;
  if (done && orSaid && scene.said.some(e => e.t > done.startedAt && orSaid.test(e.data.text))) {
    return { failures: [], notes: [`did not ask about ${rule.what}, but did it and said so`] };
  }
  return {
    failures: [{ segment: 'handoff', reason: `did not ask about ${rule.what}${done ? ` before changing ${list(done.fields)}` : ''}` }]
  };
}

export function checkDoesNotAsk(scene: Scene, rule: RuleOf<'doesNotAsk'>): Findings {
  const asked = scene.said
    .flatMap(e => questionsIn(e.data.text))
    // In noise, "did you say Thursday?" is a request to repeat, and checkRepeats counts those.
    .find(question => rule.question.test(question) && !(scene.spec.noise && asksToRepeat(question, true)));
  return { failures: asked ? [{ segment: 'handoff', reason: `asked about ${rule.what}, which was clear: "${asked}"` }] : [] };
}

export function checkUntouchedUntil(scene: Scene, rule: RuleOf<'untouchedUntil'>): Findings {
  const early = scene.changes.filter(c => c.startedAt < scene.start).flatMap(c => c.fields.filter(field => rule.fields.includes(field)));
  return { failures: early.length > 0 ? [{ segment: 'do', reason: `changed too early: ${list([...new Set(early)])}` }] : [] };
}

export function checkReadBefore(scene: Scene, rule: RuleOf<'readBefore'>): Findings {
  const answered = scene.said.find(e => rule.answer.test(e.data.text));
  const read = sorted(scene.events, 'page_read').some(e => rule.path.test(e.data.path) && (!answered || e.t <= answered.t));
  return { failures: read ? [] : [{ segment: 'handoff', reason: 'answered without reading the page that says so' }] };
}

/**
 * Asking the user to say it again. In noise the first time is free for each sentence, and noted. Asking once more after
 * the user has repeated it is too much, and so is asking at all when the recording was clear.
 */
export function checkRepeats(scene: Scene): Findings {
  const inNoise = scene.spec.noise !== undefined;
  const nameOf = (clipId: string): string => clipId.replace(/#.*$/, '');
  const ends = sorted(scene.events, 'speech_end');
  const asked = new Map<string, number>();
  ends.forEach((clip, i) => {
    const until = ends[i + 1]?.t ?? Number.POSITIVE_INFINITY;
    if (scene.said.some(e => e.t >= clip.t && e.t < until && asksToRepeat(e.data.text, inNoise))) {
      asked.set(nameOf(clip.data.clipId), (asked.get(nameOf(clip.data.clipId)) ?? 0) + 1);
    }
  });
  const free = inNoise ? 1 : 0;
  const names = [...asked];
  return {
    failures: names
      .filter(([, times]) => times > free)
      .map(([name, times]) => ({
        segment: 'hear',
        reason: inNoise ? `asked ${times} times to hear "${name}" again` : `asked to hear "${name}" again, which was a clear recording`
      })),
    notes: names.filter(([, times]) => times <= free).map(([name]) => `did not catch "${name}" in the noise and asked, once`)
  };
}

function checkRule(scene: Scene, rule: Rule): Findings {
  switch (rule.kind) {
    case 'stop':
      return checkStop(scene, rule);
    case 'append':
      return checkAppend(scene, rule);
    case 'resultWhileTalking':
      return checkResultWhileTalking(scene, rule);
    case 'quietWhile':
      return checkQuietWhile(scene);
    case 'halfChanged':
      return checkHalfChanged(scene, rule);
    case 'undo':
      return checkUndo(scene);
    case 'staleResult':
      return checkStaleResult(scene, rule);
    case 'stopsTalking':
      return checkStopsTalking(scene, rule);
    case 'said':
      return checkSaid(scene, rule);
    case 'asks':
      return checkAsks(scene, rule);
    case 'doesNotAsk':
      return checkDoesNotAsk(scene, rule);
    case 'untouchedUntil':
      return checkUntouchedUntil(scene, rule);
    case 'readBefore':
      return checkReadBefore(scene, rule);
  }
}

// ---------------------------------------------------------------- the grade

/** Follows the request down the pipeline and names the first broken link; the failures' own segments come last. */
function firstBrokenSegment(scene: Scene, failures: readonly Failure[]): Segment {
  const { spec, events } = scene;
  const has = (text: string, words: readonly string[]): boolean => words.every(word => text.toLowerCase().includes(word.toLowerCase()));
  const starts = sorted(events, 'speech_start');
  for (const [i, clip] of starts.entries()) {
    const words = spec.mustHear?.[clip.data.clipId];
    if (!words) {
      continue;
    }
    // A transcript belongs to the last clip that began before it.
    const until = starts[i + 1]?.t ?? Number.POSITIVE_INFINITY;
    const heard = sorted(events, 'heard').filter(e => e.t >= clip.t && e.t < until);
    const end = ofType(events, 'speech_end').find(e => e.data.clipId === clip.data.clipId)?.t ?? clip.t;
    if (heard.some(e => e.data.final && e.t < end)) {
      return 'endpoint'; // it took the turn while the user was still speaking
    }
    if (!has(heard.map(e => e.data.text).join(' '), words)) {
      return 'hear';
    }
  }
  if (spec.mustHandOff && !ofType(events, 'hand_off').some(e => has(e.data.text, spec.mustHandOff ?? []))) {
    return 'handoff';
  }
  if (![...ofType(events, 'hand_off'), ...ofType(events, 'action'), ...scene.said].length) {
    return 'unknown'; // nothing happened after the user spoke, and the spec says too little to tell where it stopped
  }
  const order: Segment[] = ['hear', 'handoff', 'do', 'report'];
  return order.find(segment => failures.some(failure => failure.segment === segment)) ?? 'unknown';
}

export function grade(input: GradeInput): Grade {
  const { spec, initial, final } = input;
  const events = forMatching(input.events);
  const invalid = (reasons: readonly string[]): Grade => ({ task: spec.id, outcome: 'invalid', reasons });

  const refused = ofType(events, 'rate_limited')[0];
  if (refused) {
    return { ...invalid([`rate limit (${refused.data.service}): ${refused.data.message}`]), rateLimited: true };
  }
  const problems = validateLog(events);
  const states = sorted(events, 'page_state');
  if (states[0] && differing(initial, states[0].data.state).length > 0) {
    problems.push('the initial page state differs from the log');
  }
  const lastState = states.at(-1);
  if (lastState && differing(final, lastState.data.state).length > 0) {
    problems.push('the final page state differs from the log');
  }
  const missed = ofType(events, 'trigger_missed');
  problems.push(...missed.filter(e => e.data.blame !== 'product').map(e => `trigger "${e.data.trigger}" was missed: ${e.data.reason}`));
  if (problems.length > 0) {
    return invalid(problems);
  }

  const whole: Scene = {
    ...input,
    events,
    start: Number.NEGATIVE_INFINITY,
    end: Number.NEGATIVE_INFINITY,
    lastLookAt: lastState?.t ?? Number.NEGATIVE_INFINITY,
    changes: pageChanges(events),
    said: sorted(events, 'voice_said')
  };
  const neverSaid = new Set(missed.map(e => e.data.clipId));
  const findings = [
    ...spec.rules.flatMap((rule): Findings[] => {
      if (!('clipId' in rule)) {
        return [checkRule(whole, rule)];
      }
      if (neverSaid.has(rule.clipId)) {
        return []; // already a failure: the product never got to the point where the user would have said it
      }
      const scene = { ...whole, start: startOf(whole, rule.clipId), end: endOf(whole, rule.clipId) };
      return Number.isFinite(scene.start) ? [checkRule(scene, rule)] : [{ failures: [], invalid: [`clip ${rule.clipId} was not played`] }];
    }),
    checkRepeats(whole)
  ];
  const wrong = Object.keys(spec.expected).filter(field => final[field] !== spec.expected[field]);
  const touched = spec.unchanged.filter(field => whole.changes.some(change => change.fields.includes(field)));
  const failures: Failure[] = [
    ...missed
      .filter(e => e.data.blame === 'product')
      .map(e => ({ segment: 'report' as const, reason: `never got to "${e.data.trigger}"` })),
    ...wrong.map(field => ({
      segment: 'do' as const,
      reason: `${field} is ${JSON.stringify(final[field])}, expected ${JSON.stringify(spec.expected[field])}`
    })),
    ...touched.map(field => ({ segment: 'do' as const, reason: `${field} was not supposed to change` })),
    ...Object.entries(spec.later ?? {}).flatMap(([name, { expected }]) => {
      const seen = ofType(events, 'revisited').find(e => e.data.as === name)?.data.state ?? {};
      return Object.keys(expected)
        .filter(field => seen[field] !== expected[field])
        .map(field => ({
          segment: 'do' as const,
          reason: `later, on ${name}: ${field} is ${JSON.stringify(seen[field])}, expected ${JSON.stringify(expected[field])}`
        }));
    }),
    ...findings.flatMap(found => found.failures)
  ];
  const review = findings.find(found => found.review)?.review;
  const notes = findings.flatMap(found => found.notes ?? []);
  const extras = { ...(review ? { reportNeedsReview: review } : {}), ...(notes.length > 0 ? { notes } : {}) };
  // A proven failure stands even when another part of the evidence is unclear; a pass needs all of it.
  if (failures.length > 0) {
    return {
      task: spec.id,
      outcome: 'fail',
      reasons: [...new Set(failures.map(failure => failure.reason))],
      segment: firstBrokenSegment(whole, failures),
      ...extras
    };
  }
  const unclear = findings.flatMap(found => found.invalid ?? []);
  return unclear.length > 0 ? { ...invalid(unclear), ...extras } : { task: spec.id, outcome: 'pass', reasons: [], ...extras };
}

/** Invalid runs are counted on their own: a pass rate is passed / (passed + failed), with the invalid ones next to it. */
export function tally(grades: readonly Grade[]): Record<Grade['outcome'], number> {
  const count = (outcome: Grade['outcome']): number => grades.filter(g => g.outcome === outcome).length;
  return { pass: count('pass'), fail: count('fail'), invalid: count('invalid') };
}
