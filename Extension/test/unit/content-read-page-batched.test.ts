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
    resetDom();
    const read = batchedReader();
    const sections = Array.from(document.body.children);
    const late = sections.slice(Math.floor(sections.length / 2));
    const pending = read({ mode: 'interactive', maxChars: 5_000_000 });
    const pendingText = read({ mode: 'text', maxChars: 5_000_000 });
    setTimeout(() => {
      for (const node of late) node.remove();
    }, 0);
    const result = await pending;
    const text = await pendingText;
    const lastId = late.at(-1)?.querySelector('form')?.id ?? '';
    expect(lastId).not.toBe('');
    expect(result.content).not.toContain(`Send ${lastId.slice(2)}`);
    expect(text.content).not.toContain(`Send ${lastId.slice(2)}`);
    for (const match of result.content.matchAll(/\[(\d+)\]/g)) {
      expect(() => bridge.resolveRef(Number(match[1]), result.refScope ?? '', document)).not.toThrow();
    }
  }, 30_000);

  it('walks a node the page moves mid-read only once', async () => {
    const once = (content: string): number => content.split('\n').filter(line => /Send 0(?!\d)/.test(line)).length;
    const nativeStyle = window.getComputedStyle.bind(window);
    for (const mode of ['interactive', 'structure', 'text'] as const) {
      resetDom();
      const middle = document.body.children[Math.floor(document.body.children.length / 2)];
      // The page snapshot styles <html> once its own text walk is done; after that, styling the middle section means
      // the main walk has passed #f-0. The page then moves that form into the last section, which is walked later.
      let snapshotDone = false;
      let moved = false;
      const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        if (el === document.documentElement) snapshotDone = true;
        if (snapshotDone && el === middle && !moved) {
          moved = true;
          setTimeout(() => document.body.lastElementChild?.append(document.getElementById('f-0') as HTMLElement), 0);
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
});
