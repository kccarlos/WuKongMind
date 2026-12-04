import { expect, type Page, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../helpers/extension-harness';
import { askAndWaitForDone, assertNoHarnessErrors, putIdbRecord, readIdbStore, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { sidepanelLocators } from '../helpers/selectors';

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
  kept?: boolean;
  updatedAt: number;
  messages: Array<{ role: string; content: unknown }>;
  [key: string]: unknown;
}

const oldConversation = (id: string, question: string, answer: string, kept: boolean) => ({
  id,
  host: '127.0.0.1',
  pageTitle: 'Old page',
  messages: [
    { role: 'user', content: question },
    { role: 'assistant', content: answer }
  ],
  createdAt: Date.now() - 120 * DAY_MS,
  updatedAt: Date.now() - 100 * DAY_MS,
  ...(kept ? { kept: true } : {})
});

/** This device's History cleanup limit (local storage, not synced). */
async function setRetention(harness: ExtensionHarness, days: number): Promise<void> {
  const sw = await harness.getServiceWorker();
  await sw.evaluate(value => chrome.storage.local.set({ wk_local_history_retention: value }), days);
}

const conversations = (sp: Page): Promise<StoredConversation[]> => readIdbStore<StoredConversation>(sp, 'conversations');

/** Fires the daily History cleanup alarm in the service worker, as Chrome would once a day. */
async function runCleanup(harness: ExtensionHarness): Promise<void> {
  const sw = await harness.getServiceWorker();
  const alarm = await sw.evaluate(name => chrome.alarms.get(name), HISTORY_CLEANUP_ALARM);
  expect(alarm?.periodInMinutes).toBe(24 * 60);
  await sw.evaluate(name => chrome.alarms.create(name, { delayInMinutes: 0.01, periodInMinutes: 24 * 60 }), HISTORY_CLEANUP_ALARM);
}

test.describe('F53 — Keep a conversation from History cleanup', () => {
  test('T1-F53-01: Keep on the answer card toggles the kept flag, with aria-pressed and a plain label', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ textChunks: ['Caching keeps hot data close.'] });
      await askAndWaitForDone(sp, 'What is caching?');

      const keep = sp.getByRole('button', { name: 'Keep conversation' });
      await expect(keep).toHaveCount(1);
      await expect(keep).toHaveAttribute('aria-pressed', 'false');
      await expect(keep).toHaveAttribute('title', 'Keep conversation');
      await expect.poll(async () => (await conversations(sp)).length).toBe(1);
      expect((await conversations(sp))[0]?.kept).toBeUndefined();

      await keep.click();
      await expect(keep).toHaveAttribute('aria-pressed', 'true');
      await expect(keep).toBeFocused();
      await expect.poll(async () => (await conversations(sp))[0]?.kept).toBe(true);

      await keep.click();
      await expect(keep).toHaveAttribute('aria-pressed', 'false');
      await expect.poll(async () => (await conversations(sp))[0]?.kept).toBeUndefined();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F53-02: with a 30-day limit, cleanup deletes old conversations but never a kept one or the open one', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      await setRetention(harness, 30);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ textChunks: ['The open answer.'] });
      await askAndWaitForDone(sp, 'An open question');
      await expect.poll(async () => (await conversations(sp)).length).toBe(1);
      const open = (await conversations(sp))[0] as StoredConversation;
      // Age the open conversation too: it must stay because the side panel shows it.
      await putIdbRecord(sp, 'conversations', { ...open, updatedAt: Date.now() - 100 * DAY_MS });
      await putIdbRecord(sp, 'conversations', oldConversation('c-kept', 'Kept question', 'Kept answer', true));
      await putIdbRecord(sp, 'conversations', oldConversation('c-old', 'Forgotten question', 'Forgotten answer', false));

      await runCleanup(harness);
      await expect
        .poll(async () => (await conversations(sp)).map(c => c.id).sort(), { timeout: 15_000 })
        .toEqual([open.id, 'c-kept'].sort());
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F53-03: History marks kept conversations, un-keeps them, and resuming one continues it', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await putIdbRecord(sp, 'conversations', oldConversation('c-kept', 'Kept question', 'Kept answer', true));
      await putIdbRecord(sp, 'conversations', oldConversation('c-plain', 'Plain question', 'Plain answer', false));

      const ui = sidepanelLocators(sp);
      await ui.historyBtn.click();
      await sp.getByTestId('activity-tab-tasks').click();
      const keptRow = sp.locator('[data-conversation-id="c-kept"]');
      const plainRow = sp.locator('[data-conversation-id="c-plain"]');
      await expect(keptRow.getByTestId('activity-kept')).toHaveText('Kept');
      await expect(plainRow.getByTestId('activity-kept')).toHaveCount(0);

      // Keep toggles in History: label in plain words that names the conversation.
      const plainKeep = plainRow.getByRole('button', { name: 'Keep Plain question' });
      await expect(plainKeep).toHaveAttribute('aria-pressed', 'false');
      await plainKeep.click();
      await expect(plainRow.getByTestId('activity-kept')).toHaveText('Kept');
      await expect(plainRow.getByTestId('activity-keep')).toHaveAttribute('aria-pressed', 'true');
      await expect(plainRow.getByTestId('activity-keep')).toBeFocused();
      await expect.poll(async () => (await conversations(sp)).find(c => c.id === 'c-plain')?.kept).toBe(true);
      await plainRow.getByTestId('activity-keep').click();
      await expect(plainRow.getByTestId('activity-kept')).toHaveCount(0);
      await expect.poll(async () => (await conversations(sp)).find(c => c.id === 'c-plain')?.kept).toBeUndefined();

      // Resume the kept conversation and continue it.
      await keptRow.locator('.wk-history-open-btn').click();
      await expect(sp.locator('#history-drawer')).toBeHidden();
      await expect(sp.locator('.wk-user-bubble').first()).toContainText('Kept question');
      await expect(sp.getByTestId('sidepanel-root')).toContainText('Kept answer');

      suite.ai.enqueueTurn({ textChunks: ['A follow-up answer.'] });
      await askAndWaitForDone(sp, 'And a follow-up?');
      await expect(sp.getByTestId('sidepanel-root')).toContainText('A follow-up answer.');
      expect(suite.ai.requests.at(-1)?.body).toContain('Kept question');
      await expect(sp.getByRole('button', { name: 'Keep conversation' })).toHaveAttribute('aria-pressed', 'true');

      // Keeping and un-keeping another conversation in History leaves this card alone.
      await ui.historyBtn.click();
      await sp.getByTestId('activity-tab-tasks').click();
      await plainRow.getByTestId('activity-keep').click();
      await expect(plainRow.getByTestId('activity-keep')).toHaveAttribute('aria-pressed', 'true');
      await plainRow.getByTestId('activity-keep').click();
      await expect(plainRow.getByTestId('activity-keep')).toHaveAttribute('aria-pressed', 'false');
      await sp.keyboard.press('Escape');
      await expect(sp.locator('#history-drawer')).toBeHidden();
      await expect(sp.getByRole('button', { name: 'Keep conversation' })).toHaveAttribute('aria-pressed', 'true');

      // Continuing keeps the flag and adds to the same conversation.
      await expect
        .poll(async () => {
          const record = (await conversations(sp)).find(c => c.id === 'c-kept');
          return { kept: record?.kept, messages: record?.messages.length ?? 0 };
        })
        .toEqual({ kept: true, messages: 4 });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F53-04: with a limit, un-keeping an old conversation in History says cleanup will remove it', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await putIdbRecord(sp, 'conversations', oldConversation('c-kept', 'Kept question', 'Kept answer', true));
      await setRetention(harness, 30);

      await sidepanelLocators(sp).historyBtn.click();
      await sp.getByTestId('activity-tab-tasks').click();
      const row = sp.locator('[data-conversation-id="c-kept"]');
      const status = sp.getByTestId('history-status');
      await expect(status).toHaveAttribute('role', 'status');
      await row.getByTestId('activity-keep').click();
      await expect(status).toHaveText('No longer kept. It is older than 30 days, so History cleanup will remove it.');
      await row.getByTestId('activity-keep').click();
      await expect(status).toHaveText('');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
