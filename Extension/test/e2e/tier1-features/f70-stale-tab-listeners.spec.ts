import { expect, test } from 'playwright/test';
import { launchExtensionContext } from '../helpers/extension-harness';
import { assertNoHarnessErrors } from '../helpers/scenario-helpers';

// The background adds tab listeners only while it has per-tab state (GM menu commands, click ref scopes,
// navigation waits). Chrome keeps such a listener registered when the worker stops and woke every later worker
// on each tab close although none re-added it. The entry drops that stale registration when it starts.

test.describe('F70 — Stale tab listeners do not keep waking the worker', () => {
  test('T1-F70-01: after one wake, closing tabs no longer wakes a worker stopped with a tab listener', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const page = await harness.context.newPage();
      await page.goto('about:blank');
      const cdp = await harness.context.newCDPSession(page);
      const origin = `chrome-extension://${harness.extensionId}/`;
      let status = '';
      let woke = false;
      cdp.on('ServiceWorker.workerVersionUpdated', event => {
        for (const version of event.versions) {
          if (version.scriptURL.startsWith(origin) && version.runningStatus) {
            status = version.runningStatus;
            woke ||= status === 'starting';
          }
        }
      });
      await cdp.send('ServiceWorker.enable');
      const stop = async (): Promise<void> => {
        await cdp.send('ServiceWorker.stopAllWorkers');
        await expect.poll(() => status).toBe('stopped');
        woke = false;
      };
      const closeATab = async (): Promise<boolean> => {
        const tab = await harness.context.newPage();
        await tab.goto('data:text/html,tab');
        await stop();
        await tab.close();
        await page.waitForTimeout(800);
        return woke;
      };

      // Per-tab state: a tab listener added after startup, as the click tool or a GM menu command does.
      const sw = await harness.getServiceWorker();
      await sw.evaluate(() => {
        const g = globalThis as unknown as { __wkTabListener: () => void };
        g.__wkTabListener = () => undefined;
        chrome.tabs.onRemoved.addListener(g.__wkTabListener);
      });

      // The stale registration may wake the next worker once; that wake parses only the entry and drops it.
      await closeATab();
      expect(await closeATab()).toBe(false);
      expect(await closeATab()).toBe(false);
      await cdp.detach();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
