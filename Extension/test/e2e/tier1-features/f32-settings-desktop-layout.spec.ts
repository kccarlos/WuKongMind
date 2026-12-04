import { expect, test } from 'playwright/test';
import { launchExtensionContext } from '../helpers/extension-harness';
import { assertNoHarnessErrors } from '../helpers/scenario-helpers';

test.describe('F32 — Settings is a desktop page', () => {
  test('T1-F32-01: at 1200px a left nav column lists every section, clicking one scrolls to it and marks it current', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const page = await harness.openSettings({ viewport: { width: 1200, height: 760 } });
      const nav = page.getByTestId('settings-nav');
      await expect(nav).toBeVisible();
      const items = page.getByTestId('settings-nav-item');
      const sectionCount = await page.locator('.wk-settings-section').count();
      expect(sectionCount).toBeGreaterThan(5);
      await expect(items).toHaveCount(sectionCount);
      const [navBox, firstBox] = await Promise.all([nav.boundingBox(), page.locator('.wk-settings-section').first().boundingBox()]);
      expect(navBox && firstBox && navBox.x + navBox.width <= firstBox.x).toBe(true);

      await items.last().click();
      await expect(items.last()).toHaveAttribute('aria-current', 'true');
      await expect(page.locator('.wk-settings-section').last()).toBeInViewport();
      await expect(nav).toBeInViewport();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F32-02: at 600px the nav is the top tab row and still navigates', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const page = await harness.openSettings({ viewport: { width: 600, height: 760 } });
      const nav = page.getByTestId('settings-nav');
      const section = page.locator('.wk-settings-section').first();
      const [navBox, firstBox] = await Promise.all([nav.boundingBox(), section.boundingBox()]);
      expect(navBox && firstBox && navBox.y + navBox.height <= firstBox.y + 1).toBe(true);
      const items = page.getByTestId('settings-nav-item');
      await items.nth(2).click();
      await expect(items.nth(2)).toHaveAttribute('aria-current', 'true');
      await expect(page.locator('.wk-settings-section').nth(2)).toBeInViewport();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F32-03: settings text inputs are 32px tall', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const page = await harness.openSettings({ viewport: { width: 1200, height: 760 } });
      const input = page.locator('input.wk-input[type="text"], input.wk-input[type="password"], input.wk-input:not([type])').first();
      await expect(input).toBeAttached();
      const h = await input.evaluate(el => el.getBoundingClientRect().height);
      expect(h).toBe(32);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
