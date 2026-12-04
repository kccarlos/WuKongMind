// @vitest-environment happy-dom

// scroll in the page bridge: moves the page or a scrolling container without user scripts, and the receipt says how far
// it moved, where it now is and whether new content appeared, so lazy-loading lists work by repeating the call.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handlePageBridgeMessage, readPage, resetPageBridgeState } from '../../src/content/page-bridge-core';

type BridgeResult = { success: true; data: Record<string, unknown> } | { success: false; error: string; code: string };

async function send(payload: Record<string, unknown>): Promise<BridgeResult> {
  return handlePageBridgeMessage({ action: 'pageBridge.scroll', payload }, document) as Promise<BridgeResult>;
}

/** Gives an element the scroll box layout happy-dom lacks; scrollHeight is read live so content can grow. */
function makeScrollable(el: Element, clientHeight: number, scrollHeight: () => number): { top: () => number } {
  let top = 0;
  const clamp = (value: number): number => Math.max(0, Math.min(value, scrollHeight() - clientHeight));
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => clientHeight });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: scrollHeight });
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = clamp(value);
      el.dispatchEvent(new Event('scroll'));
    }
  });
  Object.defineProperty(el, 'scrollTo', {
    configurable: true,
    value: (opts: ScrollToOptions) => {
      (el as HTMLElement).scrollTop = opts.top ?? top;
    }
  });
  return { top: () => top };
}

function data(res: BridgeResult): Record<string, unknown> {
  expect(res.success).toBe(true);
  return (res as { data: Record<string, unknown> }).data;
}

beforeEach(() => {
  document.body.replaceChildren();
  resetPageBridgeState(document);
  history.replaceState(null, '', '/scroll-lab');
  vi.stubGlobal('chrome', { dom: { openOrClosedShadowRoot: (el: Element) => el.shadowRoot } });
});

afterEach(() => {
  document.body.removeAttribute('style');
  resetPageBridgeState(document);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('scroll the page', () => {
  it('moves down most of a screen, keeping an overlap, and reports the position', async () => {
    document.body.innerHTML = '<p>Long page</p>';
    const page = makeScrollable(document.scrollingElement ?? document.documentElement, 1000, () => 5000);

    const r = data(await send({ direction: 'down', amount: 'page' }));

    expect(page.top()).toBe(900);
    expect(r).toMatchObject({ moved: 900, direction: 'down', viewport: 1000, above: 900, below: 3100, atEnd: false });
    expect(r.url).toEqual(expect.stringContaining('/scroll-lab'));
  });

  it('half moves half a screen; up moves back; to_top and to_end go all the way whatever the direction says', async () => {
    const page = makeScrollable(document.scrollingElement ?? document.documentElement, 1000, () => 5000);
    expect(data(await send({ direction: 'down', amount: 'half' })).moved).toBe(500);
    expect(data(await send({ direction: 'up', amount: 'half' })).moved).toBe(500);
    expect(page.top()).toBe(0);

    const end = data(await send({ direction: 'up', amount: 'to_end' }));
    expect(page.top()).toBe(4000);
    expect(end).toMatchObject({ direction: 'down', moved: 4000, below: 0, atEnd: true });

    const top = data(await send({ direction: 'down', amount: 'to_top' }));
    expect(page.top()).toBe(0);
    expect(top).toMatchObject({ direction: 'up', moved: 4000, above: 0, atEnd: true });
  });

  it('at the end it moves nothing and says it is at the end', async () => {
    makeScrollable(document.scrollingElement ?? document.documentElement, 1000, () => 3000);
    await send({ direction: 'down', amount: 'to_end' });
    const r = data(await send({ direction: 'down', amount: 'page' }));
    expect(r).toMatchObject({ moved: 0, atEnd: true, below: 0 });
  });

  it('a page that loads more at the bottom: the receipt says new content appeared and that more is below now', async () => {
    document.body.innerHTML = '<ul id="feed"><li>1</li><li>2</li></ul>';
    let height = 2000;
    const page = makeScrollable(document.scrollingElement ?? document.documentElement, 1000, () => height);
    const feed = document.getElementById('feed') as HTMLElement;
    (document.scrollingElement ?? document.documentElement).addEventListener('scroll', () => {
      if (page.top() >= height - 1000) {
        setTimeout(() => {
          for (let i = 0; i < 5; i += 1) feed.appendChild(document.createElement('li'));
          height += 1500;
        }, 50);
      }
    });

    const r = data(await send({ direction: 'down', amount: 'to_end' }));

    expect(r.moved).toBe(1000);
    expect(r.newContent).toBe(true);
    expect(r.atEnd).toBe(false);
    expect(r.below).toBe(1500);
    expect(r.elementsAfter as number).toBeGreaterThan(r.elementsBefore as number);
    expect(r.heightAfter).toBe(3500);
    expect(r.heightBefore).toBe(2000);
  });

  it('nothing new within the wait: newContent is false', async () => {
    makeScrollable(document.scrollingElement ?? document.documentElement, 1000, () => 3000);
    const r = data(await send({ direction: 'down', amount: 'page' }));
    expect(r.newContent).toBe(false);
    expect(r.heightAfter).toBe(r.heightBefore);
  });

  it('a page that does not scroll itself says so, so the model can pass a container ref', async () => {
    makeScrollable(document.scrollingElement ?? document.documentElement, 1000, () => 1000);
    const r = data(await send({ direction: 'down', amount: 'page' }));
    expect(r).toMatchObject({ moved: 0, pageScrolls: false });
  });

  it('a page whose body is the scroller (html does not scroll) scrolls the body as the page', async () => {
    makeScrollable(document.scrollingElement ?? document.documentElement, 1000, () => 1000);
    document.body.style.overflowY = 'auto';
    const body = makeScrollable(document.body, 1000, () => 4000);
    const r = data(await send({ direction: 'down', amount: 'page' }));
    expect(body.top()).toBe(900);
    expect(r).toMatchObject({ moved: 900, below: 2100 });
    expect(r.pageScrolls).toBeUndefined();
    expect(r.container).toBeUndefined();
  });

  it('rejects an unknown direction or amount without scrolling', async () => {
    const page = makeScrollable(document.scrollingElement ?? document.documentElement, 1000, () => 5000);
    expect(await send({ direction: 'sideways' })).toMatchObject({ success: false, code: 'invalidArguments' });
    expect(await send({ direction: 'down', amount: 'lots' })).toMatchObject({ success: false, code: 'invalidArguments' });
    expect(page.top()).toBe(0);
  });
});

describe('scroll a container by ref', () => {
  it('scrolls the ref’d container, not the page, and counts new content inside it', async () => {
    document.body.innerHTML = '<div id="list" style="overflow-y: auto; height: 200px"><button>Item 1</button><button>Item 2</button></div>';
    const list = document.getElementById('list') as HTMLElement;
    const box = makeScrollable(list, 200, () => 1000);
    const page = makeScrollable(document.scrollingElement ?? document.documentElement, 1000, () => 5000);
    const read = readPage({ mode: 'interactive' }, document);
    const ref = Number(read.content.match(/\[(\d+)\]<div[^\n]*scrolls:/)?.[1]);
    expect(ref).toBeGreaterThan(0);

    const r = data(await send({ ref, scope: read.refScope, direction: 'down', amount: 'page' }));

    expect(box.top()).toBe(180);
    expect(page.top()).toBe(0);
    expect(r).toMatchObject({ moved: 180, viewport: 200, above: 180, below: 620, container: true });
  });

  it('a ref inside a scrolling container scrolls that container', async () => {
    document.body.innerHTML = '<div id="list" style="overflow-y: scroll"><button id="b">Item 1</button></div>';
    const list = document.getElementById('list') as HTMLElement;
    const box = makeScrollable(list, 200, () => 1000);
    const read = readPage({ mode: 'interactive' }, document);
    const ref = Number(read.content.match(/\[(\d+)\]<button[^\n]*Item 1/)?.[1]);
    data(await send({ ref, scope: read.refScope, direction: 'down', amount: 'half' }));
    expect(box.top()).toBe(100);
  });

  it('a ref with no scrolling container around it is a typed error and nothing scrolls', async () => {
    document.body.innerHTML = '<button id="b">Plain</button>';
    const page = makeScrollable(document.scrollingElement ?? document.documentElement, 1000, () => 5000);
    const read = readPage({ mode: 'interactive' }, document);
    const ref = Number(read.content.match(/\[(\d+)\]<button[^\n]*Plain/)?.[1]);
    const res = await send({ ref, scope: read.refScope, direction: 'down' });
    expect(res).toMatchObject({ success: false, code: 'NOT_SCROLLABLE' });
    expect((res as { error: string }).error).toMatch(/leave out ref to scroll the page/i);
    expect(page.top()).toBe(0);
  });

  it('a stale ref fails closed', async () => {
    document.body.innerHTML = '<div id="list" style="overflow-y: auto"><button>Item 1</button></div>';
    const read = readPage({ mode: 'interactive' }, document);
    const res = await send({ ref: 1, scope: `${read.refScope}-old`, direction: 'down' });
    expect(res).toMatchObject({ success: false, code: 'STALE_REF' });
  });
});
