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

/** The daily History cleanup alarm, or undefined when none is registered. */
async function cleanupAlarm(harness: ExtensionHarness): Promise<chrome.alarms.Alarm | undefined> {
  const sw = await harness.getServiceWorker();
  return sw.evaluate(name => chrome.alarms.get(name), HISTORY_CLEANUP_ALARM);
}

/** Fires the History cleanup alarm once in the service worker, as Chrome would. */
async function fireCleanupAlarm(harness: ExtensionHarness): Promise<void> {
  const sw = await harness.getServiceWorker();
  await sw.evaluate(name => chrome.alarms.create(name, { delayInMinutes: 0.01 }), HISTORY_CLEANUP_ALARM);
}

test.describe('F57 — History retention', () => {
  test('T1-F57-01: with default settings (Forever) the alarm deletes nothing; a shorter limit asks with the count, Cancel keeps Forever, confirming deletes', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await putIdbRecord(sp, 'conversations', oldConversation('c-old'));

      // Default: Forever registers no cleanup alarm. Even a fired one (say, left from an earlier limit) deletes nothing.
      expect(await cleanupAlarm(harness)).toBeUndefined();
      await fireCleanupAlarm(harness);
      await sp.waitForTimeout(4_000);
      expect(await conversationIds(sp)).toEqual(['c-old']);

      // The user picks 30 days in Settings: it asks first, with the count. Cancel puts Forever back and deletes nothing.
      const settings = await harness.openSettings({ section: 'sync-export' });
      const select = settings.getByLabel('Keep conversations');
      await expect(select).toHaveValue('0');
      await expect(settings.locator('#wk-history-retention-hint')).toHaveText(/kept forever unless you choose a limit/);
      const confirm = settings.getByTestId('history-retention-confirm');
      await select.selectOption('30');
      await expect(confirm).toBeVisible();
      await expect(confirm).toContainText('This will delete 1 conversation older than 30 days now. Kept conversations stay.');
      await expect(settings.getByRole('button', { name: 'Delete now' })).toBeFocused();
      await settings.getByRole('button', { name: 'Cancel' }).click();
      await expect(confirm).toBeHidden();
      await expect(select).toHaveValue('0');
      expect(await conversationIds(sp)).toEqual(['c-old']);

      // Confirming saves the limit on this device and deletes at once.
      await select.selectOption('30');
      await settings.getByRole('button', { name: 'Delete now' }).click();
      await expect(confirm).toBeHidden();
      await expect.poll(() => conversationIds(sp), { timeout: 15_000 }).toEqual([]);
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

      // With the limit on, the daily alarm is registered and cleans up what ages past it; no prompt there.
      await expect.poll(async () => (await cleanupAlarm(harness))?.periodInMinutes).toBe(24 * 60);
      await putIdbRecord(sp, 'conversations', oldConversation('c-old-2'));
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
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      // The same route Settings uses.
      await sp.evaluate(() => chrome.runtime.sendMessage({ action: 'setHistoryRetention', payload: { days: 30 } }));
      expect((await cleanupAlarm(harness))?.periodInMinutes).toBe(24 * 60);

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
