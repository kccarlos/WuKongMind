import { describe, expect, it } from 'vitest';
import { type HeartbeatControl, installHeartbeat } from '../bench/perf/pages.ts';

// The heartbeat in Node: its counting, the open-gap rule and one install per host. Node orders timers differently from
// a page, so the old two-hop pacing (setTimeout between beats) passes here too; the bench checks that case in Chromium
// at the start of every run (checkHeartbeat in perf/scenario.ts: 30 ms yielding slices must show no long block).

function busy(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // Hold the thread, as a long task would.
  }
}

const yieldTask = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

async function withHeartbeat(work: () => Promise<void>): Promise<ReturnType<HeartbeatControl['read']>> {
  const host: { __wkHeartbeat?: HeartbeatControl } = {};
  installHeartbeat(host, 50);
  const hb = host.__wkHeartbeat;
  if (!hb) throw new Error('heartbeat not installed');
  await yieldTask();
  hb.rearm();
  await work();
  const stats = hb.read();
  hb.stop();
  return stats;
}

describe('perf bench heartbeat', () => {
  it('records no long block for work that yields every 20 ms (one hop per beat)', async () => {
    const stats = await withHeartbeat(async () => {
      for (let i = 0; i < 15; i += 1) {
        busy(20);
        await yieldTask();
      }
    });
    expect(stats.ticks).toBeGreaterThan(10);
    expect(stats.longBlocks).toBe(0);
    expect(stats.maxGapMs).toBeLessThan(50);
  });

  it('records one long block for a single 80 ms task', async () => {
    const stats = await withHeartbeat(async () => {
      busy(80);
      await yieldTask();
      await yieldTask();
    });
    expect(stats.longBlocks).toBe(1);
    expect(stats.maxGapMs).toBeGreaterThanOrEqual(80);
    expect(stats.blockedMs).toBeGreaterThanOrEqual(80);
  });

  it('counts a block that is still open when read', async () => {
    const host: { __wkHeartbeat?: HeartbeatControl } = {};
    installHeartbeat(host, 50);
    await yieldTask();
    host.__wkHeartbeat?.rearm();
    busy(60);
    const stats = host.__wkHeartbeat?.read();
    host.__wkHeartbeat?.stop();
    expect(stats?.longBlocks).toBe(1);
  });

  it('installs once per host', () => {
    const host: { __wkHeartbeat?: HeartbeatControl } = {};
    installHeartbeat(host, 50);
    const first = host.__wkHeartbeat;
    installHeartbeat(host, 50);
    expect(host.__wkHeartbeat).toBe(first);
    first?.stop();
  });
});
