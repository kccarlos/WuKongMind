// @vitest-environment happy-dom

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as bridge from '../../src/content/page-bridge-core';
import type { ReadPageRequest, ReadPageResult } from '../../src/shared/types/messages';
import { buildLargeDom } from './_helpers/large-dom';

const GOLDEN_PATH = join(import.meta.dirname, '_fixtures', 'read-page-golden.json');
const ELEMENTS = 4_000;

type Reader = (request: ReadPageRequest) => Promise<ReadPageResult>;

const syncReader: Reader = async request => bridge.readPage(request, document);
const batchedReader = (): Reader => {
  const batched = (bridge as Record<string, unknown>).readPageInBatches as
    | ((request: ReadPageRequest, doc: Document) => Promise<ReadPageResult>)
    | undefined;
  if (typeof batched !== 'function') {
    throw new Error('readPageInBatches is not exported');
  }
  return request => batched(request, document);
};

function resetDom(): void {
  document.documentElement.lang = 'en';
  document.head.replaceChildren();
  document.body.replaceChildren();
  document.title = 'Large synthetic page';
  bridge.resetPageBridgeState(document);
  buildLargeDom(document.body, ELEMENTS);
}

/** Every read_page mode over the same large DOM, including a second interactive read that marks new elements. */
async function runReads(read: Reader): Promise<ReadPageResult[]> {
  resetDom();
  const results: ReadPageResult[] = [];
  results.push(await read({}));
  results.push(await read({ mode: 'structure', maxChars: 5_000_000 }));
  results.push(await read({ mode: 'text', maxChars: 5_000_000 }));
  results.push(await read({ mode: 'interactive', maxChars: 5_000_000 }));
  const added = document.createElement('button');
  added.textContent = 'Added later';
  document.querySelector('#f-7')?.append(added);
  results.push(await read({ mode: 'interactive', maxChars: 5_000_000 }));
  results.push(await read({ mode: 'interactive' }));
  results.push(await read({ mode: 'interactive', selector: 'section:nth-of-type(3)' }));
  results.push(await read({ mode: 'html', selector: 'article', maxChars: 5_000_000 }));
  return results.map(result => ({ ...result, refScope: result.refScope ? '<scope>' : undefined }));
}

describe('read_page in batches', () => {
  beforeEach(() => bridge.resetPageBridgeState(document));
  afterEach(() => bridge.resetPageBridgeState(document));

  it('returns output byte-identical to the single-task walk on a large DOM', async () => {
    // The golden file holds a SHA-256 per result (recorded from the single-task walk) plus its size and opening.
    const digest = (results: ReadPageResult[]) =>
      results.map(result => {
        const json = JSON.stringify(result);
        return { sha256: createHash('sha256').update(json).digest('hex'), chars: json.length, head: result.content.slice(0, 160) };
      });
    const syncResults = digest(await runReads(syncReader));
    if (process.env.RECORD_READ_PAGE_GOLDEN === '1') {
      writeFileSync(GOLDEN_PATH, `${JSON.stringify(syncResults, null, 1)}\n`);
    }
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as ReturnType<typeof digest>;
    expect(syncResults).toEqual(golden);
    expect(digest(await runReads(batchedReader()))).toEqual(golden);
  }, 60_000);

  it('yields to the event loop during a large walk and keeps refs stable across reads', async () => {
    resetDom();
    const read = batchedReader();
    let ticks = 0;
    let reading = true;
    const tick = (): void => {
      if (reading) {
        ticks += 1;
        setTimeout(tick, 0);
      }
    };
    setTimeout(tick, 0);
    const first = await read({ mode: 'interactive', maxChars: 5_000_000 });
    reading = false;
    expect(ticks).toBeGreaterThan(0);
    const second = await read({ mode: 'interactive', maxChars: 5_000_000 });
    expect(second.content.replace(/\t\*\[/g, '\t[')).toBe(first.content);
    expect(second.content).not.toMatch(/\*\[\d+\]/);
  }, 30_000);

  it('skips elements removed mid-walk and never hands out refs to them', async () => {
    const nativeStyle = window.getComputedStyle.bind(window);
    for (const mode of ['interactive', 'text'] as const) {
      resetDom();
      const sections = Array.from(document.body.children);
      const middle = sections[Math.floor(sections.length / 2) - 1];
      const late = sections.slice(Math.floor(sections.length / 2));
      const lastId = late.at(-1)?.querySelector('form')?.id ?? '';
      expect(lastId).not.toBe('');
      // Once the main walk (after the snapshot's own text walk, which ends by styling <html>) reaches the middle, the
      // page removes the second half, whose sections the walk has already listed.
      let snapshotDone = false;
      let removed = false;
      const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        if (el === document.documentElement) snapshotDone = true;
        if (snapshotDone && el === middle && !removed) {
          removed = true;
          for (const node of late) node.remove();
        }
        return nativeStyle(el, pseudo);
      });
      try {
        const result = await batchedReader()({ mode, maxChars: 5_000_000 });
        expect(removed).toBe(true);
        expect(result.content).not.toContain(`Send ${lastId.slice(2)}`);
        for (const match of result.content.matchAll(/\[(\d+)\]/g)) {
          expect(() => bridge.resolveRef(Number(match[1]), result.refScope ?? '', document)).not.toThrow();
        }
      } finally {
        spy.mockRestore();
      }
    }
  }, 60_000);

  it('walks a node the page moves mid-read only once', async () => {
    const once = (content: string): number => content.split('\n').filter(line => /Send 0(?!\d)/.test(line)).length;
    const nativeStyle = window.getComputedStyle.bind(window);
    for (const mode of ['interactive', 'structure', 'text'] as const) {
      resetDom();
      const middle = document.body.children[Math.floor(document.body.children.length / 2)];
      // The page snapshot styles <html> once its own text walk is done; after that, styling the middle section means
      // the main walk has passed #f-0. The form then moves into the last section, which is walked later. The move is
      // made right there (a timer could fire after a fast read had already finished).
      let snapshotDone = false;
      let moved = false;
      const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        if (el === document.documentElement) snapshotDone = true;
        if (snapshotDone && el === middle && !moved) {
          moved = true;
          document.body.lastElementChild?.append(document.getElementById('f-0') as HTMLElement);
        }
        return nativeStyle(el, pseudo);
      });
      try {
        const result = await batchedReader()({ mode, maxChars: 5_000_000 });
        expect(moved).toBe(true);
        expect(document.body.lastElementChild?.querySelector('#f-0')).not.toBeNull();
        expect(once(result.content)).toBe(1);
      } finally {
        spy.mockRestore();
      }
    }
  }, 60_000);

  it('yields within the time budget even when each step is slow', async () => {
    resetDom();
    // A fake clock that only moves when the walk styles an element: 0.5 ms per style read, about 1 ms per element step
    // (several reads each), as on the perf bench's heavy page. Slices may overrun the 20 ms budget by one step only.
    let now = 0;
    const nativeStyle = window.getComputedStyle.bind(window);
    const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      now += 0.5;
      return nativeStyle(el, pseudo);
    });
    const clockSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    // Every pause to the page posts on a fresh MessageChannel; note the fake time at each one.
    const yieldsAt: number[] = [];
    const NativeChannel = globalThis.MessageChannel;
    class RecordingChannel extends NativeChannel {
      constructor() {
        super();
        yieldsAt.push(now);
      }
    }
    vi.stubGlobal('MessageChannel', RecordingChannel);
    try {
      await batchedReader()({ mode: 'interactive', maxChars: 5_000_000 });
    } finally {
      vi.unstubAllGlobals();
      clockSpy.mockRestore();
      styleSpy.mockRestore();
    }
    expect(yieldsAt.length).toBeGreaterThan(10);
    const slices = yieldsAt.map((at, i) => at - (yieldsAt[i - 1] ?? 0));
    expect(Math.max(...slices)).toBeLessThanOrEqual(25);
  }, 60_000);

  describe('page snapshot in batches', () => {
    const snapshotNow = (): Promise<unknown> => bridge.handlePageBridgeMessage({ action: 'pageBridge.snapshot' }, document);
    const nativeStyle = window.getComputedStyle.bind(window);
    const swapOnce = (): (() => void) => {
      // When the snapshot's text walk styles the middle section, the page (a SPA) swaps its whole content.
      const middle = document.body.children[Math.floor(document.body.children.length / 2)];
      let swapped = false;
      const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        if (el === middle && !swapped) {
          swapped = true;
          setTimeout(() => {
            document.body.replaceChildren();
            const p = document.createElement('p');
            p.textContent = 'Loading next view';
            document.body.append(p);
          }, 0);
        }
        return nativeStyle(el, pseudo);
      });
      return () => spy.mockRestore();
    };

    it('yields to the page and returns the same snapshot as the single-task capture', async () => {
      resetDom();
      const expected = bridge.capturePageStateSnapshot(document);
      let ticks = 0;
      let running = true;
      const tick = (): void => {
        if (running) {
          ticks += 1;
          setTimeout(tick, 0);
        }
      };
      setTimeout(tick, 0);
      const response = await snapshotNow();
      running = false;
      expect(response).toEqual({ success: true, data: expected });
      expect(ticks).toBeGreaterThan(0);
    }, 60_000);

    it('never returns a torn snapshot when the page swaps its content between slices', async () => {
      resetDom();
      const restore = swapOnce();
      try {
        const response = (await snapshotNow()) as { success: boolean; data: { textLength: number } };
        expect(response).toEqual({ success: true, data: bridge.capturePageStateSnapshot(document) });
        expect(response.data.textLength).toBe('Loading next view'.length);
      } finally {
        restore();
      }
    }, 60_000);

    it('falls back to the single-task capture when the page keeps changing', async () => {
      resetDom();
      let changing = true;
      const churn = (): void => {
        if (!changing) return;
        document.body.append(document.createTextNode('.'));
        setTimeout(churn, 0);
      };
      setTimeout(churn, 0);
      const response = await snapshotNow();
      const expected = bridge.capturePageStateSnapshot(document);
      changing = false;
      expect(response).toEqual({ success: true, data: expected });
    }, 60_000);

    it('does not wait behind a read of the same document', async () => {
      resetDom();
      let readDone = false;
      const read = batchedReader()({ mode: 'interactive', maxChars: 5_000_000 }).then(() => {
        readDone = true;
      });
      await snapshotNow();
      expect(readDone).toBe(false);
      await read;
    }, 60_000);

    // Runs `change` once, in a pause right after the snapshot's text walk styles the middle section.
    const changeMidWalk = (change: () => void): (() => void) => {
      const middle = document.body.children[Math.floor(document.body.children.length / 2)];
      let done = false;
      const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        if (el === middle && !done) {
          done = true;
          setTimeout(change, 0);
        }
        return nativeStyle(el, pseudo);
      });
      return () => spy.mockRestore();
    };
    const expectUntorn = async (change: () => void): Promise<void> => {
      const restore = changeMidWalk(change);
      try {
        const response = await snapshotNow();
        expect(response).toEqual({ success: true, data: bridge.capturePageStateSnapshot(document) });
      } finally {
        restore();
      }
    };

    it('sees a swap inside an open shadow root the walk already read', async () => {
      resetDom();
      const host = document.querySelector('.host') as HTMLElement;
      host.shadowRoot?.append(document.createTextNode(` ${'shadow words '.repeat(400)}`));
      const before = bridge.getSnapshotStats();
      await expectUntorn(() => host.shadowRoot?.replaceChildren(document.createTextNode('swapped')));
      expect(bridge.getSnapshotStats().torn).toBeGreaterThan(before.torn);
    }, 60_000);

    it('sees an already-read section hidden by the hidden attribute or a class', async () => {
      resetDom();
      const style = document.createElement('style');
      style.textContent = '.gone { display: none; }';
      document.head.append(style);
      const first = document.body.children[1] as HTMLElement;
      first.append(document.createTextNode(` ${'tab words '.repeat(500)}`));
      await expectUntorn(() => first.setAttribute('hidden', ''));
      first.removeAttribute('hidden');
      await expectUntorn(() => first.classList.add('gone'));
    }, 60_000);

    it('sees a visibility class or attribute on <html>, which cascades to what was already read', async () => {
      resetDom();
      const style = document.createElement('style');
      style.textContent = 'html.menu-open section { display: none; }';
      document.head.append(style);
      for (const change of [
        () => document.documentElement.classList.add('menu-open'),
        () => document.documentElement.setAttribute('hidden', '')
      ]) {
        const before = bridge.getSnapshotStats();
        await expectUntorn(change);
        expect(bridge.getSnapshotStats().torn).toBeGreaterThan(before.torn);
        document.documentElement.classList.remove('menu-open');
        document.documentElement.removeAttribute('hidden');
      }
    }, 60_000);

    it('disconnects its observer when a torn walk is abandoned', async () => {
      resetDom();
      const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
      const before = bridge.getSnapshotStats();
      try {
        await expectUntorn(() => (document.body.children[1] as HTMLElement).remove());
        const after = bridge.getSnapshotStats();
        expect(after.torn).toBeGreaterThan(before.torn);
        // One observer per batched try, each disconnected: the torn one and the one that finished.
        expect(disconnect.mock.calls.length).toBeGreaterThanOrEqual(after.batched - before.batched);
      } finally {
        disconnect.mockRestore();
      }
    }, 60_000);

    it('does not tear for changes outside what the walk has read, such as an overlay on <html>', async () => {
      resetDom();
      const before = bridge.getSnapshotStats();
      await expectUntorn(() => {
        const overlay = document.createElement('div');
        document.documentElement.append(overlay);
        (document.body.lastElementChild as HTMLElement).setAttribute('class', 'later');
      });
      const after = bridge.getSnapshotStats();
      expect(after.torn).toBe(before.torn);
      expect(after.fallback).toBe(before.fallback);
    }, 60_000);

    for (const periodMs of [0, 100]) {
      it(`measures how often a page whose ticker changes every ${periodMs} ms falls back to one task`, async () => {
        resetDom();
        const ticker = document.createElement('p');
        ticker.textContent = 'tick 0';
        document.body.prepend(ticker);
        let n = 0;
        let running = true;
        const tick = (): void => {
          if (!running) return;
          n += 1;
          ticker.textContent = `tick ${n}`;
          setTimeout(tick, periodMs);
        };
        setTimeout(tick, periodMs);
        const before = bridge.getSnapshotStats();
        const runs = 3;
        try {
          for (let i = 0; i < runs; i += 1) {
            const response = await snapshotNow();
            // Compared in the task the capture finished in, before the ticker can move again.
            expect(response).toEqual({ success: true, data: bridge.capturePageStateSnapshot(document) });
          }
        } finally {
          running = false;
        }
        const after = bridge.getSnapshotStats();
        const fallbacks = after.fallback - before.fallback;
        console.info(`[snapshot churn ${periodMs} ms] ${runs} snapshots: ${after.torn - before.torn} torn tries, ${fallbacks} fallbacks`);
        expect(fallbacks).toBeLessThanOrEqual(runs);
      }, 60_000);
    }

    it('guards the snapshot inside a batched read_page the same way', async () => {
      resetDom();
      const restore = swapOnce();
      try {
        const result = await batchedReader()({ mode: 'text', maxChars: 5_000_000 });
        expect(result.snapshot).toEqual(bridge.capturePageStateSnapshot(document));
        expect(result.content).toBe('Loading next view');
      } finally {
        restore();
      }
    }, 60_000);
  });
});
