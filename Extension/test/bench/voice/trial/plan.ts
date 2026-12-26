// Voice bench: which runs the paid trial makes. The first variant of every task once, then every noisy variant with its
// quiet twin next to it, then others until every kind of interruption is covered and the number is reached. The same
// tasks always give the same plan.
import type { Task, Variant, VariantKind } from '../core/task';

export const TRIAL_RUNS = 24;

export interface PlannedRun {
  /** `milk-tea/stop` */
  readonly id: string;
  readonly task: Task;
  readonly variant: Variant;
}

const planned = (task: Task, variant: Variant): PlannedRun => ({ id: `${task.id}/${variant.id}`, task, variant });

/** The run to compare a noisy one with. Undefined for a quiet run. */
export const quietTwinOf = ({ task, variant }: Pick<PlannedRun, 'task' | 'variant'>): string | undefined =>
  variant.noise && `${task.id}/${variant.noise.quiet}`;

export function planTrial(tasks: readonly Task[], size = TRIAL_RUNS): PlannedRun[] {
  const all = tasks.flatMap(task => task.variants.map(variant => planned(task, variant)));
  const first = tasks.flatMap(task => (task.variants[0] ? [planned(task, task.variants[0])] : []));
  // A noisy result means nothing alone, so the two go together, early enough to be there when the money ends the trial.
  const pairs = all.flatMap(run => (run.variant.noise ? [...all.filter(each => each.id === quietTwinOf(run)), run] : []));
  const plan = [...new Map([...first, ...pairs].map(run => [run.id, run])).values()];
  const times = (test: (run: PlannedRun) => boolean): number => plan.filter(test).length;
  while (plan.length < size && plan.length < all.length) {
    // The kind that was tried least, and of those the task that was tried least. Ties go by the order of the tasks.
    const [next] = all
      .filter(run => !plan.some(each => each.id === run.id))
      .map(run => ({
        run,
        kind: times(each => each.variant.kind === run.variant.kind),
        task: times(each => each.task.id === run.task.id)
      }))
      .sort((a, b) => a.kind - b.kind || a.task - b.task);
    if (!next) {
      break;
    }
    plan.push(next.run);
  }
  return plan;
}

/**
 * `--only`: any variant of the bench, in the plan or not. Throws for a name that does not exist. Nothing is added to what
 * was asked for: a noisy run without its quiet twin is named by `withoutTwin`, and the reader decides whether to pay for both.
 */
export function pickRuns(tasks: readonly Task[], only: readonly string[]): PlannedRun[] {
  if (only.length === 0) {
    return planTrial(tasks);
  }
  const all = tasks.flatMap(task => task.variants.map(variant => planned(task, variant)));
  const fits = (run: PlannedRun, name: string): boolean => run.id === name || run.task.id === name;
  const unknown = only.filter(name => !all.some(run => fits(run, name)));
  if (unknown.length > 0) {
    throw new Error(`no such task or variant: ${unknown.join(', ')}. There are: ${all.map(run => run.id).join(', ')}`);
  }
  return all.filter(run => only.some(name => fits(run, name)));
}

/** Noisy runs that have nothing to be compared with, neither in the plan nor finished before. */
export const withoutTwin = (plan: readonly PlannedRun[], finished: readonly string[] = []): PlannedRun[] =>
  plan.filter(run => {
    const twin = quietTwinOf(run);
    return twin !== undefined && !finished.includes(twin) && !plan.some(each => each.id === twin);
  });

export function kindsMissing(tasks: readonly Task[], plan: readonly PlannedRun[]): VariantKind[] {
  const covered = new Set(plan.map(run => run.variant.kind));
  return [...new Set(tasks.flatMap(task => task.variants.map(variant => variant.kind)))].filter(kind => !covered.has(kind));
}
