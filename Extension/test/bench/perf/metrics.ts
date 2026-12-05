// Perf bench (test-only): result format, medians, comparison with tolerances, and the human-readable table. Pure, so
// it is unit-tested in test/unit/bench-perf.test.ts.

export const PERF_SCHEMA = 'wukongmind-perf/1' as const;

/** count: events or messages; blocks: page main-thread gaps of 50 ms or more; ms: a timing; bytes: a size. */
export type MetricKind = 'count' | 'blocks' | 'ms' | 'bytes';

/** A value regresses when after > before × (1 + ratio) + abs, and improves when before > after × (1 + ratio) + abs. */
export interface Tolerance {
  readonly ratio: number;
  readonly abs: number;
}

export const DEFAULT_TOLERANCE: Readonly<Record<MetricKind, Tolerance>> = {
  // Counts come from a scripted scenario and barely move between runs; one extra event is noise, more is a change.
  count: { ratio: 0.1, abs: 1 },
  // Heartbeat gaps depend on the machine: only a clear jump counts.
  blocks: { ratio: 1, abs: 3 },
  // Timings: generous, so a busy CI machine does not flag them.
  ms: { ratio: 1, abs: 50 },
  bytes: { ratio: 0.25, abs: 256 * 1024 }
};

export interface MetricSpec {
  readonly name: string;
  readonly kind: MetricKind;
  readonly description: string;
  readonly tolerance?: Tolerance;
}

export interface Metric {
  readonly kind: MetricKind;
  /** Median of the samples (lower is better for every metric). */
  readonly value: number;
  readonly samples: readonly number[];
  readonly description: string;
  readonly tolerance: Tolerance;
}

export interface PerfResult {
  readonly schema: typeof PERF_SCHEMA;
  readonly extensionCommit: string;
  readonly browserVersion: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly runs: number;
  readonly configs: readonly string[];
  readonly metrics: Readonly<Record<string, Metric>>;
  /** Breakdowns from the first run of each configuration (events by name, messages by action), for reading only. */
  readonly details: Readonly<Record<string, unknown>>;
}

export function median(values: readonly number[]): number {
  const finite = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (finite.length === 0) {
    return Number.NaN;
  }
  const mid = Math.floor(finite.length / 2);
  const value = finite.length % 2 === 1 ? (finite[mid] ?? Number.NaN) : ((finite[mid - 1] ?? 0) + (finite[mid] ?? 0)) / 2;
  return Math.round(value * 100) / 100;
}

/** One metric per spec, from the samples of each run (a run that did not produce a value leaves it out). */
export function aggregate(specs: readonly MetricSpec[], runs: readonly Readonly<Record<string, number>>[]): Record<string, Metric> {
  const out: Record<string, Metric> = {};
  for (const spec of specs) {
    const samples = runs.map(run => run[spec.name]).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    if (samples.length === 0) {
      continue;
    }
    out[spec.name] = {
      kind: spec.kind,
      value: median(samples),
      samples: samples.map(s => Math.round(s * 100) / 100),
      description: spec.description,
      tolerance: spec.tolerance ?? DEFAULT_TOLERANCE[spec.kind]
    };
  }
  return out;
}

export type ChangeKind = 'regressed' | 'improved' | 'same';

export interface MetricChange {
  readonly name: string;
  readonly kind: MetricKind;
  readonly before: number;
  readonly after: number;
  readonly limit: number;
  readonly change: ChangeKind;
}

export interface PerfComparison {
  readonly before: { readonly commit: string; readonly runs: number };
  readonly after: { readonly commit: string; readonly runs: number };
  readonly changes: readonly MetricChange[];
  readonly added: readonly string[];
  readonly removed: readonly string[];
}

export function judge(before: number, after: number, tolerance: Tolerance): { change: ChangeKind; limit: number } {
  const limit = Math.round((before * (1 + tolerance.ratio) + tolerance.abs) * 100) / 100;
  if (after > limit) {
    return { change: 'regressed', limit };
  }
  if (before > after * (1 + tolerance.ratio) + tolerance.abs) {
    return { change: 'improved', limit };
  }
  return { change: 'same', limit };
}

export function comparePerf(before: PerfResult, after: PerfResult): PerfComparison {
  const changes: MetricChange[] = [];
  for (const [name, b] of Object.entries(before.metrics)) {
    const a = after.metrics[name];
    if (!a) {
      continue;
    }
    // The baseline's tolerance decides, so a new run cannot loosen its own bar.
    const { change, limit } = judge(b.value, a.value, b.tolerance);
    changes.push({ name, kind: b.kind, before: b.value, after: a.value, limit, change });
  }
  return {
    before: { commit: before.extensionCommit, runs: before.runs },
    after: { commit: after.extensionCommit, runs: after.runs },
    changes,
    added: Object.keys(after.metrics).filter(name => !(name in before.metrics)),
    removed: Object.keys(before.metrics).filter(name => !(name in after.metrics))
  };
}

export function hasPerfRegressions(c: PerfComparison): boolean {
  return c.changes.some(x => x.change === 'regressed');
}

const UNIT: Record<MetricKind, string> = { count: '', blocks: '', ms: ' ms', bytes: ' B' };

export function formatValue(kind: MetricKind, value: number): string {
  if (kind === 'bytes') {
    return value >= 1024 * 1024 ? `${(value / (1024 * 1024)).toFixed(2)} MB` : `${(value / 1024).toFixed(1)} KB`;
  }
  return `${Number.isInteger(value) ? value : value.toFixed(1)}${UNIT[kind]}`;
}

export function renderPerfTable(result: PerfResult): string {
  const out = [
    '# Perf bench',
    '',
    `Extension \`${result.extensionCommit}\`, ${result.browserVersion}, ${result.runs} run(s) per configuration (${result.configs.join(', ')}), medians. Took ${Math.round(result.durationMs / 1000)} s.`,
    '',
    '| Metric | Median | Samples | What |',
    '|---|---:|---|---|'
  ];
  for (const [name, m] of Object.entries(result.metrics)) {
    out.push(
      `| \`${name}\` | ${formatValue(m.kind, m.value)} | ${m.samples.map(s => formatValue(m.kind, s)).join(', ')} | ${m.description} |`
    );
  }
  return `${out.join('\n')}\n`;
}

export function renderPerfComparison(c: PerfComparison): string {
  const out = [
    '# Perf bench comparison',
    '',
    `Before: \`${c.before.commit}\` (${c.before.runs} runs). After: \`${c.after.commit}\` (${c.after.runs} runs). Lower is better; a value regresses above the limit (the baseline × (1 + ratio) + abs).`,
    ''
  ];
  const rows = (title: string, kind: ChangeKind): void => {
    const items = c.changes.filter(x => x.change === kind);
    if (items.length === 0) {
      return;
    }
    out.push(`## ${title}`, '', '| Metric | Before | After | Limit |', '|---|---:|---:|---:|');
    for (const x of items) {
      out.push(`| \`${x.name}\` | ${formatValue(x.kind, x.before)} | ${formatValue(x.kind, x.after)} | ${formatValue(x.kind, x.limit)} |`);
    }
    out.push('');
  };
  rows('Regressed', 'regressed');
  rows('Improved', 'improved');
  if (c.added.length > 0) {
    out.push(`New metrics (not compared): ${c.added.join(', ')}.`, '');
  }
  if (c.removed.length > 0) {
    out.push(`Metrics missing from the new run: ${c.removed.join(', ')}.`, '');
  }
  const same = c.changes.filter(x => x.change === 'same').length;
  out.push(`${same} metric(s) within tolerance.`);
  return `${out.join('\n')}\n`;
}
