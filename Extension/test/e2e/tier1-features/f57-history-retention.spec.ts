import { expect, type Page, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../helpers/extension-harness';
import { askAndWaitForDone, assertNoHarnessErrors, putIdbRecord, readIdbStore, seedConfiguredAgent } from '../helpers/scenario-helpers';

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

const DAY_MS = 24 * 60 * 60 * 1000;
const HISTORY_CLEANUP_ALARM = 'wk-history-cleanup';

interface StoredConversation {
  id: string;
  updatedAt: number;
  [key: string]: unknown;
}

const oldConversation = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  host: '127.0.0.1',
  messages: [
    { role: 'user', content: `Question ${id}` },
    { role: 'assistant', content: `Answer ${id}` }
  ],
  createdAt: Date.now() - 120 * DAY_MS,
  updatedAt: Date.now() - 100 * DAY_MS,
  ...extra
});

const conversationIds = async (sp: Page): Promise<string[]> =>
  (await readIdbStore<StoredConversation>(sp, 'conversations')).map(c => c.id).sort();

/** Fires the daily History cleanup alarm in the service worker, as Chrome would once a day. */
async function fireCleanupAlarm(harness: ExtensionHarness): Promise<void> {
  const sw = await harness.getServiceWorker();
  const alarm = await sw.evaluate(name => chrome.alarms.get(name), HISTORY_CLEANUP_ALARM);
  expect(alarm?.periodInMinutes).toBe(24 * 60);
  await sw.evaluate(name => chrome.alarms.create(name, { delayInMinutes: 0.01, periodInMinutes: 24 * 60 }), HISTORY_CLEANUP_ALARM);
}

test.describe('F57 — History retention', () => {
  test('T1-F57-01: with default settings (Forever) the alarm deletes nothing; choosing 30 days does', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await putIdbRecord(sp, 'conversations', oldConversation('c-old'));

      // Default: Forever. Wait out the alarm (it fires after ~1s), then the old conversation is still there.
      await fireCleanupAlarm(harness);
      await sp.waitForTimeout(4_000);
      expect(await conversationIds(sp)).toEqual(['c-old']);

      // The user picks 30 days in Settings; the next cleanup deletes it.
      const settings = await harness.openSettings({ section: 'sync-export' });
      const select = settings.getByLabel('Keep conversations');
      await expect(select).toHaveValue('0');
      await expect(settings.locator('#wk-history-retention-hint')).toHaveText(/kept forever unless you choose a limit/);
      await select.selectOption('30');
      await expect
        .poll(async () => {
          const sw = await harness.getServiceWorker();
          return sw.evaluate(async () => {
            // Per device: local storage, never the synced settings.
            const [local, sync] = await Promise.all([
              chrome.storage.local.get('wk_local_history_retention'),
              chrome.storage.sync.get(null)
            ]);
            return JSON.stringify(sync).includes('historyRetention') ? 'synced' : local.wk_local_history_retention;
          });
        })
        .toBe(30);
      await fireCleanupAlarm(harness);
      await expect.poll(() => conversationIds(sp), { timeout: 15_000 }).toEqual([]);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F57-02: with a limit, cleanup keeps kept conversations and the one the side panel shows', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const sw = await harness.getServiceWorker();
      await sw.evaluate(() => chrome.storage.local.set({ wk_local_history_retention: 30 }));
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ textChunks: ['The open answer.'] });
      await askAndWaitForDone(sp, 'An open question');
      await expect.poll(async () => (await conversationIds(sp)).length).toBe(1);
      const open = (await readIdbStore<StoredConversation>(sp, 'conversations'))[0] as StoredConversation;
      await putIdbRecord(sp, 'conversations', { ...open, updatedAt: Date.now() - 100 * DAY_MS });
      await putIdbRecord(sp, 'conversations', oldConversation('c-kept', { kept: true }));
      await putIdbRecord(sp, 'conversations', oldConversation('c-old'));

      await fireCleanupAlarm(harness);
      await expect.poll(() => conversationIds(sp), { timeout: 15_000 }).toEqual([open.id, 'c-kept'].sort());
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
