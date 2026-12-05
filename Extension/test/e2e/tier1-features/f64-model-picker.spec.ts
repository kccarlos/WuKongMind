import { expect, type Page, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { settingsLocators } from '../helpers/selectors';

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

// 60 OpenRouter models: model-1 … model-60, from eight vendors.
const SIXTY = Array.from({ length: 60 }, (_, i) => `vendor-${String.fromCharCode(97 + (i % 8))}/model-${i + 1}`);
const ROUTER = { providerId: 'openrouter', modelId: 'vendor-c/model-3' } as const;

type Roles = {
  agent?: { providerId?: string; modelId?: string } | null;
  summary?: { providerId?: string; modelId?: string };
  scripts?: unknown;
};
const storedRoles = async (harness: Awaited<ReturnType<typeof launchExtensionContext>>): Promise<Roles | undefined> =>
  (await harness.readStorage('sync', 'wk_sync_roles')).wk_sync_roles as Roles | undefined;

const options = (page: Page, id: string) => page.locator(`#${id}-list [role="option"]`);

test.describe('F64 — Model picker: provider first, searchable, summaries and scripts same as the agent', () => {
  test('T1-F64-01: the agent model waits for a provider; choosing one enables it with that provider’s default', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { roles: { agent: null } });
      const page = await harness.openSettings({ viewport: { width: 1280, height: 860 } });
      const provider = page.getByLabel('Agent provider');
      const model = page.getByRole('combobox', { name: 'Agent model' });

      await expect(provider).toHaveValue('');
      await expect(model).toBeDisabled();
      await expect(model).toHaveAccessibleDescription('Choose a provider first.');

      await provider.selectOption('openai');
      await expect(model).toBeEnabled();
      await expect(model).not.toHaveValue('');
      await model.click();
      await expect(page.locator('#wk-agent-model-list')).toBeVisible();
      // The OpenAI mock lists three models; the recommended one is marked.
      await expect(options(page, 'wk-agent-model')).toHaveCount(3);
      await expect(page.locator('#wk-agent-model-list').getByText('Recommended')).toHaveCount(1);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F64-02: a 60-model list filters as you type, scrolls inside a capped list, and is chosen with the keyboard', async () => {
    suite.ai.setModelsForKey('sk-or-mock-key', SIXTY);
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { includeOpenRouter: true, roles: { agent: ROUTER, summary: ROUTER, scripts: null } });
      const page = await harness.openSettings({ viewport: { width: 1280, height: 860 } });
      const model = page.getByRole('combobox', { name: 'Agent model' });
      const list = page.locator('#wk-agent-model-list');

      await model.focus();
      await page.keyboard.press('ArrowDown');
      await expect(model).toHaveAttribute('aria-expanded', 'true');
      await expect(options(page, 'wk-agent-model')).toHaveCount(60);
      // The current choice is visible and marked.
      await expect(list.locator('[aria-selected="true"]')).toHaveText(/vendor-c\/model-3/);
      // …and active, scrolled into view, even though the list arrived after the picker opened.
      await expect(model).toHaveAttribute('aria-activedescendant', (await list.locator('[aria-selected="true"]').getAttribute('id')) ?? '');
      await expect(list.locator('[aria-selected="true"]')).toBeInViewport();
      // Capped height: the list scrolls inside itself instead of pushing the page.
      const box = await list.evaluate(el => ({ scroll: el.scrollHeight, client: el.clientHeight }));
      expect(box.client).toBeLessThanOrEqual(260);
      expect(box.scroll).toBeGreaterThan(box.client);

      await model.fill('model-4');
      // model-4 and model-40 … model-49
      await expect(options(page, 'wk-agent-model')).toHaveCount(11);
      // The second ArrowDown lands on the second match.
      const second = (await options(page, 'wk-agent-model').nth(1).getAttribute('data-value')) ?? '';
      expect(second).toMatch(/model-4\d?$/);
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowDown');
      const activeId = await model.getAttribute('aria-activedescendant');
      await expect(page.locator(`#${activeId}`)).toHaveAttribute('data-value', second);
      await page.keyboard.press('Enter');
      await expect(model).toHaveValue(second);
      await expect(list).toBeHidden();

      // Esc closes without changing the value.
      await page.keyboard.press('ArrowDown');
      await expect(list).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(list).toBeHidden();
      await expect(model).toHaveValue(second);

      // No match: Enter keeps a typed id (OpenRouter takes any model id).
      await model.fill('someone/new-model');
      await expect(list).toContainText('Press Enter to use “someone/new-model”');
      await page.keyboard.press('Enter');
      await settingsLocators(page).saveSettingsBtn.click();
      await expect.poll(async () => (await storedRoles(harness))?.agent?.modelId).toBe('someone/new-model');
      // Summaries follow the agent.
      await expect.poll(async () => (await storedRoles(harness))?.summary?.modelId).toBe('someone/new-model');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F64-03: Summaries and Scripts start as “Same as the agent model”; expanding chooses their own, collapsing goes back', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { includeAnthropic: true, roles: { scripts: null } });
      const page = await harness.openSettings({ viewport: { width: 1280, height: 860 } });
      const ui = settingsLocators(page);
      const summaryToggle = page.locator('[data-testid="role-same-toggle"][data-role="summary"]');
      const scriptsToggle = page.locator('[data-testid="role-same-toggle"][data-role="scripts"]');

      for (const role of ['summary', 'scripts']) {
        await expect(page.locator(`[data-testid="role-same"][data-role="${role}"]`)).toHaveText(
          'Same as the agent model · OpenAI · gpt-4o-mini'
        );
      }
      await expect(summaryToggle).toHaveAttribute('aria-expanded', 'false');
      await expect(scriptsToggle).toHaveAttribute('aria-expanded', 'false');
      await expect(page.getByLabel('Summaries provider')).toBeHidden();
      await expect(page.getByLabel('Scripts provider')).toBeHidden();

      await summaryToggle.click();
      await expect(summaryToggle).toHaveAttribute('aria-expanded', 'true');
      await expect(summaryToggle).toHaveText('Use the agent model');
      await expect(page.getByLabel('Summaries provider')).toBeFocused();
      await expect(page.getByLabel('Summaries provider')).toHaveValue('openai');
      await page.getByLabel('Summaries provider').selectOption('anthropic');
      const summaryModel = page.getByRole('combobox', { name: 'Summaries model' });
      await summaryModel.click();
      await page.locator('#wk-summary-model-list [role="option"]', { hasText: 'claude-3-haiku-20240307' }).click();
      await expect(summaryModel).toHaveValue('claude-3-haiku-20240307');
      // Scripts still fold, now following Summaries, and say so.
      await expect(page.locator('[data-testid="role-same"][data-role="scripts"]')).toHaveText(
        'Same as the Summaries model · Anthropic · claude-3-haiku-20240307'
      );
      await ui.saveSettingsBtn.click();
      await expect
        .poll(async () => {
          const roles = await storedRoles(harness);
          return { summary: roles?.summary, scripts: roles?.scripts };
        })
        .toEqual({ summary: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' }, scripts: null });

      // After a reload a summaries model of its own shows expanded; collapsing goes back to the agent model.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(summaryToggle).toHaveAttribute('aria-expanded', 'true');
      await summaryToggle.click();
      await expect(summaryToggle).toBeFocused();
      await expect(summaryToggle).toHaveAttribute('aria-expanded', 'false');
      await ui.saveSettingsBtn.click();
      await expect.poll(async () => (await storedRoles(harness))?.summary).toEqual({ providerId: 'openai', modelId: 'gpt-4o-mini' });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F64-04: in the 360px panel the roles stay compact, the list fits the width, and nothing scrolls sideways', async () => {
    suite.ai.setModelsForKey('sk-or-mock-key', SIXTY);
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { includeOpenRouter: true, roles: { agent: ROUTER, summary: ROUTER, scripts: null } });
      const page = await harness.openSettings({ embedded: true, viewport: { width: 360, height: 760 } });
      const model = page.getByRole('combobox', { name: 'Agent model' });
      await expect(page.locator('[data-testid="role-same-toggle"][data-role="summary"]')).toHaveAttribute('aria-expanded', 'false');
      await model.click();
      await model.fill('vendor-a');
      await expect(options(page, 'wk-agent-model')).toHaveCount(8);
      const listBox = await page.locator('#wk-agent-model-list').boundingBox();
      expect(listBox).not.toBeNull();
      expect((listBox?.x ?? 0) + (listBox?.width ?? 0)).toBeLessThanOrEqual(360);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
      // The three roles take less height than the old six stacked fields (~520px).
      // (Not counting the per-role instructions toggles, which the old layout did not have either.)
      const rolesHeight = await page.locator('.wk-role-blocks').evaluate(el => {
        const slots = Array.from(el.querySelectorAll<HTMLElement>('[data-slot="role-instructions"]'));
        return el.getBoundingClientRect().height - slots.reduce((sum, slot) => sum + slot.getBoundingClientRect().height, 0);
      });
      expect(rolesHeight).toBeLessThan(420);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F64-05: switching the model from the side panel keeps Summaries and Scripts following the agent', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        // The default seed stores Scripts as an explicit copy of the agent: Settings folds it, so the seal must carry it too.
        roles: { favorites: [{ providerId: 'openai', modelId: 'gpt-4o' }] }
      });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await sp.getByTestId('composer-model-seal').click();
      await sp.getByTestId('composer-model-popover').getByRole('button', { name: 'gpt-4o', exact: true }).click();
      await expect
        .poll(async () => {
          const roles = await storedRoles(harness);
          return [roles?.agent?.modelId, roles?.summary?.modelId, (roles?.scripts as { modelId?: string } | null)?.modelId];
        })
        .toEqual(['gpt-4o', 'gpt-4o', 'gpt-4o']);
      const settings = await harness.openSettings({ section: 'models' });
      await expect(settings.locator('[data-testid="role-same"][data-role="scripts"]')).toHaveText(
        'Same as the agent model · OpenAI · gpt-4o'
      );
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
