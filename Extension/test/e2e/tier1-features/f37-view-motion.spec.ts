import { expect, type Page, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { keyframeProperties } from '../helpers/motion';
import { askInSidePanel, assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { goldRingLocator, sidepanelLocators } from '../helpers/selectors';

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

/**
 * The fade running on an element right after a view switch (or null), and whether a control inside the incoming
 * view takes a pointer at once.
 */
const viewFade = (page: Page, selector: string, controlSelector: string) =>
  page.evaluate(
    ([sel, controlSel]) => {
      const el = document.querySelector(sel) as HTMLElement;
      const fade = el.getAnimations().find(anim => anim instanceof Animation && anim.playState === 'running');
      const timing = fade?.effect?.getComputedTiming();
      const frames = (fade?.effect as KeyframeEffect | undefined)?.getKeyframes() ?? [];
      const control = document.querySelector(controlSel) as HTMLElement;
      const box = control.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return {
        fade: fade ? { duration: timing?.duration, from: frames[0]?.opacity, to: frames.at(-1)?.opacity } : null,
        hittable: Boolean(hit && control.contains(hit))
      };
    },
    [selector, controlSelector] as const
  );

/** Computed motion of an element right after it opened, plus whether its centre (or a child's) is hit-testable now. */
const motionOf = (page: Page, selector: string, hitSelector?: string) =>
  page.evaluate(
    ([sel, hitSel]) => {
      const el = document.querySelector(sel) as HTMLElement;
      const style = getComputedStyle(el);
      const target = (hitSel ? el.querySelector(hitSel) : el) as HTMLElement;
      const box = target.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return {
        opacity: Number(style.opacity),
        transitionDuration: style.transitionDuration,
        transitionProperty: style.transitionProperty,
        animationName: style.animationName,
        hittable: Boolean(hit && (hit === target || target.contains(hit)))
      };
    },
    [selector, hitSelector ?? ''] as const
  );

test.describe('F37 — View switches fade; popovers, menus and dialogs fade and scale; Reduce Motion stays still', () => {
  test('T1-F37-01: menus and popovers fade in and are usable at once; views fade in with their controls clickable from the first frame', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        roles: {
          favorites: [
            { providerId: 'openai', modelId: 'gpt-4o-mini' },
            { providerId: 'openai', modelId: 'gpt-4o' }
          ]
        }
      });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId, { viewport: { width: 360, height: 760 } });
      const ui = sidepanelLocators(sp);

      // Overflow menu: fades and scales in, and its item takes a click immediately.
      await sp.getByTestId('overflow-menu-btn').click();
      const overflow = await motionOf(sp, '#overflow-menu', 'button');
      expect(overflow.transitionProperty).toContain('opacity');
      expect(overflow.transitionProperty).toContain('scale');
      expect(overflow.transitionDuration.split(', ')[0]).toBe('0.12s');
      expect(overflow.hittable).toBe(true);
      await sp.locator('#overflow-menu').getByRole('button', { name: 'New conversation' }).click({ timeout: 1_000 });
      await expect(sp.locator('#overflow-menu')).toBeHidden();

      // This page popover.
      await sp.getByTestId('this-page-btn').click();
      // Opens after a page-data refresh; measure from the frame it opens.
      await sp.waitForFunction(() => document.getElementById('this-page-popover')?.matches(':popover-open'), null, { polling: 'raf' });
      const thisPage = await motionOf(sp, '#this-page-popover');
      expect(thisPage.transitionProperty).toContain('opacity');
      expect(thisPage.hittable).toBe(true);
      await sp.keyboard.press('Escape');
      await expect(sp.getByTestId('this-page-popover')).toBeHidden();
      await expect(sp.getByTestId('this-page-btn')).toBeFocused();

      // Model popover: pick a model right after opening.
      await sp.getByTestId('composer-model-seal').click();
      const model = await motionOf(sp, '[data-testid="composer-model-popover"]', 'button');
      expect(model.transitionProperty).toContain('scale');
      expect(model.hittable).toBe(true);
      await sp.getByTestId('composer-model-popover').getByRole('button', { name: 'gpt-4o', exact: true }).click({ timeout: 1_000 });
      await expect(sp.getByTestId('composer-model-seal')).toHaveText(/gpt-4o$/);

      // `/` command menu: the keyboard runs an item with no wait.
      await ui.composerInput.click();
      await sp.keyboard.type('/');
      await expect(sp.getByTestId('command-menu')).toBeVisible();
      const command = await motionOf(sp, '#command-menu', '[role="option"]');
      expect(command.transitionProperty).toContain('opacity');
      expect(command.hittable).toBe(true);
      await sp.keyboard.press('Escape');
      await expect(sp.getByTestId('command-menu')).toBeHidden();
      await expect(ui.composerInput).toBeFocused();

      // A modal dialog and its backdrop get the same fade.
      const dialog = await sp.evaluate(() => {
        const d = document.createElement('dialog');
        d.textContent = 'probe';
        document.getElementById('app')?.appendChild(d);
        d.showModal();
        const style = getComputedStyle(d);
        const backdrop = getComputedStyle(d, '::backdrop');
        const out = { property: style.transitionProperty, backdrop: backdrop.transitionProperty };
        d.close();
        d.remove();
        return out;
      });
      expect(dialog.property).toContain('opacity');
      expect(dialog.backdrop).toContain('opacity');

      // History: the drawer fades in over the chat and its controls take clicks at once; closing fades the chat in.
      await sp.getByTestId('history-btn').click();
      await expect(sp.locator('#history-drawer')).toBeVisible();
      const historyIn = await viewFade(sp, '#history-drawer', '[data-testid="activity-tab-tasks"]');
      expect(historyIn.fade).toEqual({ duration: 180, from: '0', to: '1' });
      expect(historyIn.hittable).toBe(true);
      expect(await sp.evaluate(() => document.getElementById('conversation-list'))).toBeNull();
      // What moves up behind the fading drawer stays hidden until the drawer is opaque, then comes back.
      expect(await sp.evaluate(() => getComputedStyle(document.getElementById('composer-dock') as HTMLElement).visibility)).toBe('hidden');
      await expect(sp.locator('#composer-dock')).toHaveCSS('visibility', 'visible');
      await sp.getByTestId('activity-tab-tasks').click({ timeout: 1_000 });
      await sp.keyboard.press('Escape');
      await expect(sp.locator('#history-drawer')).toBeHidden();
      const chatIn = await viewFade(sp, '#app', '[data-testid="history-btn"]');
      expect(chatIn.fade).toEqual({ duration: 180, from: '0', to: '1' });
      expect(chatIn.hittable).toBe(true);
      await expect(sp.getByTestId('history-btn')).toBeFocused();

      // Closing History before its fade finishes (here: a fade that never does) still brings the panel back.
      await sp.getByTestId('history-btn').click();
      await sp.evaluate(() => {
        for (const anim of document.getElementById('history-drawer')?.getAnimations() ?? []) anim.pause();
      });
      await sp.keyboard.press('Escape');
      await expect(sp.locator('#history-drawer')).toBeHidden();
      await expect(sp.locator('#composer-dock')).toHaveCSS('visibility', 'visible');
      await expect(sp.getByTestId('settings-btn')).toBeVisible();

      // Embedded settings drawer.
      await sp.getByTestId('settings-btn').click();
      await expect(sp.locator('#settings-drawer .wk-settings-iframe')).toBeAttached();
      const settingsIn = await viewFade(sp, '#settings-drawer', '#settings-drawer .wk-drawer-header button');
      expect(settingsIn.fade).toEqual({ duration: 180, from: '0', to: '1' });
      expect(settingsIn.hittable).toBe(true);
      await sp.locator('#settings-drawer').getByRole('button', { name: 'Back' }).click({ timeout: 1_000 });
      await expect(sp.locator('#settings-drawer')).toBeHidden();
      await expect(sp.getByTestId('settings-btn')).toBeFocused();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F37-02: with Reduce Motion menus and views fade (opacity only, no scale) and stay usable at once', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId, { viewport: { width: 360, height: 760 } });
      await sp.emulateMedia({ reducedMotion: 'reduce' });
      const ui = sidepanelLocators(sp);

      await sp.getByTestId('overflow-menu-btn').click();
      const overflow = await motionOf(sp, '#overflow-menu', 'button');
      expect(overflow.transitionProperty).toContain('opacity');
      expect(overflow.transitionProperty).not.toContain('scale');
      expect(overflow.transitionDuration.split(', ')[0]).toBe('0.12s');
      expect(overflow.hittable).toBe(true);
      await sp.keyboard.press('Escape');
      await expect(sp.locator('#overflow-menu')).toBeHidden();

      await ui.composerInput.click();
      await sp.keyboard.type('/');
      await expect(sp.getByTestId('command-menu')).toBeVisible();
      const command = await motionOf(sp, '#command-menu');
      expect(command.transitionProperty).toContain('opacity');
      expect(command.transitionProperty).not.toContain('scale');
      await sp.keyboard.press('Escape');

      await sp.getByTestId('history-btn').click();
      await expect(sp.locator('#history-drawer')).toBeVisible();
      const historyIn = await viewFade(sp, '#history-drawer', '[data-testid="activity-tab-tasks"]');
      expect(historyIn.fade).toEqual({ duration: 150, from: '0', to: '1' });
      expect(historyIn.hittable).toBe(true);
      await sp.keyboard.press('Escape');
      await expect(sp.locator('#history-drawer')).toBeHidden();
      expect((await viewFade(sp, '#app', '[data-testid="history-btn"]')).fade).toEqual({ duration: 150, from: '0', to: '1' });
      await expect(sp.getByTestId('history-btn')).toBeFocused();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
  test('T1-F37-03: with Reduce Motion the working Gold Ring stands still while new results still fade in', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await sp.emulateMedia({ reducedMotion: 'reduce' });
      suite.ai.enqueueTurn({ chunkDelayMs: 600, textChunks: ['Working ', 'slowly ', 'for ', 'motion ', 'check.'] });
      await askInSidePanel(sp, 'Stream slowly');
      await expect(goldRingLocator(sp, 'working')).toBeVisible();
      const ring = await sp.evaluate(() => {
        const arc = document.querySelector('[data-testid="gold-ring"] .wk-ring-arc, .wk-ring-arc');
        return arc ? { name: getComputedStyle(arc).animationName, anims: arc.getAnimations().length } : null;
      });
      expect(ring).toEqual({ name: 'none', anims: 0 });
      expect(await keyframeProperties(sp, 'wk-enter')).toEqual(['opacity']);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
