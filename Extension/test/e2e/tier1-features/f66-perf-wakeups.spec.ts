import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { assertNoHarnessErrors } from '../helpers/scenario-helpers';

// Normal browsing must not wake the service worker: each wake parses ~1 MB of background.js and runs boot work.
// A worker event listener is what wakes it, so with no userscripts installed the worker listens to no tab events,
// and the SPA route observer (which messages the worker on every pushState) is not injected anywhere.

let suite: MockSuite;

test.beforeAll(async () => {
  suite = await startMockSuite();
});

test.afterAll(async () => {
  await suite.stop();
});

const SPA_OBSERVER_ID = 'wk-spa-observer-isolated';

test.describe('F66 — Service worker wake-ups during normal browsing', () => {
  test('T1-F66-01: browsing 16 pages and switching tabs without scripts listens to no tab events and sends no spaNavigated', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const sw = await harness.getServiceWorker();
      // Count route messages the worker receives (an extra listener sees every runtime message).
      await sw.evaluate(() => {
        const g = globalThis as unknown as { __wkSpaCount: number };
        g.__wkSpaCount = 0;
        chrome.runtime.onMessage.addListener((message: unknown) => {
          if ((message as { action?: string } | null)?.action === 'spaNavigated') g.__wkSpaCount += 1;
          return undefined;
        });
      });

      const tabA = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const tabB = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      for (let i = 0; i < 8; i += 1) {
        await tabA.page.bringToFront();
        await tabA.page.goto(suite.web.url(`/article?page=${i}`), { waitUntil: 'load' });
        await tabA.page.evaluate(n => history.pushState({}, '', `/article?page=${n}&pushed=1`), i);
        await tabB.page.bringToFront();
        await tabB.page.goto(suite.web.url(i % 2 === 0 ? '/spa' : '/spa/thread-1'), { waitUntil: 'load' });
        await tabB.page.click('#nav-thread-2');
        await tabB.page.click('#nav-replace');
      }
      // Give any late message time to land.
      await tabB.page.waitForTimeout(300);

      const state = await sw.evaluate(
        async id => ({
          onUpdated: chrome.tabs.onUpdated.hasListeners(),
          onRemoved: chrome.tabs.onRemoved.hasListeners(),
          onActivated: chrome.tabs.onActivated.hasListeners(),
          observer: (await chrome.scripting.getRegisteredContentScripts({ ids: [id] })).length,
          spaCount: (globalThis as unknown as { __wkSpaCount: number }).__wkSpaCount
        }),
        SPA_OBSERVER_ID
      );
      expect(state).toEqual({ onUpdated: false, onRemoved: false, onActivated: false, observer: 0, spaCount: 0 });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F66-02: a script on the site brings the SPA observer back for that origin only', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const sw = await harness.getServiceWorker();
      const saved = await harness.sendMessage<{ success: boolean }>('saveScript', {
        name: 'SPA thread marker',
        matchRules: [`${suite.web.origin}/spa/thread-*`],
        js: 'void 0;',
        enabled: true
      });
      expect(saved.success).toBe(true);

      const observer = await sw.evaluate(
        async id => (await chrome.scripting.getRegisteredContentScripts({ ids: [id] }))[0]?.matches ?? [],
        SPA_OBSERVER_ID
      );
      // Origin-wide: the script's path is reached by pushState from other routes of the same site.
      expect(observer).toEqual([`${new URL(suite.web.origin).protocol}//${new URL(suite.web.origin).hostname}/*`]);

      await sw.evaluate(() => {
        const g = globalThis as unknown as { __wkSpaCount: number };
        g.__wkSpaCount = 0;
        chrome.runtime.onMessage.addListener((message: unknown) => {
          if ((message as { action?: string } | null)?.action === 'spaNavigated') g.__wkSpaCount += 1;
          return undefined;
        });
      });
      const tab = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      await tab.page.click('#nav-thread-1');
      await expect
        .poll(() => sw.evaluate(() => (globalThis as unknown as { __wkSpaCount: number }).__wkSpaCount))
        .toBeGreaterThanOrEqual(1);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
