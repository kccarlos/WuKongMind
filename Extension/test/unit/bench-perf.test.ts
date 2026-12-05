import { describe, expect, it } from 'vitest';
import { instrumentDist, workerScriptPath } from '../bench/perf/instrument.ts';
import {
  DEFAULT_TOLERANCE,
  PERF_SCHEMA,
  type PerfResult,
  aggregate,
  comparePerf,
  hasPerfRegressions,
  judge,
  median,
  renderPerfComparison,
  renderPerfTable
} from '../bench/perf/metrics.ts';
import { HEARTBEAT_INIT_SCRIPT, benchDataJson, heavyPageHtml } from '../bench/perf/pages.ts';
import { ALL_CONFIGS, metricSpecs } from '../bench/perf/specs.ts';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function result(metrics: Record<string, { value: number; kind?: 'count' | 'ms' | 'bytes' | 'blocks' }>, commit = 'abc1234'): PerfResult {
  return {
    schema: PERF_SCHEMA,
    extensionCommit: commit,
    browserVersion: 'Chrome/1',
    startedAt: '2026-12-05T00:00:00.000Z',
    finishedAt: '2026-12-05T00:01:00.000Z',
    durationMs: 60_000,
    runs: 3,
    configs: ['default'],
    metrics: Object.fromEntries(
      Object.entries(metrics).map(([name, m]) => {
        const kind = m.kind ?? 'count';
        return [name, { kind, value: m.value, samples: [m.value], description: name, tolerance: DEFAULT_TOLERANCE[kind] }];
      })
    ),
    details: {}
  };
}

describe('perf bench metrics', () => {
  it('takes the median of odd and even sample counts and skips non-finite values', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([5, Number.NaN, 1, 3])).toBe(3);
    expect(Number.isNaN(median([]))).toBe(true);
  });

  it('aggregates runs per spec, leaving out metrics no run produced', () => {
    const specs = [
      { name: 'a', kind: 'count' as const, description: 'A' },
      { name: 'b', kind: 'ms' as const, description: 'B', tolerance: { ratio: 2, abs: 5 } },
      { name: 'c', kind: 'bytes' as const, description: 'C' }
    ];
    const out = aggregate(specs, [{ a: 3, b: 10 }, { a: 5, b: 30 }, { a: 4 }]);
    expect(out.a?.value).toBe(4);
    expect(out.a?.samples).toEqual([3, 5, 4]);
    expect(out.a?.tolerance).toEqual(DEFAULT_TOLERANCE.count);
    expect(out.b?.value).toBe(20);
    expect(out.b?.tolerance).toEqual({ ratio: 2, abs: 5 });
    expect(out.c).toBeUndefined();
  });

  it('judges against before × (1 + ratio) + abs, in both directions', () => {
    const t = { ratio: 0.1, abs: 1 };
    expect(judge(10, 12, t)).toEqual({ change: 'same', limit: 12 });
    expect(judge(10, 12.5, t).change).toBe('regressed');
    expect(judge(10, 9, t).change).toBe('same');
    expect(judge(10, 8, t).change).toBe('improved');
    // A zero baseline allows the absolute slack only.
    expect(judge(0, 1, t).change).toBe('same');
    expect(judge(0, 2, t).change).toBe('regressed');
  });

  it('compares with the baseline tolerance and lists added and removed metrics', () => {
    const before = result({ wakes: { value: 6 }, evalMs: { value: 30, kind: 'ms' }, gone: { value: 1 } });
    const after = result({ wakes: { value: 2 }, evalMs: { value: 200, kind: 'ms' }, fresh: { value: 1 } }, 'def5678');
    const c = comparePerf(before, after);
    expect(c.changes.find(x => x.name === 'wakes')?.change).toBe('improved');
    expect(c.changes.find(x => x.name === 'evalMs')?.change).toBe('regressed');
    expect(c.added).toEqual(['fresh']);
    expect(c.removed).toEqual(['gone']);
    expect(hasPerfRegressions(c)).toBe(true);
    const text = renderPerfComparison(c);
    expect(text).toContain('## Regressed');
    expect(text).toContain('`evalMs` | 30 ms | 200 ms | 110 ms');
    expect(text).toContain('## Improved');
    expect(text).toContain('New metrics (not compared): fresh.');
  });

  it('finds no regression when a result is compared with itself', () => {
    const r = result({ wakes: { value: 6 }, heap: { value: 3_000_000, kind: 'bytes' } });
    const c = comparePerf(r, r);
    expect(hasPerfRegressions(c)).toBe(false);
    expect(renderPerfComparison(c)).toContain('2 metric(s) within tolerance.');
  });

  it('renders a table with units', () => {
    const table = renderPerfTable(result({ heap: { value: 3 * 1024 * 1024, kind: 'bytes' }, evalMs: { value: 23.6, kind: 'ms' } }));
    expect(table).toContain('| `heap` | 3.00 MB |');
    expect(table).toContain('| `evalMs` | 23.6 ms |');
  });

  it('names every metric once per configuration, and the no-extension run has only heartbeat metrics', () => {
    const names = metricSpecs(ALL_CONFIGS).map(s => s.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter(n => n.startsWith('none.')).every(n => /\.(longBlocks|blockedMs|maxGapMs)$/.test(n))).toBe(true);
    expect(names).toContain('default.cold.wakes');
    expect(names).toContain('developer.panel.sidepanelMessagesPerSwitch');
    expect(metricSpecs(['none']).map(s => s.name)).not.toContain('static.backgroundJsBytes');
  });
});

describe('perf bench pages and instrumentation', () => {
  it('builds a deterministic heavy page and data under the network hook clone limit', () => {
    expect(heavyPageHtml(10, 2)).toBe(heavyPageHtml(10, 2));
    expect(heavyPageHtml(10, 2).match(/<tr><td>/g)).toHaveLength(10);
    const data = benchDataJson();
    expect(data.length).toBeGreaterThan(40_000);
    expect(data.length).toBeLessThan(65_536);
  });

  it('keeps the heartbeat to http(s) pages', () => {
    expect(HEARTBEAT_INIT_SCRIPT).toContain('/^https?:$/.test(location.protocol)');
    expect(HEARTBEAT_INIT_SCRIPT).toContain('MessageChannel');
  });

  it('wraps a copy of the manifest worker script and leaves the source dist untouched', () => {
    const source = mkdtempSync(join(tmpdir(), 'wk-perf-src-'));
    try {
      mkdirSync(join(source, 'src', 'background'), { recursive: true });
      writeFileSync(join(source, 'src', 'background', 'background.js'), 'var _=1;', 'utf8');
      writeFileSync(join(source, 'manifest.json'), '{"background":{"service_worker":"src/background/background.js"}}', 'utf8');
      const dist = instrumentDist(source);
      try {
        const code = readFileSync(join(dist.dir, 'src', 'background', 'background.js'), 'utf8');
        expect(code).toContain('globalThis');
        expect(code).toContain('__wkPerf');
        expect(code.indexOf('var _=1;')).toBeGreaterThan(code.indexOf('__wkPerf = {'));
        expect(code.trimEnd().endsWith('markEvalEnd(performance.now()); })();')).toBe(true);
        expect(dist.backgroundBytes).toBe(8);
        expect(readFileSync(join(source, 'src', 'background', 'background.js'), 'utf8')).toBe('var _=1;');
      } finally {
        dist.cleanup();
      }
    } finally {
      rmSync(source, { recursive: true, force: true });
    }
  });

  it('finds the worker script in the manifest and refuses a dist without one', () => {
    const source = mkdtempSync(join(tmpdir(), 'wk-perf-src-'));
    try {
      writeFileSync(join(source, 'manifest.json'), '{"background":{"service_worker":"src/background/service-worker.js"}}', 'utf8');
      expect(workerScriptPath(source)).toBe('src/background/service-worker.js');
      writeFileSync(join(source, 'manifest.json'), '{}', 'utf8');
      expect(() => workerScriptPath(source)).toThrow(/names no background.service_worker/);
    } finally {
      rmSync(source, { recursive: true, force: true });
    }
  });
});
