import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { assertNoHarnessErrors } from '../helpers/scenario-helpers';

let suite: MockSuite;

test.beforeAll(async () => {
  suite = await startMockSuite();
});

test.afterAll(async () => {
  await suite.stop();
});

test.describe('B24 — runtime message sender checks', () => {
  test('T2-B24-01: a content script in a web page can only send spaNavigated; extension pages keep every route', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });

      // Extension page: full access.
      const fromPage = await harness.sendMessage<{ success: boolean }>('ping');
      expect(fromPage.success).toBe(true);

      // Content script (ISOLATED world in the web page) injected by the service worker.
      const sw = await harness.getServiceWorker();
      const results = await sw.evaluate(async tabId => {
        const [injection] = await chrome.scripting.executeScript({
          target: { tabId },
          func: async () => {
            const send = async (message: unknown) => {
              try {
                return await chrome.runtime.sendMessage(message);
              } catch (error) {
                return { thrown: String(error) };
              }
            };
            return {
              getConfig: await send({ action: 'getConfig' }),
              exportBackup: await send({ action: 'exportBackup' }),
              spaNavigated: await send({
                action: 'spaNavigated',
                payload: { fromUrl: location.href, toUrl: location.href, title: document.title, source: 'pushState' }
              })
            };
          }
        });
        return injection?.result as Record<string, { success?: boolean; code?: string; thrown?: string } | undefined>;
      }, tab.tabId);

      expect(results.getConfig).toMatchObject({ success: false, code: 'FORBIDDEN' });
      expect(results.exportBackup).toMatchObject({ success: false, code: 'FORBIDDEN' });
      expect(results.spaNavigated?.success).toBe(true);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
