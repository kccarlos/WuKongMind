// @vitest-environment happy-dom

// The pointer WukongMind draws while the agent works (src/content/agent-cursor.ts): how it moves, and that the real
// action keeps every check, is never delayed where nobody can see it, and is called off when the user stops the agent.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CURSOR_COLORS, CURSOR_EASING, CURSOR_IDLE_MS, CURSOR_SLIDE_MS, moveAgentCursor } from '../../src/content/agent-cursor';
import { describeTypeTarget, handlePageBridgeMessage, readPage, resetPageBridgeState } from '../../src/content/page-bridge-core';

type Response = { success: true; data: Record<string, unknown> } | { success: false; error: string; code: string };

const HOST = ':scope > div[aria-hidden="true"]:not([inert])';
const hosts = (): HTMLElement[] => [...document.documentElement.querySelectorAll<HTMLElement>(HOST)];

let shadows: ReturnType<typeof vi.spyOn>;

function pointer(): HTMLElement {
  const roots = shadows.mock.results.map((r: { value: unknown }) => (r.value as ShadowRoot).querySelector<HTMLElement>('[popover]'));
  return roots.findLast(Boolean) as HTMLElement;
}

function media(reduced: boolean): void {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    q => ({ matches: reduced && q.includes('reduced-motion'), media: q }) as MediaQueryList
  );
}

function visibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
}

function setBox(el: Element, box: () => { left: number; top: number; width: number; height: number }): void {
  vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => {
    const b = box();
    return { ...b, x: b.left, y: b.top, right: b.left + b.width, bottom: b.top + b.height, toJSON: () => b } as DOMRect;
  });
}

/** Reads the page, puts the element at `box` (its centre is hit) and returns what the background would send for it. */
async function prepare(id: string, box = { left: 10, top: 20, width: 100, height: 40 }) {
  const read = readPage({ mode: 'interactive' }, document);
  const ref = Number(
    read.content
      .split('\n')
      .find(l => l.includes(`id="${id}"`))
      ?.match(/\[(\d+)\]/)?.[1]
  );
  const el = document.getElementById(id) as HTMLElement;
  const at = { ...box };
  setBox(el, () => at);
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => el });
  const described = await handlePageBridgeMessage({ action: 'pageBridge.describeRef', payload: { ref, scope: read.refScope } });
  return { el, at, payload: { ref, scope: read.refScope, target: (described as { data: string }).data } };
}

const send = (action: string, payload: Record<string, unknown>): Promise<Response> =>
  handlePageBridgeMessage({ action, payload }, document) as Promise<Response>;

/** Runs the clock until the slide to the target has begun. */
async function untilSliding(): Promise<void> {
  for (let i = 0; i < 100 && !pointer()?.style.getPropertyValue('transition').startsWith('transform'); i += 1) {
    await vi.advanceTimersByTimeAsync(5);
  }
  expect(pointer().style.getPropertyValue('transition')).toMatch(/^transform/);
}

describe('agent pointer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.replaceChildren();
    resetPageBridgeState(document);
    visibility('visible');
    media(false);
    shadows = vi.spyOn(HTMLElement.prototype, 'attachShadow') as unknown as typeof shadows;
    vi.stubGlobal('chrome', { dom: { openOrClosedShadowRoot: (el: Element) => el.shadowRoot } });
  });

  afterEach(() => {
    resetPageBridgeState(document);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, 'visibilityState');
  });

  it('is one click-through element with a closed shadow root, drawn without markup or style sheets a strict CSP blocks', async () => {
    void moveAgentCursor({ x: 50, y: 60 }, document);
    void moveAgentCursor({ x: 70, y: 60 }, document);

    expect(hosts()).toHaveLength(1);
    const host = hosts()[0] as HTMLElement;
    expect([...host.attributes].map(a => a.name).sort()).toEqual(['aria-hidden', 'style']);
    expect(host.shadowRoot).toBeNull();
    expect(shadows).toHaveBeenLastCalledWith({ mode: 'closed' });
    // In the top layer, so a page's modal dialog does not cover it.
    expect(pointer().getAttribute('popover')).toBe('manual');
    for (const el of [host, pointer()]) {
      for (const [name, value] of Object.entries({ all: 'initial', position: 'fixed', 'pointer-events': 'none' })) {
        expect(el.style.getPropertyValue(name)).toBe(value);
        expect(el.style.getPropertyPriority(name)).toBe('important');
      }
    }
    expect((pointer().getRootNode() as ShadowRoot).querySelector('style, link, img')).toBeNull();
  });

  it('takes its colours, times and easing from the design system', () => {
    const css = readFileSync(resolve(__dirname, '../../src/shared/design/tokens.css'), 'utf8');
    const values = (token: string): string[] => [...css.matchAll(new RegExp(`--${token}:\\s*([^;]+);`, 'g'))].map(m => m[1] as string);
    expect(values('gold')).toContain(CURSOR_COLORS.gold);
    expect(values('ink')).toContain(CURSOR_COLORS.ink);
    expect(values('surface')).toContain(CURSOR_COLORS.paper);
    expect(values('cinnabar')).toContain(CURSOR_COLORS.cinnabar);
    expect([values('motion-fast')[0], values('motion-quick')[0], values('motion-smooth')[0]]).toEqual(
      Object.values(CURSOR_SLIDE_MS).map(ms => `${ms}ms`)
    );
    expect(values('motion-ease-out')[0]).toBe(CURSOR_EASING);
  });

  it('slides longer the farther it goes, within 240 ms, and does not wait when it is already there', async () => {
    const timed = async (x: number, y: number): Promise<number> => {
      const start = Date.now();
      const moved = moveAgentCursor({ x, y }, document);
      await vi.runOnlyPendingTimersAsync();
      // The only other timer is the idle one, which the next move restarts.
      return (await moved)
        ? Number(
            pointer()
              .style.getPropertyValue('transition')
              .match(/(\d+)ms/)?.[1]
          )
        : Date.now() - start - CURSOR_IDLE_MS;
    };
    await timed(0, 0);
    expect(await timed(100, 0)).toBe(120);
    expect(await timed(500, 0)).toBe(180);
    expect(await timed(500, 900)).toBe(240);
    expect(await timed(501, 900)).toBe(0);
  });

  it.each([
    ['a hidden tab', () => visibility('hidden')],
    ['Reduce Motion', () => media(true)]
  ])('is put in place at once, with no slide and no added wait, in %s', async (_name, arrange) => {
    arrange();
    const before = vi.getTimerCount();
    expect(await moveAgentCursor({ x: 300, y: 200 }, document)).toBe(false);
    expect(pointer().style.getPropertyValue('transition')).toBe('none');
    expect(pointer().style.getPropertyValue('transform')).toMatch(/^translate\(296px, 197/);
    expect(vi.getTimerCount() - before).toBe(1);
  });

  it('stops waiting when the tab is hidden during the slide', async () => {
    const moved = moveAgentCursor({ x: 300, y: 200 }, document);
    visibility('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(await moved).toBe(true);
  });

  it('lands on the point when CSS zoom scales the page', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 64 } as DOMRect);
    void moveAgentCursor({ x: 300, y: 200 }, document);
    // Drawn at twice its size: half the distance in its own pixels.
    expect(pointer().style.getPropertyValue('transform')).toMatch(/^translate\(146px, 97/);
  });

  it('goes away by itself after a minute without an action, and on navigation', async () => {
    const moved = moveAgentCursor({ x: 300, y: 200 }, document);
    await vi.advanceTimersByTimeAsync(CURSOR_IDLE_MS - 1);
    await moved;
    expect(hosts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(hosts()).toHaveLength(0);

    void moveAgentCursor({ x: 30, y: 20 }, document);
    window.dispatchEvent(new Event('pagehide'));
    expect(hosts()).toHaveLength(0);
  });

  it('hides for a screenshot and comes back to the same place', async () => {
    const moved = moveAgentCursor({ x: 300, y: 200 }, document);
    await vi.advanceTimersByTimeAsync(300);
    await moved;
    const where = pointer().style.getPropertyValue('transform');
    const hidden = send('pageBridge.agentCursor', { visible: false });
    expect(hosts()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect((await hidden).success).toBe(true);
    await send('pageBridge.agentCursor', { visible: true });
    expect(hosts()).toHaveLength(1);
    expect(pointer().style.getPropertyValue('transform')).toBe(where);
    expect(pointer().style.getPropertyValue('transition')).toBe('none');
  });

  it('never shows in any read_page mode', async () => {
    document.body.innerHTML = '<main><h1>Shop</h1><button id="go">Go</button><input type="password" value="x"></main>';
    const modes = ['structure', 'text', 'html', 'interactive'] as const;
    const read = (): string[] => modes.map(mode => readPage({ mode }, document).content.replace(/\*(?=\[)/g, ''));
    read();
    const without = read();
    void moveAgentCursor({ x: 300, y: 200 }, document);
    expect(hosts()).toHaveLength(1);
    expect(read()).toEqual(without);
  });

  describe('and the action', () => {
    const clicks = (el: HTMLElement): Array<[number, number]> => {
      const seen: Array<[number, number]> = [];
      el.addEventListener('click', event => seen.push([event.clientX, event.clientY]));
      return seen;
    };

    it('clicks only once the slide is over, and reports no reaction from a page that did nothing', async () => {
      document.body.innerHTML = '<button id="go">Go</button>';
      const { el, payload } = await prepare('go');
      const seen = clicks(el);
      const result = send('pageBridge.click', payload);
      await untilSliding();
      await vi.advanceTimersByTimeAsync(CURSOR_SLIDE_MS.near - 10);
      expect(seen).toEqual([]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(seen).toEqual([[60, 40]]);
      expect(await result).toMatchObject({ success: true, data: { reacted: 'none' } });
    });

    it('sends nothing when the user stops the agent during the slide, takes the pointer away, and works again after', async () => {
      document.body.innerHTML = '<button id="go">Go</button>';
      const { el, payload } = await prepare('go');
      const seen = clicks(el);
      const result = send('pageBridge.click', payload);
      await untilSliding();
      await send('pageBridge.agentCursor', { visible: false, stop: true });
      expect(await result).toMatchObject({ success: false, code: 'STOPPED' });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(seen).toEqual([]);
      expect(hosts()).toHaveLength(0);

      const again = send('pageBridge.click', payload);
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await again).success).toBe(true);
      expect(seen).toHaveLength(1);
    });

    it.each([
      [
        'is covered',
        'NOT_COVERED',
        () => Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => document.body })
      ],
      ['is removed', 'NOT_CONNECTED', (el: HTMLElement) => el.remove()],
      ['is disabled', 'NOT_ENABLED', (el: HTMLElement) => el.setAttribute('disabled', '')],
      ['says something else', 'TARGET_CHANGED', (el: HTMLElement) => (el.textContent = 'Pay $49')],
      [
        'is moved into a link',
        'NOT_TARGET',
        (el: HTMLElement) => {
          const link = document.createElement('a');
          link.href = '/elsewhere';
          el.replaceWith(link);
          link.append(el);
        }
      ]
    ])('sends no event when the element %s during the slide (%s)', async (_what, code, change) => {
      document.body.innerHTML = '<button id="go">Go</button>';
      const { el, payload } = await prepare('go');
      const events = vi.fn();
      for (const type of ['pointerdown', 'mousedown', 'click']) el.addEventListener(type, events);
      const result = send('pageBridge.click', payload);
      await untilSliding();
      change(el);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await result).toMatchObject({ success: false, code });
      expect(events).not.toHaveBeenCalled();
    });

    it('follows an element that moved during the slide and clicks it where it is now', async () => {
      document.body.innerHTML = '<button id="go">Go</button>';
      const { el, at, payload } = await prepare('go');
      const seen = clicks(el);
      const result = send('pageBridge.click', payload);
      await untilSliding();
      at.top = 420;
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await result).success).toBe(true);
      expect(seen).toEqual([[60, 440]]);
      expect(pointer().style.getPropertyValue('transform')).toMatch(/^translate\(56px, 437/);
    });

    it('does not submit what was typed when the user stops the agent after the text went in', async () => {
      document.body.innerHTML = '<form id="f" action="/search"><input id="q" name="q"></form>';
      const { el, payload } = await prepare('q');
      const submitted = vi.fn((event: Event) => event.preventDefault());
      document.getElementById('f')?.addEventListener('submit', submitted);
      el.addEventListener('input', () => void send('pageBridge.agentCursor', { visible: false, stop: true }));
      const result = send('pageBridge.type', { ...payload, target: describeTypeTarget(el, true), text: 'tea', submit: true });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await result).toMatchObject({ success: true, data: { submitted: false, notSubmitted: 'the user stopped the agent.' } });
      expect(submitted).not.toHaveBeenCalled();
    });

    it('never goes to a private field that WukongMind refuses to type in', async () => {
      document.body.innerHTML = '<input id="pin" type="password">';
      const { payload } = await prepare('pin');
      const result = send('pageBridge.type', {
        ...payload,
        target: describeTypeTarget(document.getElementById('pin') as Element, false),
        text: 'x'
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await result).toMatchObject({ success: false, code: 'SENSITIVE_FIELD' });
      expect(hosts()).toHaveLength(0);
    });
  });
});
