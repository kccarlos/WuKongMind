import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { EXTENSION_DIST_DIR, type ExtensionHarness, launchExtensionContext } from '../helpers/extension-harness';
import {
  approveConfirmationCard,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  requireUserScriptsEnabled,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import { goldRingLocator } from '../helpers/selectors';

// A wake parses only the small classic entry (service-worker.js); the background core and the JS parser load with
// importScripts() when an event first needs them. Every flow below starts from a worker stopped through CDP, the way
// Chrome stops an idle worker, so it runs on a cold wake.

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

type LoadedScripts = { core: string; parser: string };

/** Stops the extension's worker as Chrome does when it is idle, and waits until DevTools reports it stopped. */
async function stopServiceWorker(harness: ExtensionHarness): Promise<void> {
  const page = harness.context.pages().find(p => !p.isClosed()) ?? (await harness.context.newPage());
  const cdp = await harness.context.newCDPSession(page);
  const origin = `chrome-extension://${harness.extensionId}/`;
  const stopped = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The service worker did not stop within 5 s.')), 5_000);
    cdp.on('ServiceWorker.workerVersionUpdated', event => {
      if (event.versions.some(version => version.scriptURL.startsWith(origin) && version.runningStatus === 'stopped')) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await stopped;
  await cdp.detach();
}

async function loadedScripts(harness: ExtensionHarness): Promise<LoadedScripts> {
  const sw = await harness.getServiceWorker();
  return sw.evaluate(() => ({
    core: typeof (globalThis as Record<string, unknown>).wukongBackgroundCore,
    parser: typeof (globalThis as Record<string, unknown>).wukongJsParser
  }));
}

async function setStorageFromPage(page: Page, area: 'local' | 'sync', items: Record<string, unknown>): Promise<void> {
  await page.evaluate(async ({ areaName, data }) => chrome.storage[areaName].set(data), { areaName: area, data: items });
}

test.describe('F69 — Lazy background on a cold service-worker wake', () => {
  test('T1-F69-01: the worker entry is a small classic script and the heavy code ships as on-demand scripts', async () => {
    const manifest = JSON.parse(readFileSync(join(EXTENSION_DIST_DIR, 'manifest.json'), 'utf8')) as {
      background: { service_worker: string; type?: string };
    };
    expect(manifest.background).toEqual({ service_worker: 'src/background/service-worker.js' });

    const size = (path: string): number => statSync(join(EXTENSION_DIST_DIR, path)).size;
    // Every script the worker imports at install is in the build (one missing would fail the worker's registration).
    const installed = JSON.parse(readFileSync(join(EXTENSION_DIST_DIR, '..', 'src/background/installed-scripts.json'), 'utf8')) as Array<{
      url: string;
    }>;
    expect(installed.map(script => script.url)).toEqual(['/src/background/background-core.js', '/src/background/js-parser.js']);
    for (const script of installed) {
      expect(size(script.url.slice(1))).toBeGreaterThan(0);
    }
    // Budget: every wake parses the entry. It was the whole 1.24 MB background before the split.
    expect(size('src/background/service-worker.js')).toBeLessThan(16 * 1024);
    // The parser (meriyah) is no longer part of the core.
    expect(size('src/background/js-parser.js')).toBeGreaterThan(50 * 1024);
    expect(size('src/background/background-core.js')).toBeLessThan(1_200 * 1024);
    expect(readFileSync(join(EXTENSION_DIST_DIR, 'src/background/background-core.js'), 'utf8')).not.toContain('meriyah');
  });

  test('T1-F69-02: a wake for an unrelated storage change loads nothing; the first message loads only the core', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      // An extension page that sends no messages of its own, so nothing but this test wakes the worker.
      const quiet = await harness.context.newPage();
      await quiet.goto(harness.urlFor('manifest.json'));
      await stopServiceWorker(harness);

      await setStorageFromPage(quiet, 'local', { wk_e2e_wake_probe: Date.now() });
      expect(await loadedScripts(harness)).toEqual({ core: 'undefined', parser: 'undefined' });

      const ping = await harness.sendMessage<{ success: boolean; data?: { ready?: boolean } }>('ping', undefined, quiet);
      expect(ping).toMatchObject({ success: true, data: { ready: true } });
      expect(await loadedScripts(harness)).toEqual({ core: 'object', parser: 'undefined' });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F69-03: after a cold wake the side panel opens, an agent task runs on the mock provider, and a confirmation survives another stop', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'ask' } });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      await stopServiceWorker(harness);

      const sp = await harness.openSidePanel(tab.tabId);
      await expect(goldRingLocator(sp, 'idle')).toBeVisible();

      suite.ai.enqueueTurn({ textChunks: ['Cold wake answer.'] });
      await askAndWaitForDone(sp, 'Say hello after a cold wake');
      await expect(sp.getByText('Cold wake answer.')).toBeVisible();

      // The confirmation flow: the worker stops while the task waits for the user, and the answer still lands.
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f67-notify', name: 'notify', arguments: { title: 'Cold wake', body: 'Confirm after a stop' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Notified after the stop.'] });
      await askInSidePanel(sp, 'Send a notification');
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible({ timeout: 15_000 });
      await stopServiceWorker(harness);
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await expect(sp.getByText('Notified after the stop.')).toBeVisible();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F69-04: after a cold wake a userscript runs with GM storage, and the kill switch still stops it', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { browserScriptsEnabled: true } });
      const settings = await harness.openSettings();
      const saved = await harness.sendMessage<{ success: boolean }>(
        'saveScript',
        {
          name: 'Cold wake counter',
          matchRules: [`${suite.web.origin}/article*`],
          environment: 'isolated',
          grants: ['GM_getValue', 'GM_setValue', 'GM.getValue', 'GM.setValue'],
          js: "(async () => { const next = (await GM.getValue('runs', 0)) + 1; await GM.setValue('runs', next); document.documentElement.dataset.wkColdRuns = String(next); })();",
          enabled: true
        },
        settings
      );
      expect(saved.success).toBe(true);

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkColdRuns ?? '')).toBe('1');

      // The GM calls wake the stopped worker through onUserScriptMessage, which loads the core on demand.
      await stopServiceWorker(harness);
      await tab.page.reload({ waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkColdRuns ?? '')).toBe('2');
      expect((await loadedScripts(harness)).core).toBe('object');

      // The kill switch, written from a page while the worker is stopped, reaches the background and unregisters it.
      await stopServiceWorker(harness);
      const safety = (await settings.evaluate(async () => (await chrome.storage.sync.get('wk_sync_safety')).wk_sync_safety)) as Record<
        string,
        unknown
      >;
      await setStorageFromPage(settings, 'sync', { wk_sync_safety: { ...safety, browserScriptsEnabled: false } });
      const sw = await harness.getServiceWorker();
      await expect.poll(() => sw.evaluate(async () => (await chrome.userScripts.getScripts()).length)).toBe(0);
      await tab.page.reload({ waitUntil: 'load' });
      await tab.page.waitForTimeout(500);
      expect(await tab.page.evaluate(() => document.documentElement.dataset.wkColdRuns ?? '')).toBe('');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
