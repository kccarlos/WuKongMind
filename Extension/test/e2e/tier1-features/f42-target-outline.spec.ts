import { expect, type Page, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { askAndWaitForDone, assertNoHarnessErrors, getToolMessageByCallId, seedConfiguredAgent } from '../helpers/scenario-helpers';

let suite: MockSuite;

test.beforeAll(async () => {
  suite = await startMockSuite();
});

test.beforeEach(() => {
  suite.resetAll();
});

test.afterAll(async () => {
  await suite.stop();
});

interface OutlineSeen {
  // Web Animations Chrome started on the page (seen through CDP: a closed shadow root hides them from page scripts).
  pulses: number;
  pageSeesAnimations: number;
  host: { left: number; top: number; width: number; height: number };
  target: { left: number; top: number; width: number; height: number };
  shadowRoot: boolean;
  ariaHidden: string | null;
  inert: boolean;
  pointerEvents: string;
  zIndex: string;
  display: string;
  targetAttrsBefore: string;
  targetAttrsAfter: string;
  activeIsHost: boolean;
  removedAfterMs: number;
}

// Main-world watcher: the page sees the host appear (and can try to style it), but not what is inside it.
async function watchOutline(page: Page): Promise<void> {
  await page.evaluate(() => {
    const style = document.createElement('style');
    style.textContent = '[data-wukong-target-outline] { display: none !important; pointer-events: auto !important; }';
    document.head.appendChild(style);
    const target = document.getElementById('count-btn') as HTMLElement;
    const attrs = (): string => [...target.attributes].map(a => `${a.name}=${a.value}`).join(' ');
    const before = attrs();
    const w = window as unknown as { outline?: Partial<OutlineSeen> };
    new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement) || !node.hasAttribute('data-wukong-target-outline')) continue;
          const s = getComputedStyle(node);
          const box = (el: Element) => {
            const r = el.getBoundingClientRect();
            return { left: r.left, top: r.top, width: r.width, height: r.height };
          };
          const added = performance.now();
          w.outline = {
            host: box(node),
            target: box(target),
            shadowRoot: node.shadowRoot !== null,
            ariaHidden: node.getAttribute('aria-hidden'),
            inert: node.hasAttribute('inert'),
            pointerEvents: s.pointerEvents,
            zIndex: s.zIndex,
            display: s.display,
            targetAttrsBefore: before,
            targetAttrsAfter: attrs(),
            activeIsHost: document.activeElement === node,
            pageSeesAnimations: document.getAnimations().length
          };
          new MutationObserver((_r, obs) => {
            if (!node.isConnected && w.outline) {
              w.outline.removedAfterMs = performance.now() - added;
              obs.disconnect();
            }
          }).observe(document.documentElement, { childList: true });
        }
      }
    }).observe(document.documentElement, { childList: true });
  });
}

async function agentClicksAddOne(reducedMotion: boolean): Promise<OutlineSeen> {
  const harness = await launchExtensionContext({ dismissOnboarding: true });
  try {
    await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
    const tab = await harness.openTargetTab(suite.web.url('/click-lab'), { waitUntil: 'load' });
    await tab.page.emulateMedia({ reducedMotion: reducedMotion ? 'reduce' : 'no-preference' });
    const sp = await harness.openSidePanel(tab.tabId);

    suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
    suite.ai.enqueueTurn({ textChunks: ['Read the click lab.'] });
    await askAndWaitForDone(sp, 'What can I click?');
    const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
    const ref = Number(read.match(/\[(\d+)\]<button[^>]*>Add one \/>/)?.[1]);
    expect(ref).toBeGreaterThan(0);

    await watchOutline(tab.page);
    const cdp = await tab.page.context().newCDPSession(tab.page);
    const pulses: number[] = [];
    cdp.on('Animation.animationStarted', ({ animation }) => {
      if (animation.type === 'WebAnimation') pulses.push(animation.source?.duration ?? 0);
    });
    await cdp.send('Animation.enable');
    suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-count', name: 'click', arguments: { ref } }] });
    suite.ai.enqueueTurn({ textChunks: ['Added one.'] });
    await askAndWaitForDone(sp, 'Add one');

    await expect(tab.page.locator('#count')).toHaveText('1');
    expect(getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-count')).toContain('dispatched: yes');
    await expect
      .poll(() => tab.page.evaluate(() => (window as unknown as { outline?: OutlineSeen }).outline?.removedAfterMs), { timeout: 5_000 })
      .toBeGreaterThan(0);
    await expect(tab.page.locator('[data-wukong-target-outline]')).toHaveCount(0);
    assertNoHarnessErrors(harness);
    const seen = await tab.page.evaluate(() => (window as unknown as { outline: OutlineSeen }).outline);
    return { ...seen, pulses: pulses.filter(duration => duration === 800).length };
  } finally {
    await harness.close();
  }
}

test.describe('F42 — Gold outline on the element the agent acts on', () => {
  test('T1-F42-01: a click draws a closed, click-through outline around the exact target, pulses once and is removed', async () => {
    const seen = await agentClicksAddOne(false);
    expect(seen.shadowRoot).toBe(false);
    expect(seen.ariaHidden).toBe('true');
    expect(seen.inert).toBe(true);
    expect(seen.activeIsHost).toBe(false);
    // Page CSS cannot hide it or make it catch clicks.
    expect(seen.display).toBe('block');
    expect(seen.pointerEvents).toBe('none');
    expect(seen.zIndex).toBe('2147483647');
    expect(seen.host.left).toBeCloseTo(seen.target.left - 2, 0);
    expect(seen.host.top).toBeCloseTo(seen.target.top - 2, 0);
    expect(seen.host.width).toBeCloseTo(seen.target.width + 4, 0);
    expect(seen.host.height).toBeCloseTo(seen.target.height + 4, 0);
    expect(seen.targetAttrsAfter).toBe(seen.targetAttrsBefore);
    expect(seen.pulses).toBe(1);
    expect(seen.pageSeesAnimations).toBe(0);
    expect(seen.removedAfterMs).toBeGreaterThan(500);
    expect(seen.removedAfterMs).toBeLessThan(2_000);
  });

  test('T1-F42-02: under Reduce Motion the outline is static, then removed', async () => {
    const seen = await agentClicksAddOne(true);
    expect(seen.pulses).toBe(0);
    expect(seen.display).toBe('block');
    expect(seen.removedAfterMs).toBeGreaterThan(500);
  });
});
