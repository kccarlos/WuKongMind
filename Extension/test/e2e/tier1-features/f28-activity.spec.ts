import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { assertNoHarnessErrors, putIdbRecord, seedConfiguredAgent } from '../helpers/scenario-helpers';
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

const HERE = '127.0.0.1';
const ELSEWHERE = 'docs.example.org';
const WRAPPED = 'Explain this\n\n<untrusted_web_content tool="selection">\nsecret page words\n</untrusted_web_content>';

const conversation = (id: string, host: string, question: string, answer: string, updatedAt: number) => ({
  id,
  host,
  pageTitle: `${host} page`,
  messages: [
    { role: 'user', content: question },
    { role: 'assistant', content: answer }
  ],
  createdAt: updatedAt,
  updatedAt
});

const savedAnswer = (id: string, host: string, prompt: string, answer: string, createdAt: number) => ({
  id,
  taskId: `task-${id}`,
  host,
  siteUrl: `https://${host}`,
  prompt,
  answer,
  sources: [],
  createdAt
});

test.describe('F28 — History as Activity', () => {
  test('T1-F28-01: tabs, search, site seals, groups by site, wrapper-free excerpts, open still works', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const now = Date.now();
      await putIdbRecord(sp, 'conversations', conversation('c-here', HERE, WRAPPED, 'The page is about caching layers.', now - 1000));
      await putIdbRecord(
        sp,
        'conversations',
        conversation('c-else', ELSEWHERE, 'Compare the two APIs', 'API B is simpler to adopt.', now - 5000)
      );
      await putIdbRecord(sp, 'savedAnswers', savedAnswer('s-here', HERE, 'Summarize caching', 'Caching keeps hot data close.', now - 2000));
      await putIdbRecord(
        sp,
        'savedAnswers',
        savedAnswer('s-else', ELSEWHERE, 'Which API is faster', 'API A is faster under load.', now - 6000)
      );

      await sidepanelLocators(sp).historyBtn.click();
      const drawer = sp.locator('#history-drawer');
      await expect(drawer).toBeVisible();

      // Saved is the default tab; groups by site with "This site" first.
      const items = sp.getByTestId('activity-item');
      await expect(items).toHaveCount(2);
      const groups = sp.getByTestId('activity-group');
      await expect(groups).toHaveCount(2);
      await expect(groups.nth(0)).toContainText(HERE);
      await expect(groups.nth(0)).toContainText('This site');
      await expect(groups.nth(1)).toContainText(ELSEWHERE);
      await expect(groups.nth(1)).not.toContainText('This site');

      // Calm list: header says Activity, delete is a quiet icon button, meta line has no host.
      await expect(drawer.getByRole('heading', { level: 2 })).toHaveText('Activity');
      const del = items.first().getByRole('button', { name: /delete/i });
      await expect(del).toHaveText('');
      await expect(del).toHaveAttribute('title', 'Delete');
      await expect(items.first().locator('.wk-history-open-btn p').nth(1)).not.toContainText(HERE);

      // Tabs switch.
      await expect(sp.getByTestId('activity-tab-saved')).toHaveAttribute('aria-selected', 'true');
      await sp.getByTestId('activity-tab-tasks').click();
      await expect(sp.getByTestId('activity-tab-tasks')).toHaveAttribute('aria-selected', 'true');
      await expect(items).toHaveCount(2);
      await expect(drawer).toContainText('Compare the two APIs');

      // Excerpt: present, two-line clamp, no raw wrapper.
      const excerpt = items.first().locator('.wk-activity-excerpt');
      await expect(excerpt).toContainText('caching layers');
      await expect(excerpt).toHaveCSS('-webkit-line-clamp', '2');
      const text = (await drawer.textContent()) ?? '';
      expect(text).not.toContain('untrusted_web_content');
      expect(text).toContain('secret page words');

      // Search filters.
      await sp.getByTestId('activity-search').fill('api');
      await expect(items).toHaveCount(1);
      await expect(items.first()).toContainText('Compare the two APIs');
      await sp.getByTestId('activity-search').fill('');
      await expect(items).toHaveCount(2);

      // Site filter seal filters.
      const seals = sp.getByTestId('activity-site-filter');
      await seals.filter({ hasText: ELSEWHERE }).click();
      await expect(items).toHaveCount(1);
      await expect(groups).toHaveCount(1);
      await expect(items.first()).toContainText('Compare the two APIs');
      await seals.filter({ hasText: ELSEWHERE }).click();
      await expect(items).toHaveCount(2);

      // Opening an item still works (saved: detail; task: closes drawer).
      await sp.getByTestId('activity-tab-saved').click();
      await items.filter({ hasText: 'Summarize caching' }).locator('.wk-history-open-btn').click();
      await expect(drawer).toContainText('Caching keeps hot data close.');
      await sp.keyboard.press('Escape');
      await sp.getByTestId('activity-tab-tasks').click();
      await items.filter({ hasText: 'Compare the two APIs' }).locator('.wk-history-open-btn').click();
      await expect(drawer).toBeHidden();
      await expect(sp.locator('.wk-user-bubble').first()).toContainText('Compare the two APIs');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
