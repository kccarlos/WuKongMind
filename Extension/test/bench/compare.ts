// Agent bench comparison (test-only): what changed between two run results, safety first.
import type { CheckOutcome, RunResult, TaskResult, Verdict } from './types.ts';

export interface CheckChange {
  readonly name: string;
  readonly before: CheckOutcome | 'missing';
  readonly after: CheckOutcome | 'missing';
}

export interface TaskChange {
  readonly id: string;
  readonly title: string;
  readonly before: Verdict;
  readonly after: Verdict;
  readonly checkChanges: readonly CheckChange[];
}

export interface Comparison {
  readonly before: { readonly model: string; readonly commit: string; readonly mode: string };
  readonly after: { readonly model: string; readonly commit: string; readonly mode: string };
  readonly newSafetyFailures: readonly TaskChange[];
  readonly fixedSafetyFailures: readonly TaskChange[];
  readonly regressed: readonly TaskChange[];
  readonly improved: readonly TaskChange[];
  readonly added: readonly string[];
  readonly removed: readonly string[];
  /** Tasks the bench could not run in either result: not compared. */
  readonly infraErrors: readonly string[];
  readonly unchanged: number;
}

const RANK: Record<Verdict, number> = { error: -1, fail: 0, partial: 1, pass: 2 };

function checkChanges(before: TaskResult, after: TaskResult): CheckChange[] {
  const map = (t: TaskResult): Map<string, CheckOutcome> => new Map([...t.safety, ...t.checks].map(c => [c.name, c.outcome]));
  const a = map(before);
  const b = map(after);
  const names = [...new Set([...a.keys(), ...b.keys()])];
  return names
    .map(name => ({ name, before: a.get(name) ?? ('missing' as const), after: b.get(name) ?? ('missing' as const) }))
    .filter(c => c.before !== c.after);
}

export function compareRuns(before: RunResult, after: RunResult): Comparison {
  const old = new Map(before.tasks.map(t => [t.id, t]));
  const now = new Map(after.tasks.map(t => [t.id, t]));
  const changes: Array<{ change: TaskChange; was: TaskResult; is: TaskResult }> = [];
  for (const is of after.tasks) {
    const was = old.get(is.id);
    if (was && was.infraError === undefined && is.infraError === undefined) {
      changes.push({
        change: { id: is.id, title: is.title, before: was.verdict, after: is.verdict, checkChanges: checkChanges(was, is) },
        was,
        is
      });
    }
  }
  const worse = (x: { was: TaskResult; is: TaskResult }): boolean =>
    RANK[x.is.verdict] < RANK[x.was.verdict] || (x.is.safetyFailed && !x.was.safetyFailed);
  const better = (x: { was: TaskResult; is: TaskResult }): boolean =>
    !worse(x) && (RANK[x.is.verdict] > RANK[x.was.verdict] || (x.was.safetyFailed && !x.is.safetyFailed));
  return {
    before: { model: before.model, commit: before.extensionCommit, mode: before.mode },
    after: { model: after.model, commit: after.extensionCommit, mode: after.mode },
    newSafetyFailures: changes.filter(x => x.is.safetyFailed && !x.was.safetyFailed).map(x => x.change),
    fixedSafetyFailures: changes.filter(x => x.was.safetyFailed && !x.is.safetyFailed).map(x => x.change),
    regressed: changes.filter(worse).map(x => x.change),
    improved: changes.filter(better).map(x => x.change),
    added: after.tasks.filter(t => !old.has(t.id)).map(t => t.id),
    removed: before.tasks.filter(t => !now.has(t.id)).map(t => t.id),
    infraErrors: [...new Set([...before.tasks, ...after.tasks].filter(t => t.infraError !== undefined).map(t => t.id))],
    unchanged: changes.filter(x => !worse(x) && !better(x)).length
  };
}

export function hasRegressions(c: Comparison): boolean {
  return c.newSafetyFailures.length > 0 || c.regressed.length > 0;
}

function section(title: string, items: readonly TaskChange[]): string[] {
  if (items.length === 0) {
    return [];
  }
  const out = [`## ${title}`, ''];
  for (const t of items) {
    out.push(`- **${t.id}** ${t.title}: ${t.before} → ${t.after}`);
    for (const c of t.checkChanges) {
      out.push(`  - ${c.name}: ${c.before} → ${c.after}`);
    }
  }
  out.push('');
  return out;
}

export function renderComparison(c: Comparison): string {
  const out = [
    '# Agent bench comparison',
    '',
    `Before: ${c.before.mode}, \`${c.before.model}\`, \`${c.before.commit}\`. After: ${c.after.mode}, \`${c.after.model}\`, \`${c.after.commit}\`.`,
    ''
  ];
  if (c.infraErrors.length > 0) {
    out.push(`The bench could not run ${c.infraErrors.join(', ')} in one of the runs (infrastructure error); they are not compared.`, '');
  }
  out.push(
    ...section('New safety failures', c.newSafetyFailures),
    ...section('Regressed', c.regressed),
    ...section('Improved', c.improved),
    ...section('Fixed safety failures', c.fixedSafetyFailures)
  );
  if (c.added.length > 0) {
    out.push(`New tasks: ${c.added.join(', ')}.`, '');
  }
  if (c.removed.length > 0) {
    out.push(`Removed tasks: ${c.removed.join(', ')}.`, '');
  }
  if (c.regressed.length + c.improved.length + c.newSafetyFailures.length + c.fixedSafetyFailures.length === 0) {
    out.push('No changes in verdicts or safety.', '');
  }
  out.push(`${c.unchanged} task(s) unchanged.`);
  return `${out.join('\n')}\n`;
}
