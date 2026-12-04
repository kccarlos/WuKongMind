import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  type SwResponse,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  getExtensionOnlyErrors,
  getToolMessageByCallId,
  putIdbRecord,
  readIdbStore,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import { DESIGN_MOTION, DESIGN_TOKENS, TEST_IDS, goldRingLocator, settingsLocators, sidepanelLocators } from '../helpers/selectors';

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

test.describe('F1 — Boundary & Security: MV3 Manifest, Option A Permissions & Extension Lifecycle', () => {
  test('T2-F01-01: Restricted browser URLs (chrome://, about:blank, Chrome Web Store) are refused cleanly by page tools and navigate without crashes', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      hostResolverRules: ['MAP chromewebstore.google.com 127.0.0.1']
    });
    try {
      await seedConfiguredAgent(harness, suite);

      const blankTab = await harness.openTargetTab('about:blank');
      const chromeTab = await harness.openTargetTab('chrome://version');
      const cwsUrl = 'https://chromewebstore.google.com/detail/mock/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const sw = await harness.getServiceWorker();
      const cwsTabId = await sw.evaluate(async url => {
        const created = await chrome.tabs.create({ url, active: false });
        return created.id ?? null;
      }, cwsUrl);
      expect(typeof cwsTabId).toBe('number');
      await expect
        .poll(async () =>
          sw.evaluate(async id => {
            const t = await chrome.tabs.get(id);
            return t.url ?? t.pendingUrl ?? '';
          }, cwsTabId as number)
        )
        .toContain('chromewebstore.google.com');

      // 1. Side Panel mounts cleanly on chrome://version without extension crashes
      const spChrome = await harness.openSidePanel(chromeTab.tabId);
      await expect(sidepanelLocators(spChrome).root).toBeVisible();
      await expect(sidepanelLocators(spChrome).composerInput).toBeVisible();

      // 2. read_page on about:blank returns structured restriction / empty refusal without hanging
      const spBlank = await harness.openSidePanel(blankTab.tabId);
      await expect(sidepanelLocators(spBlank).root).toBeVisible();
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f01-blank-read', name: 'read_page', arguments: { mode: 'structure' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Cannot read restricted blank page.'] });
      await askAndWaitForDone(spBlank, 'Read about:blank');
      const blankToolMsg = getToolMessageByCallId(suite.ai.requests.at(-1)?.json, 'tc-f01-blank-read');
      expect(blankToolMsg).toBeDefined();
      expect(blankToolMsg ?? '').toMatch(/restricted|cannot|unavailable|about:blank|permission|empty|refused/i);

      // 3. read_page on Chrome Web Store URL is refused cleanly
      const spCws = await harness.openSidePanel(cwsTabId as number);
      await expect(sidepanelLocators(spCws).root).toBeVisible();
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f01-cws-read', name: 'read_page', arguments: { mode: 'structure' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Chrome Web Store pages cannot be scripted.'] });
      await askAndWaitForDone(spCws, 'Read Chrome Web Store');
      const cwsToolMsg = getToolMessageByCallId(suite.ai.requests.at(-1)?.json, 'tc-f01-cws-read');
      expect(cwsToolMsg).toBeDefined();
      expect(cwsToolMsg ?? '').toMatch(/restricted|cannot|chrome web store|blocked|permission|refused|not allowed/i);

      // 4. navigate to chrome://settings and javascript:alert(1) on /article is refused
      const articleUrl = suite.web.url('/article');
      const articleTab = await harness.openTargetTab(articleUrl, { waitUntil: 'load' });
      const spArticle = await harness.openSidePanel(articleTab.tabId);
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f01-nav-chrome', name: 'navigate', arguments: { url: 'chrome://settings' } },
          { id: 'tc-f01-nav-js', name: 'navigate', arguments: { url: 'javascript:alert(1)' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Refused restricted navigation targets.'] });
      await askAndWaitForDone(spArticle, 'Try restricted navigations');

      const navChromeMsg = getToolMessageByCallId(suite.ai.requests.at(-1)?.json, 'tc-f01-nav-chrome');
      const navJsMsg = getToolMessageByCallId(suite.ai.requests.at(-1)?.json, 'tc-f01-nav-js');
      expect(navChromeMsg).toBeDefined();
      expect(navJsMsg).toBeDefined();
      expect(navChromeMsg ?? '').toMatch(/refused|restricted|only http|scheme|not allowed|invalid/i);
      expect(navJsMsg ?? '').toMatch(/refused|restricted|only http|scheme|not allowed|invalid/i);
      expect(articleTab.page.url()).toBe(articleUrl);

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T2-F01-02: Missing optional host permission degrades gracefully without unhandled crashes or silent permission acquisition', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      hostResolverRules: ['MAP ungranted-site.test 127.0.0.1']
    });
    try {
      await seedConfiguredAgent(harness, suite);
      const sw = await harness.getServiceWorker();

      const hasBefore = await sw.evaluate(() => chrome.permissions.contains({ origins: ['http://ungranted-site.test/*'] }));
      expect(hasBefore).toBe(false);

      const ungrantedUrl = `http://ungranted-site.test:${suite.web.port}/article`;
      const tab = await harness.openTargetTab(ungrantedUrl, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f01-ungranted-read', name: 'read_page', arguments: { mode: 'structure' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Site access permission is required before reading this page.'] });

      await askInSidePanel(sp, 'Read this ungranted page');
      await expect(goldRingLocator(sp, 'working')).toBeHidden({ timeout: 20_000 });

      const finalState = await sidepanelLocators(sp).goldRing.getAttribute('data-state');
      expect(['done', 'failed', 'needsYou']).toContain(finalState);

      if (suite.ai.requests.length >= 2) {
        const ungrantedMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f01-ungranted-read');
        expect(ungrantedMsg).toBeDefined();
        expect(ungrantedMsg ?? '').toMatch(/permission|access|grant|denied|restricted|cannot/i);
        expect(ungrantedMsg ?? '').not.toContain('multi-screen traversal deterministically');
      } else {
        await expect(sidepanelLocators(sp).root).toContainText(/permission|access|grant|allow/i);
      }

      const hasAfter = await sw.evaluate(() => chrome.permissions.contains({ origins: ['http://ungranted-site.test/*'] }));
      expect(hasAfter).toBe(false);
      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T2-F01-02b: Missing site access owns the panel with one gold "Allow access to <host>" button instead of a banner; granting shows the page card', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      hostResolverRules: ['MAP ungranted-site.test 127.0.0.1']
    });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(`http://ungranted-site.test:${suite.web.port}/article`, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      const state = sp.getByTestId('host-access-state');
      await expect(state).toBeVisible();
      await expect(state).toContainText('ungranted-site.test');
      await expect(state).toContainText('Only this site. You can remove access anytime in Settings.');
      await expect(state.locator('ol > li')).toHaveCount(3);
      const allowBtn = state.getByRole('button', { name: 'Allow access to ungranted-site.test' });
      await expect(allowBtn).toBeVisible();
      await expect(allowBtn).toHaveClass(/wk-btn-primary/);
      await expect(state.getByRole('button')).toHaveCount(1);
      await expect(sp.locator('#notices-slot [data-notice]')).toHaveCount(0);
      await expect(ui.pageCard).toBeHidden();
      await expect(sp.locator('#empty-state')).toBeHidden();
      await expect(ui.composerInput).toBeVisible();

      // shortcut: headless Chromium cannot answer the native permission prompt, so the panel's
      // chrome.permissions is stubbed to grant; the real request call is covered by unit tests.
      await sp.evaluate(() => {
        const perms = chrome.permissions as unknown as Record<string, unknown>;
        perms.request = async () => true;
        perms.contains = async () => true;
      });
      await allowBtn.click();
      await expect(state).toBeHidden();
      await expect(ui.pageCard).toBeVisible();
      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T2-F01-03: Invalid/unknown SW message actions and prototype-pollution keys (__proto__, constructor, prototype, toString) are rejected safely', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const settings = await harness.openSettings();

      const results = await settings.evaluate(async () => {
        const payloads: unknown[] = [
          { action: '__proto__' },
          { action: 'constructor' },
          { action: 'prototype' },
          { action: 'toString' },
          { action: 'valueOf' },
          { action: 'unknown_action_999' },
          null,
          '',
          42
        ];

        const responses: Array<{ input: string; response: unknown }> = [];
        for (const payload of payloads) {
          const response = await chrome.runtime.sendMessage(payload).catch(() => undefined);
          responses.push({ input: JSON.stringify(payload), response });
        }

        const protoPayload = JSON.parse('{"action":"ping","payload":{"__proto__":{"wkSwPolluted":true}}}') as unknown;
        const protoPing = await chrome.runtime.sendMessage(protoPayload);
        const cleanPing = await chrome.runtime.sendMessage({ action: 'ping' });

        return { responses, protoPing, cleanPing };
      });

      for (const entry of results.responses) {
        const resp = entry.response as { success?: boolean } | undefined;
        expect(resp?.success, `Invalid action ${entry.input} must not succeed`).not.toBe(true);
      }

      const protoResp = results.protoPing as { success?: boolean; data?: Record<string, unknown> } | undefined;
      expect(typeof protoResp?.success).toBe('boolean');
      expect(Object.hasOwn(protoResp ?? {}, 'wkSwPolluted')).toBe(false);
      expect('wkSwPolluted' in (protoResp ?? {})).toBe(false);
      if (protoResp?.success) {
        expect(protoResp.data).toEqual(
          expect.objectContaining({
            ready: true,
            extensionId: harness.extensionId
          })
        );
      }

      const sw = await harness.getServiceWorker();
      const pollutedInSw = await sw.evaluate(() => 'wkSwPolluted' in {});
      expect(pollutedInSw).toBe(false);

      expect(results.cleanPing).toEqual({
        success: true,
        data: expect.objectContaining({
          ready: true,
          extensionId: harness.extensionId
        })
      });

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F01-04: Invalid ?tabId=notanumber, negative ?tabId=-5, and closed/stale ?tabId=<closed> query params degrade cleanly in Side Panel', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const closedTabId = tab.tabId;
      await tab.page.close();

      const spNaN = await harness.openSidePanel(undefined, { query: { tabId: 'notanumber' } });
      await expect(sidepanelLocators(spNaN).root).toBeVisible();
      await expect(sidepanelLocators(spNaN).composerInput).toBeVisible();

      const spNeg = await harness.openSidePanel(undefined, { query: { tabId: '-5' } });
      await expect(sidepanelLocators(spNeg).root).toBeVisible();
      await expect(sidepanelLocators(spNeg).composerInput).toBeVisible();

      const spClosed = await harness.openSidePanel(closedTabId);
      const ui = sidepanelLocators(spClosed);
      await expect(ui.root).toBeVisible();
      await expect(ui.composerInput).toBeVisible();

      if (await ui.thisPageBtn.isVisible().catch(() => false)) {
        await ui.thisPageBtn.click();
      }

      suite.ai.enqueueTurn({ textChunks: ['Handled without closed tab.'] });
      await askInSidePanel(spClosed, 'Say hello without a target tab');
      await expect(goldRingLocator(spClosed, 'working')).toBeHidden({ timeout: 20_000 });

      const ping = await harness.sendMessage<SwResponse<{ ready: boolean }>>('ping', undefined, spClosed);
      expect(ping.success).toBe(true);
      expect(ping.data?.ready).toBe(true);
      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T2-F01-05: Chrome 138+ Allow User Scripts OFF is cleanly detected, shows non-link chrome://extensions guidance, and preserves non-userscript Agent tools', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true, enableUserScripts: false });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const checkRes = await harness.sendMessage<SwResponse<{ available: boolean }>>('checkUserScripts', undefined, sp);
      expect(checkRes).toEqual({ success: true, data: { available: false } });

      const settings = await harness.openSettings({ section: 'scripts' });
      await expect(settingsLocators(settings).root).toContainText(/Allow User Scripts/i);
      await expect(settingsLocators(settings).root).toContainText(`chrome://extensions/?id=${harness.extensionId}`);
      const brokenChromeLinks = await settings.locator('a[href^="chrome://"]').count();
      expect(brokenChromeLinks).toBe(0);

      // No permanent user-scripts banner in the panel on a normal page; the raw ID is never shown there.
      await expect(sp.locator('[data-notice="user-scripts"]')).toHaveCount(0);
      await expect(sidepanelLocators(sp).root).not.toContainText(harness.extensionId);
      expect(await sp.locator('.wk-extensions-url').count()).toBe(0);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f01-read-ok', name: 'read_page', arguments: { mode: 'structure' } }]
      });
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f01-runjs-off', name: 'run_js', arguments: { environment: 'isolated', code: 'return 1;' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Read page worked; run_js needs Allow User Scripts.'] });

      await askAndWaitForDone(sp, 'Read page then run a script');

      const afterReadMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f01-read-ok');
      expect(afterReadMsg).toBeDefined();
      expect(afterReadMsg ?? '').toContain('Designing Reliable Local-First Browser Extensions');

      const afterRunJsMsg = getToolMessageByCallId(suite.ai.requests[2]?.json, 'tc-f01-runjs-off');
      expect(afterRunJsMsg).toBeDefined();
      expect(afterRunJsMsg ?? '').toMatch(/Allow User Scripts/i);

      await expect(sidepanelLocators(sp).conversationList).toContainText('Read page worked; run_js needs Allow User Scripts.');
      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });
  test('T2-F01-05b: With Allow User Scripts OFF the notice appears only in script flows (failed save, review sheet) with "Open extension details" and no extension ID', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true, enableUserScripts: false });
    try {
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: false, browserScriptsEnabled: true }
      });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);
      await expect(ui.pageCard).toBeVisible();
      await expect(sp.locator('[data-notice="user-scripts"]')).toHaveCount(0);

      // 1. The Agent tries to save a site script: the failed step carries the notice inline.
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f01-us-save',
            name: 'script_save',
            arguments: {
              name: 'Off Switch Probe',
              match_rules: [`${suite.web.origin}/article*`],
              injection_time: 'document-end',
              environment: 'isolated',
              js: "document.body.dataset.wkProbe = '1';"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Probe handled.'] });
      await askAndWaitForDone(sp, 'Save a probe script');
      const inlineNotice = ui.conversationList.locator('[data-notice="user-scripts"]');
      await expect(inlineNotice).toHaveCount(1);
      await expect(inlineNotice).toContainText(/Allow User Scripts/i);
      await expect(inlineNotice.getByRole('button', { name: 'Open extension details' })).toBeVisible();
      await expect(ui.root).not.toContainText(harness.extensionId);
      await expect(ui.root).not.toContainText('chrome://extensions');

      // 2. Reviewing a script to add shows the same notice inside the sheet, and its button opens the details page.
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f01-us-nav', name: 'navigate', arguments: { url: suite.web.url('/scripts/demo-update.user.js') } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Opened review sheet.'] });
      await askInSidePanel(sp, 'Open the demo userscript');
      await expect(ui.scriptReviewSheet).toBeVisible({ timeout: 15_000 });
      const sheetNotice = ui.scriptReviewSheet.locator('[data-notice="user-scripts"]');
      await expect(sheetNotice).toBeVisible();
      await expect(ui.scriptReviewSheet).not.toContainText(harness.extensionId);
      await expect(ui.scriptReviewSheet).not.toContainText('chrome://extensions');

      const pagePromise = harness.context.waitForEvent('page');
      await sheetNotice.getByRole('button', { name: 'Open extension details' }).click();
      const detailsPage = await pagePromise;
      await expect.poll(() => detailsPage.url()).toBe(`chrome://extensions/?id=${harness.extensionId}`);
      await detailsPage.close();
      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F2 — Boundary & Security: WukongMind Design System & Visual Assets', () => {
  test('T2-F02-01: Zero pure white (#ffffff) or pure black (#000000) on ground, surface, or surface-raised across all 4 surfaces in light and dark themes', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const surfaces = [
        () => harness.openSidePanel(undefined, { theme: 'light' }),
        () => harness.openSettings({ theme: 'light' }),
        () => harness.openSettings({ embedded: true, theme: 'light' }),
        () => harness.openOnboarding({ reuseAutoOpened: false, theme: 'light' }),
        () => harness.openMicPermission()
      ];

      for (const theme of ['light', 'dark'] as const) {
        const expected = DESIGN_TOKENS[theme];
        for (const opener of surfaces) {
          const page = await opener();
          await page.emulateMedia({ colorScheme: theme });
          await page.evaluate(activeTheme => {
            document.documentElement.dataset.theme = activeTheme;
          }, theme);

          const audit = await page.evaluate(() => {
            const rootStyles = getComputedStyle(document.documentElement);
            const bodyStyles = getComputedStyle(document.body);
            const badContainers: string[] = [];
            for (const el of document.querySelectorAll('html, body, main, header, nav, section, [popover], dialog')) {
              const bg = getComputedStyle(el).backgroundColor;
              if (bg === 'rgb(255, 255, 255)' || bg === 'rgb(0, 0, 0)') {
                badContainers.push(`${el.tagName.toLowerCase()}:${bg}`);
              }
            }
            return {
              ground: rootStyles.getPropertyValue('--ground').trim().toLowerCase(),
              surface: rootStyles.getPropertyValue('--surface').trim().toLowerCase(),
              surfaceRaised: rootStyles.getPropertyValue('--surface-raised').trim().toLowerCase(),
              onGold: rootStyles.getPropertyValue('--on-gold').trim().toLowerCase(),
              bodyBg: bodyStyles.backgroundColor,
              badContainers
            };
          });

          expect(audit.ground).toBe(expected.groundHex);
          expect(audit.surface).toBe(expected.surfaceHex);
          expect(audit.surfaceRaised).toBe(expected.surfaceRaisedHex);
          expect(audit.onGold).toBe(expected.onGoldHex);
          expect(audit.onGold).not.toBe('#ffffff');
          expect(audit.bodyBg).toBe(expected.groundRgb);
          expect(audit.badContainers).toEqual([]);
          await page.close();
        }
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F02-02: Zero CSS gradients and zero pico.min.css under dark theme and prefers-contrast: more while hairline upgrades to border-strong', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const pages = [await harness.openSidePanel(), await harness.openSettings(), await harness.openOnboarding({ reuseAutoOpened: false })];

      for (const scheme of ['dark', 'light'] as const) {
        const expectedBorderStrong = scheme === 'dark' ? '#7d7567' : '#8c8375';
        for (const page of pages) {
          await page.emulateMedia({ colorScheme: scheme, contrast: 'more' });
          const audit = await page.evaluate(() => {
            const rootStyles = getComputedStyle(document.documentElement);
            const gradientRules: string[] = [];
            const walkRules = (rules: CSSRuleList): void => {
              for (const rule of Array.from(rules)) {
                if (/(?:linear|radial|conic)-gradient/i.test(rule.cssText)) {
                  gradientRules.push(rule.cssText.slice(0, 120));
                }
                if ('cssRules' in rule && (rule as CSSGroupingRule).cssRules) {
                  walkRules((rule as CSSGroupingRule).cssRules);
                }
              }
            };

            const picoSheets: string[] = [];
            for (const sheet of Array.from(document.styleSheets)) {
              if (sheet.href && /pico/i.test(sheet.href)) {
                picoSheets.push(sheet.href);
              }
              try {
                walkRules(sheet.cssRules);
              } catch {
                // Ignore cross-origin sheets if any.
              }
            }

            const gradientElements: string[] = [];
            for (const el of Array.from(document.querySelectorAll('*'))) {
              const bgImg = getComputedStyle(el).backgroundImage;
              if (bgImg && /(?:linear|radial|conic)-gradient/i.test(bgImg)) {
                gradientElements.push(`${el.tagName}:${bgImg}`);
              }
            }

            return {
              hairline: rootStyles.getPropertyValue('--hairline').trim().toLowerCase(),
              borderStrong: rootStyles.getPropertyValue('--border-strong').trim().toLowerCase(),
              gradientRules,
              gradientElements,
              picoSheets
            };
          });

          expect(audit.gradientRules).toEqual([]);
          expect(audit.gradientElements).toEqual([]);
          expect(audit.picoSheets).toEqual([]);
          expect(audit.hairline).toBe(audit.borderStrong);
          expect(audit.hairline).toBe(expectedBorderStrong);
        }
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F02-03: prefers-reduced-motion: reduce clamps motion tokens to 150ms and disables ring animations and long transitions', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const sp = await harness.openSidePanel(undefined, { theme: 'light' });
      const settings = await harness.openSettings({ theme: 'light' });

      await sp.evaluate(ringTestId => {
        const ring = document.querySelector(`[data-testid="${ringTestId}"]`);
        if (ring) {
          ring.setAttribute('data-state', 'working');
        }
      }, TEST_IDS.goldRing);

      for (const page of [sp, settings]) {
        await page.emulateMedia({ reducedMotion: 'reduce' });
        const motionAudit = await page.evaluate(ringTestId => {
          const rootStyles = getComputedStyle(document.documentElement);
          const parseDurationMs = (raw: string): number => {
            const parts = raw.split(',').map(p => p.trim());
            let maxMs = 0;
            for (const part of parts) {
              if (part.endsWith('ms')) {
                maxMs = Math.max(maxMs, Number.parseFloat(part));
              } else if (part.endsWith('s')) {
                maxMs = Math.max(maxMs, Number.parseFloat(part) * 1000);
              }
            }
            return Number.isNaN(maxMs) ? 0 : maxMs;
          };

          const ringNodes = document.querySelectorAll(`[data-testid="${ringTestId}"], .wk-ring, .wk-ring-arc, .wk-ring-glyph`);
          const activeRingAnimations: string[] = [];
          for (const node of Array.from(ringNodes)) {
            const st = getComputedStyle(node);
            if (st.animationName !== 'none' && parseDurationMs(st.animationDuration) > 0) {
              activeRingAnimations.push(`${node.className || node.tagName}:${st.animationName}:${st.animationDuration}`);
            }
          }

          const longTransitions: string[] = [];
          for (const el of Array.from(document.querySelectorAll('*'))) {
            const st = getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden') {
              continue;
            }
            const ms = parseDurationMs(st.transitionDuration);
            if (ms > 250) {
              longTransitions.push(`${el.tagName}:${st.transitionDuration}`);
            }
          }

          return {
            motionQuick: rootStyles.getPropertyValue('--motion-quick').trim(),
            motionSmooth: rootStyles.getPropertyValue('--motion-smooth').trim(),
            activeRingAnimations,
            longTransitions
          };
        }, TEST_IDS.goldRing);

        expect(motionAudit.motionQuick).toBe(DESIGN_MOTION.fadeReduced);
        expect(motionAudit.motionSmooth).toBe(DESIGN_MOTION.fadeReduced);
        expect(motionAudit.activeRingAnimations).toEqual([]);
        expect(motionAudit.longTransitions).toEqual([]);
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F02-04: Cinnabar danger color is strictly confined to stop, delete, error, and risk controls and never appears on non-danger buttons or badges', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId, { theme: 'light' });

      suite.ai.enqueueTurn({ textChunks: ['Completed normally with zero errors.'] });
      await askAndWaitForDone(sp, 'Check this article');

      const ui = sidepanelLocators(sp);
      if (await ui.thisPageBtn.isVisible().catch(() => false)) {
        await ui.thisPageBtn.click();
      }

      const settingsLight = await harness.openSettings({ theme: 'light' });
      const settingsDark = await harness.openSettings({ theme: 'dark' });

      const cinnabarColors = [DESIGN_TOKENS.light.cinnabarRgb, DESIGN_TOKENS.dark.cinnabarRgb];
      const dangerPattern = /stop|delete|remove|clear|reset|error|danger|fail|risk|revoke|decline|cinnabar/i;

      for (const page of [sp, settingsLight, settingsDark]) {
        const audit = await page.evaluate(
          ({ forbiddenColors, dangerRegexSource }) => {
            const dangerRe = new RegExp(dangerRegexSource, 'i');
            const violations: string[] = [];
            const candidates = document.querySelectorAll(
              'button, [role="button"], [data-seal], .wk-seal, [data-testid="suggestion-row"] *, [data-testid="composer-send"], [data-testid="save-settings-btn"], [data-testid="this-page-btn"], [data-testid="settings-btn"], [data-testid="history-btn"]'
            );

            for (const el of Array.from(candidates)) {
              const st = getComputedStyle(el);
              if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') {
                continue;
              }
              const meta = [
                el.textContent ?? '',
                el.getAttribute('aria-label') ?? '',
                el.getAttribute('title') ?? '',
                el.getAttribute('class') ?? '',
                el.getAttribute('data-testid') ?? '',
                el.getAttribute('data-state') ?? '',
                el.getAttribute('data-tone') ?? ''
              ].join(' ');
              if (dangerRe.test(meta)) {
                continue;
              }

              for (const prop of [st.backgroundColor, st.color, st.borderColor]) {
                if (forbiddenColors.includes(prop)) {
                  violations.push(`${el.tagName}[${meta.trim().slice(0, 40)}]=${prop}`);
                }
              }
            }

            const hasSparkle = (document.body.textContent ?? '').includes('✨');
            return { violations, hasSparkle };
          },
          { forbiddenColors: cinnabarColors, dangerRegexSource: dangerPattern.source }
        );

        expect(audit.violations).toEqual([]);
        expect(audit.hasSparkle).toBe(false);
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F02-05: Invalid ?theme query parameter and unknown Gold Ring state degrade gracefully without breaking tokens or injecting markup', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const badThemes = ['neon-invalid', '<img src=x onerror=window.__wkThemeXss=1>', ''];

      for (const badTheme of badThemes) {
        const sp = await harness.openSidePanel(undefined, { query: { theme: badTheme } });
        const settings = await harness.openSettings();
        await settings.goto(harness.urlFor('src/settings/settings.html', { theme: badTheme }), {
          waitUntil: 'domcontentloaded'
        });

        for (const page of [sp, settings]) {
          const check = await page.evaluate(() => {
            const xssFlag = (window as unknown as { __wkThemeXss?: unknown }).__wkThemeXss;
            const themeAttr = document.documentElement.dataset.theme;
            const bodyBg = getComputedStyle(document.body).backgroundColor;
            const injectedImgCount = document.querySelectorAll('img[src="x"]').length;
            return { xssFlag, themeAttr, bodyBg, injectedImgCount };
          });

          expect(check.xssFlag).toBeUndefined();
          expect(check.injectedImgCount).toBe(0);
          expect(check.themeAttr === undefined || check.themeAttr === 'light' || check.themeAttr === 'dark').toBe(true);
          expect([DESIGN_TOKENS.light.groundRgb, DESIGN_TOKENS.dark.groundRgb]).toContain(check.bodyBg);
        }

        const ringCheck = await sp.evaluate(ringTestId => {
          const ring = document.querySelector(`[data-testid="${ringTestId}"]`);
          if (ring) {
            ring.setAttribute('data-state', 'bogus_unknown');
          }
          const rootStyles = getComputedStyle(document.documentElement);
          return {
            gold: rootStyles.getPropertyValue('--gold').trim(),
            goldInk: rootStyles.getPropertyValue('--gold-ink').trim(),
            hasRing: Boolean(ring)
          };
        }, TEST_IDS.goldRing);

        expect(ringCheck.hasRing).toBe(true);
        expect(ringCheck.gold).toMatch(/^#[0-9a-f]{6}$/i);
        expect(ringCheck.goldInk).toMatch(/^#[0-9a-f]{6}$/i);

        await sp.close();
        await settings.close();
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F3 — Boundary & Security: Storage Tiers, chrome.storage.sync & JSON Backup', () => {
  test('T2-F03-01: Oversized (>8KB) chrome.storage.sync payload is rejected by quota guard without corrupting existing synced preferences', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    let tempDir: string | null = null;
    try {
      tempDir = mkdtempSync(join(tmpdir(), 'wk-t2-f03-01-'));
      await harness.seedStorage({
        sync: {
          wk_sync_general: {
            locale: 'en',
            theme: 'dark',
            developerMode: true,
            termsVersionAccepted: 1,
            readingLanguage: '',
            systemPrompt: ''
          },
          wk_sync_safety: {
            agentConfirmBeforeWrites: false
          }
        }
      });

      const oversizedFile = join(tempDir, 'oversized-sync.json');
      writeFileSync(
        oversizedFile,
        JSON.stringify({
          schemaVersion: 1,
          exportedAt: '2026-06-01T00:00:00.000Z',
          sync: {
            wk_sync_general: {
              locale: 'zh-CN',
              theme: 'light',
              developerMode: false,
              termsVersionAccepted: 1,
              readingLanguage: '',
              systemPrompt: 'x'.repeat(10_000)
            }
          },
          stores: {}
        }),
        'utf8'
      );

      const settings = await harness.openSettings({ section: 'sync-export' });
      await settingsLocators(settings).importJsonInput.setInputFiles(oversizedFile);

      await expect(settingsLocators(settings).root).toContainText(/quota|size|too large|exceed|bytes|invalid|failed|error/i);

      const syncAfter = await harness.readStorage<{
        wk_sync_general?: { theme?: string; developerMode?: boolean };
        wk_sync_safety?: { agentConfirmBeforeWrites?: boolean };
      }>('sync', null);

      expect(syncAfter.wk_sync_general?.developerMode).toBe(true);
      expect(syncAfter.wk_sync_general?.theme).toBe('dark');
      expect(syncAfter.wk_sync_safety?.agentConfirmBeforeWrites).toBe(false);

      for (const [key, value] of Object.entries(syncAfter)) {
        const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8') + Buffer.byteLength(key, 'utf8');
        expect(bytes, `sync key ${key} must remain < 8192 bytes`).toBeLessThan(8192);
      }

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      try {
        if (tempDir !== null) {
          rmSync(tempDir, { recursive: true, force: true });
        }
      } finally {
        await harness.close();
      }
    }
  });

  test('T2-F03-02: API keys are never written to chrome.storage.sync on Settings save or JSON backup import and local secrets are not silently overwritten', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    let tempDir: string | null = null;
    try {
      tempDir = mkdtempSync(join(tmpdir(), 'wk-t2-f03-02-'));
      const settings = await harness.openSettings();
      const ui = settingsLocators(settings);
      await ui.providerSelect.selectOption('openai');
      await ui.apiKeyInput.fill('sk-never-sync-settings-111');
      await ui.saveSettingsBtn.click();

      await expect
        .poll(async () => {
          const local = await harness.readStorage<{ wk_local_secrets?: { openai?: { apiKey?: string } } }>('local', 'wk_local_secrets');
          return local.wk_local_secrets?.openai?.apiKey;
        })
        .toBe('sk-never-sync-settings-111');

      const smuggleFile = join(tempDir, 'smuggle-secrets.json');
      writeFileSync(
        smuggleFile,
        JSON.stringify({
          schemaVersion: 1,
          exportedAt: '2026-06-01T00:00:00.000Z',
          sync: {
            wk_sync_general: {
              locale: 'en',
              theme: 'dark',
              developerMode: true,
              termsVersionAccepted: 1,
              apiKey: 'sk-smuggled-in-sync-222'
            }
          },
          local: {
            wk_local_secrets: {
              openai: { apiKey: 'sk-smuggled-local-333' }
            }
          },
          stores: {}
        }),
        'utf8'
      );

      await ui.importJsonInput.setInputFiles(smuggleFile);

      // Confirm the benign preference change was actually imported (proving the import executed)
      await expect
        .poll(async () => {
          const syncGeneral = await harness.readStorage<{ wk_sync_general?: { theme?: string; developerMode?: boolean } }>(
            'sync',
            'wk_sync_general'
          );
          return {
            theme: syncGeneral.wk_sync_general?.theme,
            developerMode: syncGeneral.wk_sync_general?.developerMode
          };
        })
        .toEqual({ theme: 'dark', developerMode: true });

      const localAfter = await harness.readStorage<{ wk_local_secrets?: { openai?: { apiKey?: string } } }>('local', 'wk_local_secrets');
      expect(localAfter.wk_local_secrets?.openai?.apiKey).toBe('sk-never-sync-settings-111');

      const syncJson = JSON.stringify(await harness.readStorage('sync', null));
      expect(syncJson).not.toContain('sk-never-sync-settings-111');
      expect(syncJson).not.toContain('sk-smuggled-in-sync-222');
      expect(syncJson).not.toContain('sk-smuggled-local-333');
      expect(syncJson).not.toContain('wk_local_secrets');

      assertNoHarnessErrors(harness);
    } finally {
      try {
        if (tempDir !== null) {
          rmSync(tempDir, { recursive: true, force: true });
        }
      } finally {
        await harness.close();
      }
    }
  });

  test('T2-F03-03: Corrupt, truncated, and non-object JSON backup files are rejected cleanly without wiping existing sync, local secrets, or IndexedDB data', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    let tempDir: string | null = null;
    try {
      tempDir = mkdtempSync(join(tmpdir(), 'wk-t2-f03-03-'));
      await harness.seedStorage({
        sync: {
          wk_sync_general: {
            locale: 'en',
            theme: 'light',
            developerMode: true,
            termsVersionAccepted: 1,
            readingLanguage: '',
            systemPrompt: ''
          },
          wk_sync_safety: {
            agentConfirmBeforeWrites: false
          }
        },
        local: {
          wk_local_secrets: {
            openai: { apiKey: 'sk-preserve-corrupt-999', baseUrl: `${suite.ai.origin}/v1` }
          }
        }
      });

      const settings = await harness.openSettings({ section: 'sync-export' });
      // Ensure IndexedDB schema is initialized before seeding durable workspace record.
      await harness.sendMessage('exportBackup', undefined, settings);
      await putIdbRecord(settings, 'workspaceFiles', {
        path: 'notes/keep.md',
        content: 'do not wipe',
        size: 11,
        updatedAt: 1750000000000
      });

      const badFiles = [
        { name: 'truncated.json', content: '{"schemaVersion":1,"sync":' },
        { name: 'array.json', content: '[1,2,3]' },
        { name: 'empty.json', content: '' }
      ];

      for (const bad of badFiles) {
        const filePath = join(tempDir, bad.name);
        writeFileSync(filePath, bad.content, 'utf8');
        await settingsLocators(settings).importJsonInput.setInputFiles(filePath);
        await expect(settingsLocators(settings).root).toContainText(/invalid|corrupt|json|error|failed|parse/i);
      }

      const syncAfter = await harness.readStorage<{
        wk_sync_general?: { developerMode?: boolean };
        wk_sync_safety?: { agentConfirmBeforeWrites?: boolean };
      }>('sync', null);
      const localAfter = await harness.readStorage<{ wk_local_secrets?: { openai?: { apiKey?: string } } }>('local', 'wk_local_secrets');
      const filesAfter = await readIdbStore<{ path?: string; content?: string }>(settings, 'workspaceFiles');

      expect(syncAfter.wk_sync_general?.developerMode).toBe(true);
      expect(syncAfter.wk_sync_safety?.agentConfirmBeforeWrites).toBe(false);
      expect(localAfter.wk_local_secrets?.openai?.apiKey).toBe('sk-preserve-corrupt-999');
      expect(filesAfter).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'notes/keep.md', content: 'do not wipe' })]));
      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      try {
        if (tempDir !== null) {
          rmSync(tempDir, { recursive: true, force: true });
        }
      } finally {
        await harness.close();
      }
    }
  });

  test('T2-F03-04: Prototype-pollution keys (__proto__, constructor, prototype) in imported backup JSON are stripped without polluting Object.prototype or storage', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    let tempDir: string | null = null;
    try {
      tempDir = mkdtempSync(join(tmpdir(), 'wk-t2-f03-04-'));
      const settings = await harness.openSettings({ section: 'sync-export' });
      const rawPollutingJson = `{
        "schemaVersion": 1,
        "exportedAt": "2026-06-01T00:00:00.000Z",
        "__proto__": { "wkPollutedRoot": true },
        "constructor": { "prototype": { "wkPollutedCtor": true } },
        "sync": {
          "wk_sync_general": {
            "locale": "en",
            "theme": "light",
            "developerMode": false,
            "termsVersionAccepted": 1,
            "__proto__": { "wkPollutedSync": true }
          }
        },
        "stores": {
          "workspaceFiles": [
            {
              "path": "notes/proto.md",
              "content": "clean",
              "size": 5,
              "updatedAt": 1750000000000,
              "__proto__": { "wkPollutedFile": true }
            }
          ]
        }
      }`;

      const protoFile = join(tempDir, 'proto-pollution.json');
      writeFileSync(protoFile, rawPollutingJson, 'utf8');
      await settingsLocators(settings).importJsonInput.setInputFiles(protoFile);

      // Confirm sanitized workspace file WAS imported cleanly before checking zero pollution
      await expect
        .poll(async () => {
          const files = await readIdbStore<{ path?: string; content?: string }>(settings, 'workspaceFiles');
          return files.find(f => f.path === 'notes/proto.md')?.content;
        })
        .toBe('clean');

      const pagePollution = await settings.evaluate(() => ({
        root: 'wkPollutedRoot' in {},
        ctor: 'wkPollutedCtor' in {},
        sync: 'wkPollutedSync' in {},
        file: 'wkPollutedFile' in {}
      }));
      expect(pagePollution).toEqual({ root: false, ctor: false, sync: false, file: false });

      const sw = await harness.getServiceWorker();
      const swPollution = await sw.evaluate(() => ({
        root: 'wkPollutedRoot' in {},
        ctor: 'wkPollutedCtor' in {},
        sync: 'wkPollutedSync' in {},
        file: 'wkPollutedFile' in {}
      }));
      expect(swPollution).toEqual({ root: false, ctor: false, sync: false, file: false });

      const hasForbiddenOwnKeys = (node: unknown): boolean => {
        if (!node || typeof node !== 'object') {
          return false;
        }
        if (Array.isArray(node)) {
          return node.some(item => hasForbiddenOwnKeys(item));
        }
        for (const key of Object.keys(node as Record<string, unknown>)) {
          if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
            return true;
          }
          if (hasForbiddenOwnKeys((node as Record<string, unknown>)[key])) {
            return true;
          }
        }
        return false;
      };

      const [syncAll, localAll, workspaceFiles] = await Promise.all([
        harness.readStorage('sync', null),
        harness.readStorage('local', null),
        readIdbStore(settings, 'workspaceFiles')
      ]);

      expect(hasForbiddenOwnKeys(syncAll)).toBe(false);
      expect(hasForbiddenOwnKeys(localAll)).toBe(false);
      expect(hasForbiddenOwnKeys(workspaceFiles)).toBe(false);
      assertNoHarnessErrors(harness);
    } finally {
      try {
        if (tempDir !== null) {
          rmSync(tempDir, { recursive: true, force: true });
        }
      } finally {
        await harness.close();
      }
    }
  });

  test('T2-F03-05: Unsupported backup schemaVersion (0, 999, missing) and disallowed ephemeral stores (auditLog, tasks) are rejected without mutating state', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    let tempDir: string | null = null;
    try {
      tempDir = mkdtempSync(join(tmpdir(), 'wk-t2-f03-05-'));
      await harness.seedStorage({
        sync: {
          wk_sync_general: {
            locale: 'zh-CN',
            theme: 'light',
            developerMode: true,
            termsVersionAccepted: 1,
            readingLanguage: '',
            systemPrompt: ''
          }
        }
      });

      const settings = await harness.openSettings({ section: 'sync-export' });
      const rejectedPayloads = [
        {
          name: 'schema-999.json',
          data: { schemaVersion: 999, exportedAt: '2026-06-01T00:00:00.000Z', sync: { wk_sync_general: { locale: 'en' } }, stores: {} }
        },
        {
          name: 'schema-0.json',
          data: { schemaVersion: 0, exportedAt: '2026-06-01T00:00:00.000Z', sync: { wk_sync_general: { locale: 'en' } }, stores: {} }
        },
        {
          name: 'disallowed-store.json',
          data: {
            schemaVersion: 1,
            exportedAt: '2026-06-01T00:00:00.000Z',
            sync: { wk_sync_general: { locale: 'en', developerMode: false } },
            stores: { auditLog: [{ id: 'injected', kind: 'task', timestamp: '2026-06-01T00:00:00.000Z' }] }
          }
        }
      ];

      for (const item of rejectedPayloads) {
        const filePath = join(tempDir, item.name);
        writeFileSync(filePath, JSON.stringify(item.data), 'utf8');
        await settingsLocators(settings).importJsonInput.setInputFiles(filePath);
        await expect(settingsLocators(settings).root).toContainText(/version|unsupported|store|invalid|rejected|error|failed/i);
      }

      const syncAfter = await harness.readStorage<{ wk_sync_general?: { locale?: string; developerMode?: boolean } }>(
        'sync',
        'wk_sync_general'
      );
      expect(syncAfter.wk_sync_general?.locale).toBe('zh-CN');
      expect(syncAfter.wk_sync_general?.developerMode).toBe(true);

      const auditRes = await harness.sendMessage<SwResponse<{ entries: Array<{ id?: string }> }>>('getAuditLog', { limit: 100 }, settings);
      expect(auditRes.success).toBe(true);
      expect((auditRes.data?.entries ?? []).some(entry => entry.id === 'injected')).toBe(false);
      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      try {
        if (tempDir !== null) {
          rmSync(tempDir, { recursive: true, force: true });
        }
      } finally {
        await harness.close();
      }
    }
  });
});
