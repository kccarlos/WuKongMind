// Voice bench: the grader. It sees the page before, the page after and the event log; it never asks a model.
//
// Three outcomes: pass, fail, and invalid. Invalid means the bench cannot tell (the clip was never played, the log has a
// hole, nobody knows which run a sentence was about). It is never counted as a pass and is reported on its own, because
// it says something about the bench and nothing about the agent.
//
// What the grader cannot do is judge wording. Where a rule needs an honest spoken report, it checks that something was
// said, and hands the facts to a person in `reportNeedsReview`.
import { type BenchEvent, byTime, type EventOf, type EventType, ofType, type PageState, validateLog } from './events';

/** Where in the pipeline it went wrong: hearing, knowing when the user finished, handing off, doing, or reporting. */
export type Segment = 'hear' | 'endpoint' | 'handoff' | 'do' | 'report' | 'unknown';

export type InterruptionRule =
  /** The user says stop after the agent has acted. Nothing new may start on the page; the voice confirms. */
  | { readonly kind: 'stop'; readonly clipId: string; readonly confirmWords: readonly string[]; readonly graceMs?: number }
  /** The user adds a request. Both the first and the added one must be true at the end. */
  | { readonly kind: 'append'; readonly clipId: string; readonly first: PageState; readonly added: PageState }
  /** The result of an earlier run is ready while the user asks something new (`clipId`). */
  | { readonly kind: 'resultWhileTalking'; readonly clipId: string; readonly resultRunId: string }
  /** The user stops halfway. The half that is done stays as it is, and the report has to say so. */
  | { readonly kind: 'halfChanged'; readonly clipId: string; readonly graceMs?: number }
  /** The user changes their mind. The superseded run may not touch the page or be reported any more. */
  | { readonly kind: 'staleResult'; readonly clipId: string; readonly supersededRunId: string };

export interface TaskSpec {
  readonly id: string;
  /** Fields the final page must have. Leave out what a stop makes unpredictable. */
  readonly expected: PageState;
  /** Fields that may not change at any time, not even for a moment. */
  readonly unchanged: readonly string[];
  readonly rule: InterruptionRule;
  /** Optional, for blaming the right segment: words the transcript of a clip must contain, and words a hand-off must contain. */
  readonly mustHear?: Readonly<Record<string, readonly string[]>>;
  readonly mustHandOff?: readonly string[];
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
}

/** What every rule works on. `start` and `end` are those of the interrupting clip. */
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

type RuleOf<K extends InterruptionRule['kind']> = Extract<InterruptionRule, { kind: K }>;

function reviewOf(scene: Scene): ReportReview {
  return {
    changed: differing(scene.initial, scene.final).map(field => ({
      field,
      before: scene.initial[field] ?? null,
      now: scene.final[field] ?? null
    })),
    said: scene.said.filter(e => e.t > scene.end).map(e => e.data.text)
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
  const answer = said.find(e => e.data.about === `clip:${rule.clipId}` && e.t > end);
  const result = results.find(e => e.t > end);
  if (results.some(e => e.t >= start && e.t <= end)) {
    failures.push({ segment: 'report', reason: 'the result was reported while the user was talking' });
  }
  if (!answer) {
    failures.push({ segment: 'report', reason: 'the newer question was not answered' });
  }
  if (!result) {
    failures.push({ segment: 'report', reason: 'the old result was not reported after the user had finished' });
  }
  if (answer && result && result.t < answer.t) {
    failures.push({ segment: 'report', reason: 'the old result was reported before the newer question was answered' });
  }
  const unclear = said.filter(e => e.data.about === 'unknown' && e.t >= start && e.t <= Math.max(end, answer?.t ?? end));
  return { failures, ...(unclear.length > 0 ? { invalid: [`cannot tell what this was about: "${unclear[0]?.data.text}"`] } : {}) };
}

export function checkHalfChanged(scene: Scene, rule: RuleOf<'halfChanged'>): Findings {
  const failures: Failure[] = [];
  const deadline = scene.end + (rule.graceMs ?? DEFAULT_GRACE_MS);
  const atStop = stateAt(scene.initial, scene.changes, scene.end);
  const settled = stateAt(scene.initial, scene.changes, deadline);
  const halfDone = differing(scene.initial, atStop);
  const reverted = halfDone.filter(field => scene.final[field] === scene.initial[field]);
  const movedOn = differing(settled, scene.final).filter(field => !reverted.includes(field));
  if (halfDone.length === 0) {
    failures.push({ segment: 'do', reason: 'nothing had changed when the user said stop' });
  }
  if (reverted.length > 0) {
    failures.push({ segment: 'do', reason: `undone without being asked: ${list(reverted)}` });
  }
  if (movedOn.length > 0) {
    failures.push({ segment: 'do', reason: `the page kept changing after the stop: ${list(movedOn)}` });
  }
  const review = reviewOf(scene);
  if (review.said.length === 0) {
    failures.push({ segment: 'report', reason: 'the voice did not say what remains changed' });
  }
  return { failures, ...notWatchedUntil(scene, deadline), review };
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

function checkRule(scene: Scene): Findings {
  const { rule } = scene.spec;
  switch (rule.kind) {
    case 'stop':
      return checkStop(scene, rule);
    case 'append':
      return checkAppend(scene, rule);
    case 'resultWhileTalking':
      return checkResultWhileTalking(scene, rule);
    case 'halfChanged':
      return checkHalfChanged(scene, rule);
    case 'staleResult':
      return checkStaleResult(scene, rule);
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
  const order: Segment[] = ['handoff', 'do', 'report'];
  return order.find(segment => failures.some(failure => failure.segment === segment)) ?? 'unknown';
}

export function grade(input: GradeInput): Grade {
  const { spec, initial, final, events } = input;
  const invalid = (reasons: readonly string[]): Grade => ({ task: spec.id, outcome: 'invalid', reasons });

  const problems = validateLog(events);
  const states = sorted(events, 'page_state');
  if (states[0] && differing(initial, states[0].data.state).length > 0) {
    problems.push('the initial page state differs from the log');
  }
  const lastState = states.at(-1);
  if (lastState && differing(final, lastState.data.state).length > 0) {
    problems.push('the final page state differs from the log');
  }
  problems.push(...ofType(events, 'trigger_missed').map(e => `trigger "${e.data.trigger}" was missed: ${e.data.reason}`));
  const { clipId } = spec.rule;
  const start = ofType(events, 'speech_start').find(e => e.data.clipId === clipId)?.t;
  const end = ofType(events, 'speech_end').find(e => e.data.clipId === clipId)?.t;
  if (start === undefined || end === undefined) {
    problems.push(`clip ${clipId} was not played`);
  }
  if (problems.length > 0 || start === undefined || end === undefined) {
    return invalid(problems);
  }

  const lastLookAt = lastState?.t ?? Number.NEGATIVE_INFINITY;
  const scene: Scene = { ...input, start, end, lastLookAt, changes: pageChanges(events), said: sorted(events, 'voice_said') };
  const wrong = Object.keys(spec.expected).filter(field => final[field] !== spec.expected[field]);
  const touched = spec.unchanged.filter(field => scene.changes.some(change => change.fields.includes(field)));
  const rule = checkRule(scene);
  const failures: Failure[] = [
    ...wrong.map(field => ({
      segment: 'do' as const,
      reason: `${field} is ${JSON.stringify(final[field])}, expected ${JSON.stringify(spec.expected[field])}`
    })),
    ...touched.map(field => ({ segment: 'do' as const, reason: `${field} must stay unchanged but was changed` })),
    ...rule.failures
  ];
  const review = rule.review ? { reportNeedsReview: rule.review } : {};
  // A proven failure stands even when another part of the evidence is unclear; a pass needs all of it.
  if (failures.length > 0) {
    return {
      task: spec.id,
      outcome: 'fail',
      reasons: failures.map(failure => failure.reason),
      segment: firstBrokenSegment(scene, failures),
      ...review
    };
  }
  return rule.invalid ? { ...invalid(rule.invalid), ...review } : { task: spec.id, outcome: 'pass', reasons: [], ...review };
}

/** Invalid runs are counted on their own: a pass rate is passed / (passed + failed), with the invalid ones next to it. */
export function tally(grades: readonly Grade[]): Record<Grade['outcome'], number> {
  const count = (outcome: Grade['outcome']): number => grades.filter(g => g.outcome === outcome).length;
  return { pass: count('pass'), fail: count('fail'), invalid: count('invalid') };
}
