// @vitest-environment happy-dom

// A6: a brief gold outline around the exact element the agent acts on, drawn in a closed shadow root the page cannot
// style or read, never touching the target itself.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  describeKeyTarget,
  describeTypeTarget,
  GOLD_TOKEN,
  handlePageBridgeMessage,
  readPage,
  resetPageBridgeState,
  showTargetOutline,
  TARGET_OUTLINE_MS
} from '../../src/content/page-bridge-core';

const RECT = { left: 10, top: 20, width: 100, height: 40 };

function setBox(el: Element): void {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    ...RECT,
    x: RECT.left,
    y: RECT.top,
    right: RECT.left + RECT.width,
    bottom: RECT.top + RECT.height,
    toJSON: () => RECT
  } as DOMRect);
}

function media(query: { dark?: boolean; reduced?: boolean }): void {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    q =>
      ({
        matches: (q.includes('dark') && query.dark === true) || (q.includes('reduced-motion') && query.reduced === true),
        media: q
      }) as MediaQueryList
  );
}

function captureShadow() {
  return vi.spyOn(HTMLElement.prototype, 'attachShadow');
}

function outlineBox(shadow: ReturnType<typeof captureShadow>): HTMLElement {
  return (shadow.mock.results.at(-1)?.value as ShadowRoot | undefined)?.firstElementChild as HTMLElement;
}

function hosts(): HTMLElement[] {
  // The host carries no attribute of its own: it is the inert, aria-hidden child of <html>.
  return [...document.documentElement.querySelectorAll<HTMLElement>(':scope > [inert][aria-hidden="true"]')];
}

describe('target outline', () => {
  let animate: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    document.body.replaceChildren();
    resetPageBridgeState(document);
    vi.useFakeTimers();
    animate = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animate });
  });

  afterEach(() => {
    for (const host of hosts()) host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    Reflect.deleteProperty(HTMLElement.prototype, 'animate');
  });

  it('draws one inert, aria-hidden host with a closed shadow root over the rect, in the light gold token', () => {
    media({});
    const shadow = captureShadow();
    showTargetOutline(RECT, document);
    showTargetOutline(RECT, document);

    expect(hosts()).toHaveLength(1);
    const host = hosts()[0] as HTMLElement;
    expect(host.getAttribute('aria-hidden')).toBe('true');
    expect(host.hasAttribute('inert')).toBe(true);
    expect(host.getAttribute('tabindex')).toBeNull();
    expect([...host.attributes].map(a => a.name).sort()).toEqual(['aria-hidden', 'inert', 'style']);
    expect(host.shadowRoot).toBeNull();
    expect(shadow).toHaveBeenLastCalledWith({ mode: 'closed' });
    for (const [name, value] of Object.entries({ position: 'fixed', 'pointer-events': 'none', 'z-index': '2147483647' })) {
      expect(host.style.getPropertyValue(name)).toBe(value);
      expect(host.style.getPropertyPriority(name)).toBe('important');
    }
    expect(host.style.getPropertyValue('left')).toBe('8px');
    expect(host.style.getPropertyValue('top')).toBe('18px');
    expect(host.style.getPropertyValue('width')).toBe('104px');
    expect(host.style.getPropertyValue('height')).toBe('44px');

    const box = outlineBox(shadow);
    // A hairline, as the design system asks (no shadow).
    expect(box.style.getPropertyValue('border')).toContain('1px solid');
    expect(box.style.cssText).not.toContain('shadow');
    expect(box.style.getPropertyValue('border')).toContain('#b07f0c');
  });

  it('uses the dark gold token in dark mode', () => {
    media({ dark: true });
    const shadow = captureShadow();
    showTargetOutline(RECT, document);
    const box = outlineBox(shadow);
    expect(box.style.getPropertyValue('border')).toContain('#e0b040');
  });

  it('fades in once (opacity only, at most 250 ms), is still under Reduce Motion, and stays until TARGET_OUTLINE_MS', () => {
    media({});
    showTargetOutline(RECT, document);
    expect(animate).toHaveBeenCalledTimes(1);
    const [keyframes, options] = animate.mock.calls[0] as [Keyframe[], KeyframeAnimationOptions];
    // Motion rules (docs/wukongmind/design-motion.md): only opacity or transform, each within 250 ms.
    expect(keyframes.flatMap(frame => Object.keys(frame)).every(key => key === 'opacity' || key === 'offset')).toBe(true);
    expect(Number(options.duration)).toBeLessThanOrEqual(250);
    expect(TARGET_OUTLINE_MS).toBeGreaterThanOrEqual(600);
    expect(TARGET_OUTLINE_MS).toBeLessThanOrEqual(900);

    vi.advanceTimersByTime(TARGET_OUTLINE_MS - 1);
    expect(hosts()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(hosts()).toHaveLength(0);

    vi.restoreAllMocks();
    media({ reduced: true });
    animate.mockClear();
    showTargetOutline(RECT, document);
    expect(animate).not.toHaveBeenCalled();
    expect(hosts()).toHaveLength(1);
    vi.advanceTimersByTime(TARGET_OUTLINE_MS);
    expect(hosts()).toHaveLength(0);
  });

  it('uses the design-system gold token from tokens.css', () => {
    const css = readFileSync(resolve(__dirname, '../../src/shared/design/tokens.css'), 'utf8');
    const golds = [...css.matchAll(/--gold:\s*(#[0-9a-f]{6})/gi)].map(m => m[1]?.toLowerCase());
    expect(golds[0]).toBe(GOLD_TOKEN.light);
    expect(golds.slice(1)).toContain(GOLD_TOKEN.dark);
  });

  it('is cleared by the pageBridge.clearTargetOutline message, which answers after a repaint', async () => {
    media({});
    showTargetOutline(RECT, document);
    const pending = handlePageBridgeMessage({ action: 'pageBridge.clearTargetOutline' }, document);
    expect(hosts()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(150);
    expect(await pending).toEqual({ success: true, data: { cleared: true } });
    // Nothing drawn: answered at once.
    expect(await handlePageBridgeMessage({ action: 'pageBridge.clearTargetOutline' }, document)).toEqual({
      success: true,
      data: { cleared: false }
    });
    vi.advanceTimersByTime(TARGET_OUTLINE_MS);
    expect(hosts()).toHaveLength(0);
  });

  it('is removed on navigation (pagehide)', () => {
    media({});
    showTargetOutline(RECT, document);
    window.dispatchEvent(new Event('pagehide'));
    expect(hosts()).toHaveLength(0);
  });

  describe('on page actions', () => {
    beforeEach(() => {
      // Chrome gives content scripts chrome.dom.openOrClosedShadowRoot; without it every action is refused.
      vi.stubGlobal('chrome', { dom: { openOrClosedShadowRoot: (el: Element) => el.shadowRoot } });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    async function prepare(id: string) {
      const read = readPage({ mode: 'interactive' }, document);
      const line = read.content.split('\n').find(l => l.includes(`id="${id}"`)) ?? '';
      const ref = Number(line.match(/\[(\d+)\]/)?.[1]);
      const el = document.getElementById(id) as HTMLElement;
      setBox(el);
      Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => el });
      const described = await handlePageBridgeMessage({ action: 'pageBridge.describeRef', payload: { ref, scope: read.refScope } });
      return { el, payload: { ref, scope: read.refScope, target: (described as { data: string }).data } };
    }

    /** Every outline host added to or removed from <html> while the action ran, as the page would see it. */
    function watchHosts() {
      const seen = { added: [] as HTMLElement[], removed: [] as HTMLElement[] };
      const isHost = (n: Node): n is HTMLElement => n instanceof HTMLElement && n.matches('[inert][aria-hidden="true"]');
      new MutationObserver(records => {
        for (const r of records) {
          seen.added.push(...[...r.addedNodes].filter(isHost));
          seen.removed.push(...[...r.removedNodes].filter(isHost));
        }
      }).observe(document.documentElement, { childList: true });
      return seen;
    }

    async function send(action: string, payload: Record<string, unknown>, ms = 2_000) {
      const pending = handlePageBridgeMessage({ action, payload }, document) as Promise<
        { success: true; data: Record<string, unknown> } | { success: false; error: string; code: string }
      >;
      await vi.advanceTimersByTimeAsync(ms);
      return pending;
    }

    it('outlines the clicked element without touching it, its focus or the click itself', async () => {
      media({});
      document.body.innerHTML = '<button id="go" class="cta" style="color: red">Go</button><input id="other" />';
      (document.getElementById('other') as HTMLInputElement).focus();
      const { el, payload } = await prepare('go');
      const before = el.outerHTML;
      const clicks: number[] = [];
      el.addEventListener('click', () => clicks.push(hosts().length));
      const seen = watchHosts();

      const res = await send('pageBridge.click', payload);

      expect(res.success).toBe(true);
      // Shown just before the click is sent (design-chrome-extension.md: show the target before acting); it is
      // click-through, so it cannot change what the click reaches.
      expect(clicks).toEqual([1]);
      expect(el.outerHTML).toBe(before);
      expect(seen.added).toHaveLength(1);
      expect(seen.added[0]?.style.getPropertyValue('left')).toBe('8px');
      expect(document.activeElement).toBe(el);
    });

    it('never counts as the page reacting: a click on a static button still reports no reaction', async () => {
      media({});
      document.body.innerHTML = '<button id="go">Go</button>';
      const { payload } = await prepare('go');
      const seen = watchHosts();
      // With expect, the receipt waits 1.5 s, long enough for the outline to be drawn and removed inside the window.
      const res = await send('pageBridge.click', { ...payload, expect: { text_appears: 'Never shown' } });

      expect(seen.added).toHaveLength(1);
      expect(seen.removed).toHaveLength(1);
      expect(res).toMatchObject({ success: true, data: { reacted: 'none', reached: false } });
    });

    it('still sees the page react while the outline is up: a toast, or a re-render that also removes the outline', async () => {
      media({});
      document.body.innerHTML = '<button id="go">Go</button>';
      const { el, payload } = await prepare('go');
      el.addEventListener('click', () => {
        const toast = document.createElement('p');
        toast.textContent = 'Saved';
        document.body.append(toast);
      });
      expect(await send('pageBridge.click', { ...payload, expect: { text_appears: 'Saved' } })).toMatchObject({
        success: true,
        data: { reacted: 'dom', reached: true }
      });

      document.body.innerHTML = '<button id="go">Go</button>';
      const again = await prepare('go');
      again.el.addEventListener('click', () => {
        queueMicrotask(() => {
          const body = document.createElement('body');
          body.innerHTML = '<p>Saved again</p>';
          document.documentElement.replaceChildren(document.head, body);
        });
      });
      expect(await send('pageBridge.click', { ...again.payload, expect: { text_appears: 'Saved again' } })).toMatchObject({
        success: true,
        data: { reacted: 'dom', reached: true }
      });
    });

    it('leaves no outline when the element changes while pressed and the click is not sent', async () => {
      media({});
      document.body.innerHTML = '<button id="go">Go</button>';
      const { el, payload } = await prepare('go');
      el.addEventListener('pointerdown', () => el.setAttribute('formaction', '/elsewhere'));
      const res = await send('pageBridge.click', payload);
      expect(res).toMatchObject({ success: false, code: 'TARGET_CHANGED' });
      expect(hosts()).toHaveLength(0);
    });

    it('draws nothing when the click is refused', async () => {
      media({});
      document.body.innerHTML = '<button id="go">Go</button>';
      const { payload } = await prepare('go');
      const seen = watchHosts();
      const res = await send('pageBridge.click', { ...payload, target: 'something else' });
      expect(res.success).toBe(false);
      expect(seen.added).toHaveLength(0);
    });

    it('outlines the element a key is pressed on (by ref, or the focused field) and the element hovered', async () => {
      media({});
      document.body.innerHTML = '<input id="name" /><button id="menu">Menu</button>';
      const seen = watchHosts();

      const name = await prepare('name');
      expect((await send('pageBridge.pressKey', { ...name.payload, key: 'a' })).success).toBe(true);
      expect(seen.added).toHaveLength(1);

      name.el.focus();
      expect((await send('pageBridge.pressKey', { key: 'b', target: describeKeyTarget(name.el, false) })).success).toBe(true);
      expect(seen.added).toHaveLength(2);

      const menu = await prepare('menu');
      expect((await send('pageBridge.hover', menu.payload)).success).toBe(true);
      expect(seen.added).toHaveLength(3);
      expect(seen.added.every(host => host.style.getPropertyValue('left') === '8px')).toBe(true);
    });

    it('outlines the field typed into without counting as the page reacting, and never a refused sensitive field', async () => {
      media({});
      document.body.innerHTML = '<input id="name" /><input id="pin" type="password" />';
      const seen = watchHosts();
      const name = await prepare('name');
      const res = await send('pageBridge.type', { ...name.payload, text: 'Ada' });
      expect(res).toMatchObject({ success: true, data: { reacted: 'none', matches: true } });
      expect((name.el as HTMLInputElement).value).toBe('Ada');
      expect(seen.added).toHaveLength(1);
      expect(seen.added[0]?.style.getPropertyValue('left')).toBe('8px');

      const pin = await prepare('pin');
      expect((await send('pageBridge.type', { ...pin.payload, text: '1234' })).success).toBe(false);
      expect(seen.added).toHaveLength(1);
    });

    it('outlines the select an option is chosen in without counting as the page reacting, and never a refused private select', async () => {
      media({});
      document.body.innerHTML =
        '<select id="size"><option>S</option><option>M</option></select><select id="exp" autocomplete="cc-exp-month"><option>01</option></select>';
      const seen = watchHosts();
      const size = await prepare('size');
      const res = await send('pageBridge.selectOption', { ...size.payload, target: describeTypeTarget(size.el, true), option: 'M' });
      expect(res).toMatchObject({ success: true, data: { selected: 'M', matches: true } });
      expect(seen.added).toHaveLength(1);
      expect(seen.added[0]?.style.getPropertyValue('left')).toBe('8px');

      const exp = await prepare('exp');
      expect((await send('pageBridge.selectOption', { ...exp.payload, option: '01' })).success).toBe(false);
      expect(seen.added).toHaveLength(1);
    });

    it('draws nothing for a refused key press or a key pressed on the page itself', async () => {
      media({});
      document.body.innerHTML = '<input id="name" />';
      const seen = watchHosts();
      const name = await prepare('name');
      expect((await send('pageBridge.pressKey', { ...name.payload, key: 'a', target: 'other' })).success).toBe(false);
      (document.activeElement as HTMLElement | null)?.blur?.();
      expect(document.activeElement).toBe(document.body);
      expect((await send('pageBridge.pressKey', { key: 'Escape', target: describeKeyTarget(document.body, false) })).success).toBe(true);
      expect(seen.added).toHaveLength(0);
    });
  });
});
