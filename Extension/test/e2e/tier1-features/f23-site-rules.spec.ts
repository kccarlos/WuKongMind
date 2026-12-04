import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  askInSidePanel,
  assertNoHarnessErrors,
  getToolMessagesFromRequest,
  requireUserScriptsEnabled,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import { goldRingLocator, sidepanelLocators } from '../helpers/selectors';

// Per-site rules (design-chrome-extension.md section B): Allow / Ask / Block, enforced in the tool registry.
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

async function readSiteRules(harness: Awaited<ReturnType<typeof launchExtensionContext>>): Promise<Record<string, string> | undefined> {
  const sync = await harness.readStorage('sync', 'wk_sync_safety');
  return (sync.wk_sync_safety as { siteRules?: Record<string, string> } | undefined)?.siteRules;
}

test.describe('F23 — Site rules (Allow / Ask / Block)', () => {
  test('T1-F23-01: Settings adds, changes and removes a site rule keyed by site', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const settings = await harness.openSettings({ section: 'sites' });
      const rules = settings.getByTestId('site-rules');
      await expect(rules).toBeVisible();
      await expect(rules.getByTestId('site-rule-row')).toHaveCount(0);

      await rules.getByRole('textbox').fill('https://mail.Example.com/inbox');
      await rules.getByRole('combobox').last().selectOption('block');
      await settings.getByTestId('site-rule-add').click();

      const row = rules.getByTestId('site-rule-row');
      await expect(row).toHaveCount(1);
      await expect(row).toContainText('example.com');
      await expect.poll(() => readSiteRules(harness)).toEqual({ 'example.com': 'block' });

      await row.getByRole('combobox').selectOption('allow');
      await expect.poll(() => readSiteRules(harness)).toEqual({ 'example.com': 'allow' });

      await row.getByRole('button').click();
      await expect(rules.getByTestId('site-rule-row')).toHaveCount(0);
      await expect.poll(() => readSiteRules(harness)).toEqual({});
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F23-02: Block makes the agent tool call fail with a plain-language error', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { siteRules: { '127.0.0.1': 'block' } } });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-blocked', name: 'read_page', arguments: { mode: 'text' } }] });
      suite.ai.enqueueTurn({ textChunks: ['That site is blocked, so I did not read it.'] });
      await askInSidePanel(sp, 'Read this page');
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const toolRow = ui.toolRows.first();
      await expect(toolRow).toHaveAttribute('data-error', 'true');
      await expect(toolRow).toContainText('127.0.0.1');
      const toolMessages = getToolMessagesFromRequest(suite.ai.requests[1]?.json).join('\n');
      expect(toolMessages).toMatch(/blocked the agent on 127\.0\.0\.1/);
      expect(toolMessages).not.toContain('Designing Reliable');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F23-03: Allow lets a page change go ahead without the card in Ask mode', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'ask', siteRules: { '127.0.0.1': 'allow' } } });
      const tab = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-allowed-change',
            name: 'run_js',
            arguments: { environment: 'isolated', code: "localStorage.setItem('wk-allowed', 'yes'); return 'saved';" }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Changed the page without asking on an allowed site.'] });
      await askInSidePanel(sp, 'Remember this page');
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      await expect(sidepanelLocators(sp).confirmationCard).toBeHidden();
      await expect.poll(() => tab.page.evaluate(() => localStorage.getItem('wk-allowed'))).toBe('yes');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F23-04: Settings shows the site a rule applies to and refuses a public suffix', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const settings = await harness.openSettings({ section: 'sites' });
      const rules = settings.getByTestId('site-rules');
      const input = rules.getByRole('textbox');

      await input.fill('https://mail.google.com/inbox');
      await expect(rules.getByTestId('site-rule-key')).toHaveText('Applies to all of google.com.');

      await input.fill('github.io');
      await settings.getByTestId('site-rule-add').click();
      await expect(rules.getByRole('alert')).toContainText('github.io is shared by many sites');
      await expect(input).toHaveAttribute('aria-invalid', 'true');
      await expect(rules.getByTestId('site-rule-row')).toHaveCount(0);
      expect((await readSiteRules(harness)) ?? {}).toEqual({});
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F23-04: The This page popover sets Block for the current site and clears it again', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      const ruleSelect = ui.thisPagePopover.getByTestId('select-site-rule');
      await expect(ruleSelect).toHaveValue('');
      await expect(ruleSelect).toHaveAccessibleName(/agent on this site/i);
      await ruleSelect.selectOption('block');
      await expect.poll(() => readSiteRules(harness)).toEqual({ '127.0.0.1': 'block' });
      await expect(ruleSelect).toHaveValue('block');
      await sp.keyboard.press('Escape');

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-popover-blocked', name: 'read_page', arguments: { mode: 'text' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Blocked from the popover.'] });
      await askInSidePanel(sp, 'Read this page');
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await expect(ui.toolRows.first()).toHaveAttribute('data-error', 'true');
      expect(getToolMessagesFromRequest(suite.ai.requests[1]?.json).join('\n')).toMatch(/blocked the agent on 127\.0\.0\.1/);

      await ui.thisPageBtn.click();
      await expect(ruleSelect).toHaveValue('block');
      await ruleSelect.selectOption('');
      await expect.poll(() => readSiteRules(harness)).toEqual({});
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
