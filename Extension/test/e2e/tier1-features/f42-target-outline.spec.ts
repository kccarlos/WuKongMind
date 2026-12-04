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
  fades: number[];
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

const OUTLINE_HOST = 'html > [inert][aria-hidden="true"]';

// Main-world watcher: the page sees the host appear (and can try to style it), but not what is inside it.
async function watchOutline(page: Page): Promise<void> {
  await page.evaluate(OUTLINE_HOST => {
    const style = document.createElement('style');
    style.textContent = 'html > div { display: none !important; pointer-events: auto !important; }';
    document.head.appendChild(style);
    const target = document.getElementById('count-btn') as HTMLElement;
    const attrs = (): string => [...target.attributes].map(a => `${a.name}=${a.value}`).join(' ');
    const before = attrs();
    const w = window as unknown as { outline?: Partial<OutlineSeen> };
    new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          // No marker attribute: the host is the inert, aria-hidden child of <html>.
          if (!(node instanceof HTMLElement) || !node.matches(OUTLINE_HOST)) continue;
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
  }, OUTLINE_HOST);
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
    const fades: number[] = [];
    cdp.on('Animation.animationStarted', ({ animation }) => {
      if (animation.type === 'WebAnimation') fades.push(animation.source?.duration ?? 0);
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
    await expect(tab.page.locator(OUTLINE_HOST)).toHaveCount(0);
    assertNoHarnessErrors(harness);
    const seen = await tab.page.evaluate(() => (window as unknown as { outline: OutlineSeen }).outline);
    return { ...seen, fades };
  } finally {
    await harness.close();
  }
}

test.describe('F42 — Gold outline on the element the agent acts on', () => {
  test('T1-F42-01: a click draws a closed, click-through outline around the exact target, fades in once and is removed', async () => {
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
    // One opacity fade within the 250 ms motion rule (the click lab runs no other Web Animations).
    expect(seen.fades).toHaveLength(1);
    expect(seen.fades[0]).toBeLessThanOrEqual(250);
    expect(seen.pageSeesAnimations).toBe(0);
    expect(seen.removedAfterMs).toBeGreaterThan(500);
    expect(seen.removedAfterMs).toBeLessThan(2_000);
  });

  test('T1-F42-02: under Reduce Motion the outline is static, then removed', async () => {
    const seen = await agentClicksAddOne(true);
    expect(seen.fades).toEqual([]);
    expect(seen.display).toBe('block');
    expect(seen.removedAfterMs).toBeGreaterThan(500);
  });

  test('T1-F42-03: clicks on adjacent refs within the outline time all land: the outline never covers the next target', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/click-lab'), { waitUntil: 'load' });
      await tab.page.evaluate(OUTLINE_HOST => {
        const pair = document.createElement('div');
        pair.style.cssText = 'display: flex; gap: 0';
        pair.innerHTML = '<button id="left-btn" type="button">Left half</button><button id="right-btn" type="button">Right half</button>';
        document.body.prepend(pair);
        const w = window as unknown as { pairClicks: string[] };
        w.pairClicks = [];
        for (const id of ['left-btn', 'right-btn']) {
          document.getElementById(id)?.addEventListener('click', () => {
            w.pairClicks.push(`${id}:${document.querySelector(OUTLINE_HOST) ? 'outlined' : 'clear'}`);
          });
        }
      }, OUTLINE_HOST);
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the click lab.'] });
      await askAndWaitForDone(sp, 'What can I click?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = (label: string): number => Number(read.match(new RegExp(`\\[(\\d+)\\]<button[^>]*>${label} />`))?.[1]);
      expect(ref('Left half')).toBeGreaterThan(0);
      expect(ref('Right half')).toBeGreaterThan(0);

      // The outline is drawn just before each click. Right is clicked twice: the second time its centre also lies
      // under the outline from the first.
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-left', name: 'click', arguments: { ref: ref('Left half') } },
          { id: 'tc-right', name: 'click', arguments: { ref: ref('Right half') } },
          { id: 'tc-right-again', name: 'click', arguments: { ref: ref('Right half') } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Clicked both halves.'] });
      await askAndWaitForDone(sp, 'Click left, then right twice');

      for (const id of ['tc-left', 'tc-right', 'tc-right-again']) {
        expect(getToolMessageByCallId(suite.ai.requests[3]?.json, id)).toContain('dispatched: yes');
      }
      expect(await tab.page.evaluate(() => (window as unknown as { pairClicks: string[] }).pairClicks)).toEqual([
        'left-btn:outlined',
        'right-btn:outlined',
        'right-btn:outlined'
      ]);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F42-04: a screenshot right after a click is taken with the outline already cleared', async () => {
    // captureVisibleTab needs <all_urls> (or activeTab from a user gesture), as in T3-C01-07.
    const harness = await launchExtensionContext({ dismissOnboarding: true, extraHostPermissions: ['<all_urls>'] });
    try {
      await seedConfiguredAgent(harness, suite, {
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: null,
          favorites: [],
          customModels: {}
        },
        safety: { agentMode: 'auto' }
      });
      const tab = await harness.openTargetTab(suite.web.url('/click-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the click lab.'] });
      await askAndWaitForDone(sp, 'What can I click?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = Number(read.match(/\[(\d+)\]<button[^>]*>Add one \/>/)?.[1]);
      expect(ref).toBeGreaterThan(0);

      await watchOutline(tab.page);
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-count', name: 'click', arguments: { ref } },
          { id: 'tc-ss', name: 'screenshot', arguments: { area: 'visible' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Added one and looked.'] });
      await askAndWaitForDone(sp, 'Add one, then take a screenshot');

      expect(getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-count')).toContain('dispatched: yes');
      expect(getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-ss')).toContain('Screenshot of');
      const seen = await tab.page.evaluate(() => (window as unknown as { outline?: OutlineSeen }).outline);
      // Drawn by the click, then cleared for the capture well before its own 800 ms timer.
      expect(seen?.removedAfterMs).toBeGreaterThan(0);
      expect(seen?.removedAfterMs).toBeLessThan(700);
      await expect(tab.page.locator(OUTLINE_HOST)).toHaveCount(0);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F42-05: hover, press_key and type outline the exact element they act on', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/keys-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the keys lab.'] });
      await askAndWaitForDone(sp, 'What can I use here?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = (id: string): number => Number(read.match(new RegExp(`\\[(\\d+)\\]<\\w+ id="${id}"`))?.[1]);
      expect(ref('menu-btn')).toBeGreaterThan(0);
      expect(ref('fruits')).toBeGreaterThan(0);
      expect(ref('search-q')).toBeGreaterThan(0);

      // Each host as it appears, with the boxes of both targets at that moment.
      await tab.page.evaluate(OUTLINE_HOST => {
        const w = window as unknown as { hosts: Array<Record<string, { left: number; top: number; width: number; height: number }>> };
        w.hosts = [];
        const box = (el: Element | null) => {
          const r = (el as Element).getBoundingClientRect();
          return { left: r.left, top: r.top, width: r.width, height: r.height };
        };
        new MutationObserver(records => {
          for (const r of records) {
            for (const node of r.addedNodes) {
              if (node instanceof HTMLElement && node.matches(OUTLINE_HOST)) {
                w.hosts.push({
                  host: box(node),
                  menu: box(document.getElementById('menu-btn')),
                  fruits: box(document.getElementById('fruits')),
                  search: box(document.getElementById('search-q'))
                });
              }
            }
          }
        }).observe(document.documentElement, { childList: true });
      }, OUTLINE_HOST);
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-hover', name: 'hover', arguments: { ref: ref('menu-btn') } },
          { id: 'tc-down', name: 'press_key', arguments: { key: 'ArrowDown', ref: ref('fruits') } },
          { id: 'tc-type', name: 'type', arguments: { ref: ref('search-q'), text: 'reader' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Hovered and pressed.'] });
      await askAndWaitForDone(sp, 'Hover the menu, then move the list');

      expect(getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-hover')).toContain('dispatched: yes');
      expect(getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-down')).toContain('dispatched: yes');
      await expect(tab.page.locator('#chosen')).toHaveText('Banana');
      type Box = { left: number; top: number; width: number; height: number };
      const hosts = await tab.page.evaluate(() => (window as unknown as { hosts: Array<Record<string, Box>> }).hosts);
      expect(getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-type')).toContain('dispatched: yes');
      await expect(tab.page.locator('#search-q')).toHaveValue('reader');
      expect(hosts).toHaveLength(3);
      const around = (host: Box | undefined, target: Box | undefined): void => {
        expect(host?.left).toBeCloseTo((target?.left ?? 0) - 2, 0);
        expect(host?.top).toBeCloseTo((target?.top ?? 0) - 2, 0);
        expect(host?.width).toBeCloseTo((target?.width ?? 0) + 4, 0);
        expect(host?.height).toBeCloseTo((target?.height ?? 0) + 4, 0);
      };
      around(hosts[0]?.host, hosts[0]?.menu);
      around(hosts[1]?.host, hosts[1]?.fruits);
      around(hosts[2]?.host, hosts[2]?.search);
      await expect(tab.page.locator(OUTLINE_HOST)).toHaveCount(0, { timeout: 5_000 });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F42-06: a page that re-renders while the outline is up (removing it too) still counts as reacting', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      // One childList record on <html> removes the old body and the outline host together, and adds the new body.
      await tab.page.evaluate(() => {
        const button = document.createElement('button');
        button.id = 'rerender-btn';
        button.type = 'button';
        button.textContent = 'Re-render';
        button.addEventListener('click', () => {
          queueMicrotask(() => {
            const body = document.createElement('body');
            body.innerHTML = '<p>Re-rendered view</p>';
            // A cloned head, so Chrome reports it all as that one record (moving the live head is a record of its own).
            document.documentElement.replaceChildren(document.head.cloneNode(true), body);
          });
        });
        document.body.prepend(button);
      });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the article.'] });
      await askAndWaitForDone(sp, 'What can I click?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = Number(read.match(/\[(\d+)\]<button id="rerender-btn"[^>]*>Re-render \/>/)?.[1]);
      expect(ref).toBeGreaterThan(0);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-rerender', name: 'click', arguments: { ref, expect: { text_appears: 'Re-rendered view' } } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Re-rendered.'] });
      await askAndWaitForDone(sp, 'Re-render the page');

      const result = getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-rerender') ?? '';
      expect(result).toContain('dispatched: yes');
      expect(result).toContain('reacted: yes (dom)');
      expect(result).toContain('reached: yes');
      await expect(tab.page.getByText('Re-rendered view')).toBeVisible();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
