// @vitest-environment happy-dom

// A6: a brief gold outline around the exact element the agent acts on, drawn in a closed shadow root the page cannot
// style or read, never touching the target itself.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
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
    expect(box.style.getPropertyValue('border')).toContain('2px solid');
    expect(box.style.getPropertyValue('border')).toContain('#b07f0c');
  });

  it('uses the dark gold token in dark mode', () => {
    media({ dark: true });
    const shadow = captureShadow();
    showTargetOutline(RECT, document);
    const box = outlineBox(shadow);
    expect(box.style.getPropertyValue('border')).toContain('#e0b040');
  });

  it('pulses once with motion, stays static under Reduce Motion, and is removed after the action', () => {
    media({});
    showTargetOutline(RECT, document);
    expect(animate).toHaveBeenCalledTimes(1);
    expect(animate.mock.calls[0]?.[1]).toMatchObject({ duration: TARGET_OUTLINE_MS });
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

  it('is cleared by the pageBridge.clearTargetOutline message (sent before every capture)', async () => {
    media({});
    showTargetOutline(RECT, document);
    const res = await handlePageBridgeMessage({ action: 'pageBridge.clearTargetOutline' }, document);
    expect(res.success).toBe(true);
    expect(hosts()).toHaveLength(0);
    vi.advanceTimersByTime(TARGET_OUTLINE_MS);
    expect(hosts()).toHaveLength(0);
  });

  it('is removed on navigation (pagehide)', () => {
    media({});
    showTargetOutline(RECT, document);
    window.dispatchEvent(new Event('pagehide'));
    expect(hosts()).toHaveLength(0);
  });

  describe('on click', () => {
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

    async function click(payload: Record<string, unknown>) {
      const pending = handlePageBridgeMessage({ action: 'pageBridge.click', payload }, document);
      await vi.advanceTimersByTimeAsync(1_000);
      return pending;
    }

    it('outlines the clicked element without touching it, its focus or the click itself', async () => {
      media({});
      document.body.innerHTML = '<button id="go" class="cta" style="color: red">Go</button><input id="other" />';
      const other = document.getElementById('other') as HTMLInputElement;
      other.focus();
      const { el, payload } = await prepare('go');
      const before = el.outerHTML;
      const clicks: string[] = [];
      el.addEventListener('click', () => clicks.push(`${hosts().length}`));
      const added: Node[] = [];
      new MutationObserver(records => {
        for (const r of records) added.push(...r.addedNodes);
      }).observe(document.documentElement, { childList: true });

      vi.useRealTimers();
      const res = await handlePageBridgeMessage({ action: 'pageBridge.click', payload }, document);
      await Promise.resolve();

      expect(res).toEqual({ success: true, data: { url: expect.any(String) } });
      // The outline appears only after the click was sent, so it cannot change what the click reaches.
      expect(clicks).toEqual(['0']);
      expect(el.outerHTML).toBe(before);
      expect(hosts()).toHaveLength(1);
      expect(added).toContain(hosts()[0]);
      expect((hosts()[0] as HTMLElement).style.getPropertyValue('left')).toBe('8px');
      expect(document.activeElement).not.toBe(hosts()[0]);
    });

    it('draws nothing when the click is refused', async () => {
      media({});
      document.body.innerHTML = '<button id="go">Go</button>';
      const { payload } = await prepare('go');
      const res = await click({ ...payload, target: 'something else' });
      expect(res.success).toBe(false);
      expect(hosts()).toHaveLength(0);
    });
  });
});
