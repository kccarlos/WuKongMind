import { expect, type Page, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { approveConfirmationCard, askInSidePanel, assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { goldRingLocator } from '../helpers/selectors';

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

const PROMPT = 'Open the article and the SPA side by side';

function enqueueTwoTabRun(): void {
  suite.ai.enqueueTurn({
    toolCalls: [
      { id: 'tc-open-1', name: 'tabs', arguments: { action: 'open', url: suite.web.url('/strict-csp'), wait: 'load' } },
      { id: 'tc-open-2', name: 'tabs', arguments: { action: 'open', url: suite.web.url('/spa'), wait: 'load' } }
    ]
  });
  suite.ai.enqueueTurn({ textChunks: ['Opened both pages.'] });
}

// The first open reads another tab, so the second, a URL the agent wrote itself, asks first (eval finding 3, rule b).
async function runTwoTabRun(sp: Page): Promise<void> {
  await askInSidePanel(sp, PROMPT);
  await approveConfirmationCard(sp);
  await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
}

test.describe('F40 — Tab groups for runs that open tabs', () => {
  test('T1-F40-01: tabs the run opens share one yellow group named after the task; Close tabs closes only them', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true, extraPermissions: ['tabGroups'] });
    try {
      await seedConfiguredAgent(harness, suite);
      const source = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(source.tabId);
      enqueueTwoTabRun();
      await runTwoTabRun(sp);

      const sw = await harness.getServiceWorker();
      const grouped = await sw.evaluate(async () => {
        const groups = await chrome.tabGroups.query({});
        const tabs = await chrome.tabs.query({});
        return groups.map(g => ({
          title: g.title,
          color: g.color,
          urls: tabs
            .filter(t => t.groupId === g.id)
            .map(t => new URL(t.url ?? t.pendingUrl ?? '').pathname)
            .sort()
        }));
      });
      expect(grouped).toEqual([{ title: 'Open the article and the…', color: 'yellow', urls: ['/spa', '/strict-csp'] }]);

      const closeTabs = sp.getByTestId('run-close-tabs');
      await expect(closeTabs).toHaveAccessibleName('Close tabs');
      await expect(sp.getByTestId('run-group-tabs')).toHaveCount(0);
      await closeTabs.focus();
      await sp.keyboard.press('Enter');
      await expect(closeTabs).toHaveCount(0);

      await expect
        .poll(async () => sw.evaluate(async () => (await chrome.tabs.query({})).map(t => new URL(t.url ?? 'about:blank').pathname)))
        .not.toEqual(expect.arrayContaining(['/strict-csp']));
      const remaining = await sw.evaluate(async () => (await chrome.tabs.query({})).map(t => t.url ?? ''));
      expect(remaining.some(u => u.endsWith('/spa'))).toBe(false);
      expect(remaining.some(u => u.endsWith('/article'))).toBe(true);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F40-02: without tabGroups the run still finishes, tabs stay ungrouped and the card offers grouping', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const source = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(source.tabId);
      enqueueTwoTabRun();
      await runTwoTabRun(sp);

      const sw = await harness.getServiceWorker();
      const groupIds = await sw.evaluate(async () => (await chrome.tabs.query({})).map(t => t.groupId));
      expect(groupIds.every(id => id === -1)).toBe(true);
      await expect(sp.getByTestId('run-group-tabs')).toHaveAccessibleName('Group tabs');
      await expect(sp.getByTestId('run-close-tabs')).toBeVisible();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
