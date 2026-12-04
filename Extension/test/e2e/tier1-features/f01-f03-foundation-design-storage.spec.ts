import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  EXPECTED_IDB_STORES,
  type SwResponse,
  approveConfirmationCard,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  inspectIdbSchema,
  readDownloadUtf8,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import {
  DESIGN_MOTION,
  DESIGN_RADII,
  DESIGN_TOKENS,
  EXTENSION_PAGE_PATHS,
  STATIC_ASSET_PATHS,
  goldRingLocator,
  onboardingLocators,
  settingsLocators,
  sidepanelLocators
} from '../helpers/selectors';

const REQUIRED_AI_HOST_PATTERNS = [
  'https://openrouter.ai/*',
  'https://api.openai.com/*',
  'https://api.anthropic.com/*',
  'https://generativelanguage.googleapis.com/*',
  'https://aiplatform.googleapis.com/*',
  'https://*-aiplatform.googleapis.com/*',
  'https://api.groq.com/*',
  'https://api.x.ai/*',
  'https://api.deepseek.com/*',
  'https://integrate.api.nvidia.com/*',
  'http://localhost/*',
  'http://127.0.0.1/*'
] as const;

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

test.describe('F1 — MV3 Manifest, Option A Permissions & Extension Lifecycle', () => {
  test('T1-F01-01: Chrome 138+ MV3 manifest enforces Option A required/optional permissions and AI/local host split', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const sw = await harness.getServiceWorker();
      const { manifest, granted } = await sw.evaluate(async () => ({
        manifest: chrome.runtime.getManifest(),
        granted: await chrome.permissions.getAll()
      }));

      expect(manifest.manifest_version).toBe(3);
      expect(manifest.minimum_chrome_version).toBe('138');
      expect(manifest.default_locale).toBe('en');
      expect(manifest.action).toBeDefined();
      expect(manifest.action?.default_popup).toBeUndefined();

      const manifestRecord = manifest as unknown as {
        side_panel?: { default_path?: string };
        options_ui?: { page?: string; open_in_tab?: boolean };
        optional_host_permissions?: string[];
      };
      expect(manifestRecord.side_panel?.default_path).toBe(EXTENSION_PAGE_PATHS.sidepanel);
      expect(manifestRecord.options_ui?.page).toBe(EXTENSION_PAGE_PATHS.settings);
      expect(manifestRecord.options_ui?.open_in_tab).toBe(true);

      const expectedPermissions = [
        'alarms',
        'contextMenus',
        'declarativeNetRequestWithHostAccess',
        'notifications',
        'scripting',
        'sidePanel',
        'storage',
        'tabs',
        'userScripts'
      ];
      expect([...(manifest.permissions ?? [])].sort()).toEqual(expectedPermissions);
      expect(manifest.permissions).not.toContain('cookies');
      expect(manifest.permissions).not.toContain('webRequest');
      expect(manifest.permissions).not.toContain('<all_urls>');

      const hostPerms = manifest.host_permissions ?? [];
      for (const pattern of REQUIRED_AI_HOST_PATTERNS) {
        expect(hostPerms).toContain(pattern);
      }
      expect(hostPerms).not.toContain('https://*/*');
      expect(hostPerms).not.toContain('http://*/*');
      expect(hostPerms).not.toContain('<all_urls>');

      expect(manifestRecord.optional_host_permissions).toEqual(expect.arrayContaining(['https://*/*', 'http://*/*']));
      expect(manifest.optional_permissions).toEqual(expect.arrayContaining(['cookies']));

      expect(granted.permissions ?? []).not.toContain('cookies');
      expect(granted.origins ?? []).not.toContain('https://*/*');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F01-02: Fresh install auto-opens onboarding, enables openPanelOnActionClick, and runs prototype-safe SW message router', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: false });
    try {
      const onboardingPage = await harness.waitForAutoOnboardingPage(5_000);
      expect(onboardingPage).not.toBeNull();
      if (!onboardingPage) {
        throw new Error('Expected auto-opened onboarding page on fresh install');
      }

      expect(onboardingPage.url().endsWith(`/${EXTENSION_PAGE_PATHS.onboarding}`)).toBe(true);
      await expect(onboardingLocators(onboardingPage).root).toBeVisible();

      const sw = await harness.getServiceWorker();
      const behavior = await sw.evaluate(() => chrome.sidePanel.getPanelBehavior());
      expect(behavior.openPanelOnActionClick).toBe(true);

      const pingBefore = await harness.sendMessage<SwResponse<{ ready: boolean; extensionId: string; version: string }>>(
        'ping',
        undefined,
        onboardingPage
      );
      expect(pingBefore.success).toBe(true);
      expect(pingBefore.data?.ready).toBe(true);
      expect(pingBefore.data?.extensionId).toBe(harness.extensionId);
      expect(typeof pingBefore.data?.version).toBe('string');

      const protoCheck = await onboardingPage.evaluate(async () => {
        const toStringRes = await chrome.runtime.sendMessage({ action: 'toString' }).catch(() => undefined);
        const protoRes = await chrome.runtime.sendMessage({ action: '__proto__' }).catch(() => undefined);
        const pingAfter = await chrome.runtime.sendMessage({ action: 'ping' });
        return { toStringRes, protoRes, pingAfter };
      });
      expect((protoCheck.toStringRes as { success?: boolean } | undefined)?.success).not.toBe(true);
      expect((protoCheck.protoRes as { success?: boolean } | undefined)?.success).not.toBe(true);
      expect(protoCheck.pingAfter).toEqual(pingBefore);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F01-03: Side Panel targets explicit ?tabId=<id> across multiple concurrent tabs without cross-tab bleed', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tabA = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const tabB = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      expect(tabA.tabId).toBeGreaterThan(0);
      expect(tabB.tabId).toBeGreaterThan(0);
      expect(tabA.tabId).not.toBe(tabB.tabId);

      const spA = await harness.openSidePanel(tabA.tabId);
      const spB = await harness.openSidePanel(tabB.tabId);
      const uiA = sidepanelLocators(spA);
      const uiB = sidepanelLocators(spB);

      expect(await spA.evaluate(() => document.documentElement.dataset.targetTabId)).toBe(String(tabA.tabId));
      expect(await spB.evaluate(() => document.documentElement.dataset.targetTabId)).toBe(String(tabB.tabId));

      await expect(uiA.root).toBeVisible();
      await expect(uiA.composerInput).toBeVisible();
      await uiA.thisPageBtn.click();
      await expect(uiA.thisPagePopover).toBeVisible();

      await uiB.thisPageBtn.click();
      await expect(uiB.thisPagePopover).toBeVisible();

      const popoverTextA = ((await uiA.thisPagePopover.textContent()) ?? '') + ((await spA.locator('body').textContent()) ?? '');
      const popoverTextB = ((await uiB.thisPagePopover.textContent()) ?? '') + ((await spB.locator('body').textContent()) ?? '');
      expect(popoverTextA).toMatch(/WukongMind Mock Engineering Article|\/article|127\.0\.0\.1/);
      expect(popoverTextA).not.toContain('SPA home');
      expect(popoverTextB).toMatch(/SPA home|\/spa|127\.0\.0\.1/);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F01-04: Settings renders in both standalone Options tab and ?embedded=1 compact Side Panel mode', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);

      const standalone = await harness.openSettings({ viewport: { width: 960, height: 760 } });
      const standaloneUi = settingsLocators(standalone);
      await expect(standaloneUi.root).toBeVisible();
      await expect(standaloneUi.nav).toBeVisible();
      await expect(standaloneUi.providerSelect).toBeVisible();
      await expect(standaloneUi.saveSettingsBtn).toBeVisible();
      expect(await standalone.evaluate(() => document.documentElement.dataset.embedded)).not.toBe('true');

      const embedded = await harness.openSettings({ embedded: true, viewport: { width: 440, height: 760 } });
      const embeddedUi = settingsLocators(embedded);
      await expect(embeddedUi.root).toBeVisible();
      expect(await embedded.evaluate(() => document.documentElement.dataset.embedded)).toBe('true');
      const overflow = await embedded.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      }));
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1);

      const sidepanel = await harness.openSidePanel();
      const pagesBefore = harness.context.pages().length;
      await sidepanelLocators(sidepanel).settingsBtn.click();

      await expect
        .poll(async () => {
          const hasEmbeddedFrame = (await sidepanel.locator('iframe[src*="settings.html"]').count()) > 0;
          const hasInlineSettings = await settingsLocators(sidepanel)
            .root.isVisible()
            .catch(() => false);
          const openedNewTab = harness.context.pages().some(p => p.url().includes(EXTENSION_PAGE_PATHS.settings));
          return hasEmbeddedFrame || hasInlineSettings || (harness.context.pages().length > pagesBefore && openedNewTab);
        })
        .toBe(true);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F01-05: Chrome 138+ Allow User Scripts gate reports disabled state cleanly and activates after chrome://extensions toggle', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true, enableUserScripts: false });
    try {
      const settings = await harness.openSettings({ section: 'scripts' });
      const before = await harness.sendMessage<SwResponse<{ available: boolean }>>('checkUserScripts', undefined, settings);
      expect(before).toEqual({ success: true, data: { available: false } });

      const scriptsNavBtn = settingsLocators(settings)
        .nav.getByRole('button', { name: /scripts/i })
        .first();
      if (await scriptsNavBtn.isVisible().catch(() => false)) {
        await scriptsNavBtn.click();
      }
      await expect(settings.locator('body')).toContainText(/Allow User Scripts/i);

      const toggleResult = await harness.tryEnableAllowUserScripts();
      expect(toggleResult).toEqual({ available: true, toggled: true, alreadyEnabled: false });

      const after = await harness.sendMessage<SwResponse<{ available: boolean }>>('checkUserScripts', undefined, settings);
      expect(after).toEqual({ success: true, data: { available: true } });

      await settings.reload({ waitUntil: 'domcontentloaded' });
      if (await scriptsNavBtn.isVisible().catch(() => false)) {
        await scriptsNavBtn.click();
      }
      await expect(settings.getByText(/enable.*Allow User Scripts/i)).toHaveCount(0);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F2 — WukongMind Design System & Visual Assets', () => {
  test('T1-F02-01: Light and Dark ink-painting tokens match tokens.json across Side Panel, Settings, and Onboarding', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const readPalette = async (page: Awaited<ReturnType<typeof harness.openSidePanel>>) =>
        page.evaluate(() => {
          const root = getComputedStyle(document.documentElement);
          const body = getComputedStyle(document.body);
          const prop = (name: string) => root.getPropertyValue(name).trim().toLowerCase();
          return {
            bg: body.backgroundColor,
            color: body.color,
            ground: prop('--ground'),
            surface: prop('--surface'),
            surfaceRaised: prop('--surface-raised'),
            ink: prop('--ink'),
            gold: prop('--gold'),
            onGold: prop('--on-gold'),
            goldInk: prop('--gold-ink'),
            jade: prop('--jade'),
            cinnabar: prop('--cinnabar')
          };
        });

      const spLight = await harness.openSidePanel(undefined, { theme: 'light' });
      const settingsLight = await harness.openSettings({ theme: 'light' });
      const onboardingLight = await harness.openOnboarding({ theme: 'light' });

      for (const page of [spLight, settingsLight, onboardingLight]) {
        const p = await readPalette(page);
        expect(p.bg).toBe(DESIGN_TOKENS.light.groundRgb);
        expect(p.color).toBe(DESIGN_TOKENS.light.inkRgb);
        expect(p.bg).not.toBe('rgb(255, 255, 255)');
        expect(p.surface).toBe(DESIGN_TOKENS.light.surfaceHex);
        expect(p.surfaceRaised).toBe(DESIGN_TOKENS.light.surfaceRaisedHex);
        expect(p.gold).toBe(DESIGN_TOKENS.light.goldHex);
        expect(p.onGold).toBe(DESIGN_TOKENS.light.onGoldHex);
        expect(p.goldInk).toBe(DESIGN_TOKENS.light.goldInkHex);
        expect(p.jade).toBe(DESIGN_TOKENS.light.jadeHex);
        expect(p.cinnabar).toBe(DESIGN_TOKENS.light.cinnabarHex);
      }

      const spDark = await harness.openSidePanel(undefined, { theme: 'dark' });
      const settingsDark = await harness.openSettings({ theme: 'dark' });
      const settingsMediaDark = await harness.openSettings();
      await settingsMediaDark.emulateMedia({ colorScheme: 'dark' });

      for (const page of [spDark, settingsDark, settingsMediaDark]) {
        const p = await readPalette(page);
        expect(p.bg).toBe(DESIGN_TOKENS.dark.groundRgb);
        expect(p.color).toBe(DESIGN_TOKENS.dark.inkRgb);
        expect(p.bg).not.toBe('rgb(0, 0, 0)');
        expect(p.surface).toBe(DESIGN_TOKENS.dark.surfaceHex);
        expect(p.surfaceRaised).toBe(DESIGN_TOKENS.dark.surfaceRaisedHex);
        expect(p.gold).toBe(DESIGN_TOKENS.dark.goldHex);
        expect(p.onGold).toBe(DESIGN_TOKENS.dark.onGoldHex);
        expect(p.goldInk).toBe(DESIGN_TOKENS.dark.goldInkHex);
        expect(p.jade).toBe(DESIGN_TOKENS.dark.jadeHex);
        expect(p.cinnabar).toBe(DESIGN_TOKENS.dark.cinnabarHex);
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F02-02: Zero CSS gradients, zero pico.min.css, and exact shape radii (6px seals, 10px controls, 14px cards, 999px rings)', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sidepanel = await harness.openSidePanel(tab.tabId);
      const settings = await harness.openSettings();

      for (const page of [sidepanel, settings]) {
        const audit = await page.evaluate(() => {
          const root = getComputedStyle(document.documentElement);
          const gradientEls: string[] = [];
          for (const el of document.querySelectorAll('*')) {
            const bgImg = getComputedStyle(el).backgroundImage;
            if (bgImg && /(?:linear|radial|conic)-gradient/i.test(bgImg)) {
              gradientEls.push(`${el.tagName}:${bgImg}`);
            }
          }
          let cssGradientRules = 0;
          const hrefs: string[] = [];
          for (const sheet of document.styleSheets) {
            if (sheet.href) {
              hrefs.push(sheet.href);
            }
            try {
              for (const rule of sheet.cssRules) {
                if (/(?:linear|radial|conic)-gradient/i.test(rule.cssText)) {
                  cssGradientRules += 1;
                }
              }
            } catch {
              // Ignore inaccessible external stylesheets.
            }
          }
          return {
            gradientEls,
            cssGradientRules,
            hasPico: hrefs.some(h => /pico/i.test(h)),
            radiusSm: root.getPropertyValue('--radius-sm').trim(),
            radiusMd: root.getPropertyValue('--radius-md').trim(),
            radiusLg: root.getPropertyValue('--radius-lg').trim(),
            radiusSheet: root.getPropertyValue('--radius-sheet').trim(),
            radiusFull: root.getPropertyValue('--radius-full').trim()
          };
        });

        expect(audit.gradientEls).toEqual([]);
        expect(audit.cssGradientRules).toBe(0);
        expect(audit.hasPico).toBe(false);
        expect(audit.radiusSm).toBe(DESIGN_RADII.sm);
        expect(audit.radiusMd).toBe(DESIGN_RADII.md);
        expect(audit.radiusLg).toBe(DESIGN_RADII.lg);
        expect(audit.radiusSheet).toBe(DESIGN_RADII.sheet);
        expect(audit.radiusFull).toBe(DESIGN_RADII.full);
      }

      const composerRadius = await sidepanelLocators(sidepanel).composerInput.evaluate(
        el => getComputedStyle(el.closest('form') as Element).borderRadius
      );
      expect(composerRadius).toBe(DESIGN_RADII.md);

      const ringRadius = await sidepanelLocators(sidepanel).goldRing.evaluate(el => getComputedStyle(el).borderRadius);
      expect(ringRadius).toMatch(/^(999px|50%)$/);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F02-03: Six-state Gold Ring renders idle, working, needsYou, done, failed, and unavailable states with accessible labels', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        safety: { agentConfirmBeforeWrites: true }
      });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // 1. idle
      await expect(goldRingLocator(sp, 'idle')).toBeVisible();

      // 2. working -> needsYou -> done
      suite.ai.enqueueTurn({
        chunkDelayMs: 250,
        toolCalls: [{ id: 'tc-ring-n1', name: 'notify', arguments: { title: 'Ring Check', body: 'Testing needsYou state' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['All finished.'] });

      await askInSidePanel(sp, 'Send a ring check notification');
      await expect(goldRingLocator(sp, 'working')).toBeVisible();
      expect(await sp.locator('[data-testid="gold-ring"][data-state="working"]').count()).toBe(1);

      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible({ timeout: 15_000 });
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 15_000 });

      // 3. failed
      suite.ai.enqueueTurn({
        status: 500,
        errorBody: { error: { message: 'Simulated upstream failure' } }
      });
      await askInSidePanel(sp, 'Trigger simulated upstream error');
      await expect(goldRingLocator(sp, 'failed')).toBeVisible({ timeout: 15_000 });
      expect(harness.pageErrors).toEqual([]);

      // 4. unavailable (clear secrets + agent role null)
      await harness.seedStorage({
        sync: {
          wk_sync_roles: {
            agent: null,
            summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
            scripts: null,
            favorites: [],
            customModels: {}
          }
        },
        local: { wk_local_secrets: {} }
      });
      const spUnavailable = await harness.openSidePanel(tab.tabId);
      await expect(goldRingLocator(spUnavailable, 'unavailable')).toBeVisible({ timeout: 10_000 });
      expect(harness.pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T1-F02-04: Motion tokens stay <=250ms and prefers-reduced-motion: reduce halts continuous ring rotation', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const normalTokens = await sp.evaluate(() => {
        const root = getComputedStyle(document.documentElement);
        return {
          quick: root.getPropertyValue('--motion-quick').trim(),
          smooth: root.getPropertyValue('--motion-smooth').trim(),
          doneClose: root.getPropertyValue('--motion-done-close').trim(),
          ringTurn: root.getPropertyValue('--motion-ring-turn').trim()
        };
      });
      expect(normalTokens.quick).toBe(DESIGN_MOTION.quick);
      expect(normalTokens.smooth).toBe(DESIGN_MOTION.smooth);
      expect(normalTokens.doneClose).toBe(DESIGN_MOTION.doneClose);
      expect(normalTokens.ringTurn).toBe(DESIGN_MOTION.ringTurn);

      suite.ai.enqueueTurn({
        chunkDelayMs: 600,
        textChunks: ['Working ', 'slowly ', 'for ', 'motion ', 'check.']
      });
      await askInSidePanel(sp, 'Stream slowly');
      await expect(goldRingLocator(sp, 'working')).toBeVisible();

      await sp.emulateMedia({ reducedMotion: 'reduce' });
      const reduced = await sp.evaluate(() => {
        const root = getComputedStyle(document.documentElement);
        const ring = document.querySelector('[data-testid="gold-ring"]');
        const ringStyle = ring ? getComputedStyle(ring) : null;
        return {
          quick: root.getPropertyValue('--motion-quick').trim(),
          animationName: ringStyle?.animationName ?? 'none',
          animationPlayState: ringStyle?.animationPlayState ?? 'paused',
          animationDuration: ringStyle?.animationDuration ?? '0s'
        };
      });
      expect(reduced.quick).toBe(DESIGN_MOTION.fadeReduced);
      expect(reduced.animationName === 'none' || reduced.animationPlayState === 'paused' || reduced.animationDuration === '0s').toBe(true);

      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 15_000 });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F02-05: Real PNG toolbar icons (16/32/48/128) and Logo/Mascot SVGs load cleanly and obey placement rules', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: false });
    try {
      const onboarding = await harness.openOnboarding({ reuseAutoOpened: true });
      const sidepanel = await harness.openSidePanel();

      const assetReport = await onboarding.evaluate(
        async ({ icons, brand }) => {
          const iconResults: Array<{ path: string; status: number; isPng: boolean; width: number; height: number }> = [];
          for (const rel of icons) {
            const resp = await fetch(chrome.runtime.getURL(rel));
            const blob = await resp.blob();
            const bytes = new Uint8Array(await blob.arrayBuffer());
            const isPng = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
            const bitmap = await createImageBitmap(blob);
            iconResults.push({ path: rel, status: resp.status, isPng, width: bitmap.width, height: bitmap.height });
            bitmap.close();
          }
          const svgResults: Array<{ path: string; status: number; text: string }> = [];
          for (const rel of brand) {
            const resp = await fetch(chrome.runtime.getURL(rel));
            svgResults.push({ path: rel, status: resp.status, text: await resp.text() });
          }
          return { iconResults, svgResults };
        },
        { icons: [...STATIC_ASSET_PATHS.icons], brand: [...STATIC_ASSET_PATHS.brand] }
      );

      const expectedSizes: Record<string, number> = {
        'icons/icon-16.png': 16,
        'icons/icon-32.png': 32,
        'icons/icon-48.png': 48,
        'icons/icon-128.png': 128
      };
      for (const icon of assetReport.iconResults) {
        expect(icon.status).toBe(200);
        expect(icon.isPng).toBe(true);
        expect(icon.width).toBe(expectedSizes[icon.path]);
        expect(icon.height).toBe(expectedSizes[icon.path]);
      }

      for (const svg of assetReport.svgResults) {
        expect(svg.status).toBe(200);
        expect(svg.text).toContain('<svg');
      }

      const markSvg = assetReport.svgResults.find(s => s.path === 'brand/mark.svg');
      expect(markSvg?.text.toLowerCase()).toContain('#1a1612');
      expect(markSvg?.text.toLowerCase()).toContain('#e0b040');
      expect(markSvg?.text).not.toMatch(/<(?:linear|radial)Gradient/i);

      for (const surface of [onboarding, sidepanel]) {
        const placement = await surface.evaluate(() => {
          const mascots = Array.from(document.querySelectorAll('img[src*="brand/"], [data-mascot]')).filter(el => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          });
          return {
            mascotCount: mascots.length,
            mascotBoxes: mascots.map(m => {
              const r = m.getBoundingClientRect();
              return { width: r.width, height: r.height };
            }),
            hasSparkles: (document.body.textContent ?? '').includes('✨')
          };
        });
        expect(placement.mascotCount).toBeLessThanOrEqual(1);
        for (const box of placement.mascotBoxes) {
          expect(box.width).toBeGreaterThanOrEqual(40);
          expect(box.height).toBeGreaterThanOrEqual(40);
        }
        expect(placement.hasSparkles).toBe(false);
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F02-07: Body type on Settings, Onboarding and Mic Permission follows the tokens, not the Chrome extension-page default', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const pages = [
        await harness.openSettings({ viewport: { width: 960, height: 760 } }),
        await harness.openOnboarding(),
        await harness.openMicPermission()
      ];
      for (const page of pages) {
        const type = await page.evaluate(() => {
          const root = getComputedStyle(document.documentElement);
          const body = getComputedStyle(document.body);
          return {
            token: root.getPropertyValue('--type-subheadline-size').trim(),
            size: body.fontSize,
            family: body.fontFamily
          };
        });
        expect(type.size, page.url()).toBe(type.token);
        expect(type.family.toLowerCase(), page.url()).not.toMatch(/^"?inter/);
      }
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F02-06: System font stack loads with zero webfont requests and prefers-contrast: more upgrades hairline to border-strong', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const externalFontRequests: string[] = [];
      harness.context.on('request', req => {
        const url = req.url();
        if (!url.startsWith('chrome-extension://') && (req.resourceType() === 'font' || /\.(?:woff2?|ttf|otf)(?:\?|$)/i.test(url))) {
          externalFontRequests.push(url);
        }
      });

      const sp = await harness.openSidePanel();
      const settings = await harness.openSettings({ theme: 'light' });

      const bodyFont = await sp.evaluate(() => getComputedStyle(document.body).fontFamily.toLowerCase());
      expect(bodyFont).toMatch(/system-ui|-apple-system|sans-serif/);

      await settings.emulateMedia({ contrast: 'more' });
      const lightContrast = await settings.evaluate(() => {
        const root = getComputedStyle(document.documentElement);
        return {
          hairline: root.getPropertyValue('--hairline').trim().toLowerCase(),
          borderStrong: root.getPropertyValue('--border-strong').trim().toLowerCase()
        };
      });
      expect(lightContrast.hairline).toBe(lightContrast.borderStrong);
      expect(lightContrast.hairline).toBe('#8c8375');

      const settingsDark = await harness.openSettings({ theme: 'dark' });
      await settingsDark.emulateMedia({ contrast: 'more' });
      const darkContrast = await settingsDark.evaluate(() => {
        const root = getComputedStyle(document.documentElement);
        return {
          hairline: root.getPropertyValue('--hairline').trim().toLowerCase(),
          borderStrong: root.getPropertyValue('--border-strong').trim().toLowerCase()
        };
      });
      expect(darkContrast.hairline).toBe(darkContrast.borderStrong);
      expect(darkContrast.hairline).toBe('#7d7567');
      expect(externalFontRequests).toEqual([]);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F3 — Storage Tiers, chrome.storage.sync & JSON Backup', () => {
  test('T1-F03-01: Non-sensitive preferences split across bounded chrome.storage.sync keys and persist across reload', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const settings = await harness.openSettings();
      const ui = settingsLocators(settings);

      await ui.toggleDeveloperMode.check();
      await ui.toggleConfirmWrites.uncheck();

      const themeSelect = settings.getByLabel(/theme/i).first();
      if (await themeSelect.isVisible().catch(() => false)) {
        await themeSelect.selectOption('dark');
      }
      await ui.saveSettingsBtn.click();

      await expect
        .poll(async () => {
          const sync = await harness.readStorage('sync', null);
          const general = sync.wk_sync_general as { developerMode?: boolean } | undefined;
          const safety = sync.wk_sync_safety as { agentConfirmBeforeWrites?: boolean } | undefined;
          return general?.developerMode === true && safety?.agentConfirmBeforeWrites === false;
        })
        .toBe(true);

      const syncAll = await harness.readStorage('sync', null);
      expect(Object.keys(syncAll)).toEqual(expect.arrayContaining(['wk_sync_general', 'wk_sync_safety']));
      for (const [key, val] of Object.entries(syncAll)) {
        expect(Buffer.byteLength(JSON.stringify(val), 'utf8'), `sync key ${key} must be < 8KB`).toBeLessThan(8192);
      }

      await settings.reload({ waitUntil: 'domcontentloaded' });
      await expect(settingsLocators(settings).toggleDeveloperMode).toBeChecked();
      await expect(settingsLocators(settings).toggleConfirmWrites).not.toBeChecked();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F03-02: Provider API keys stay strictly in chrome.storage.local (wk_local_secrets) and never appear in sync or session', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const secretKey = 'sk-tier1-secret-isolation-00112233';
      const settings = await harness.openSettings();
      const ui = settingsLocators(settings);

      await expect(ui.apiKeyInput).toHaveAttribute('type', 'password');
      await ui.providerSelect.selectOption('openai');
      await ui.apiKeyInput.fill(secretKey);
      await ui.saveSettingsBtn.click();

      await expect
        .poll(async () => {
          const local = await harness.readStorage('local', 'wk_local_secrets');
          const secrets = local.wk_local_secrets as Record<string, { apiKey?: string }> | undefined;
          return secrets?.openai?.apiKey;
        })
        .toBe(secretKey);

      const syncData = await harness.readStorage('sync', null);
      const sessionData = await harness.readStorage('session', null);
      expect(JSON.stringify(syncData)).not.toContain(secretKey);
      expect(JSON.stringify(syncData)).not.toContain('wk_local_secrets');
      expect(JSON.stringify(sessionData)).not.toContain(secretKey);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F03-03: JSON backup export produces versioned archive with preferences while excluding API keys by default', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        general: { locale: 'zh-CN', theme: 'dark', developerMode: true, termsVersionAccepted: 1 },
        safety: { agentConfirmBeforeWrites: false },
        secrets: { openai: { apiKey: 'sk-tier1-must-not-export-default', baseUrl: `${suite.ai.origin}/v1` } }
      });

      const settings = await harness.openSettings({ section: 'sync-export' });
      const downloadPromise = settings.waitForEvent('download');
      await settingsLocators(settings).exportJsonBtn.click();
      const download = await downloadPromise;
      const { filename, text } = await readDownloadUtf8(download);

      expect(filename.endsWith('.json')).toBe(true);
      expect(text).not.toContain('sk-tier1-must-not-export-default');

      const parsed = JSON.parse(text) as {
        version?: number;
        general?: { locale?: string; theme?: string; developerMode?: boolean };
        safety?: { agentConfirmBeforeWrites?: boolean };
      };
      expect(parsed.version ?? 0).toBeGreaterThanOrEqual(1);
      expect(parsed.general?.locale).toBe('zh-CN');
      expect(parsed.general?.theme).toBe('dark');
      expect(parsed.general?.developerMode).toBe(true);
      expect(parsed.safety?.agentConfirmBeforeWrites).toBe(false);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F03-04: JSON backup import restores exported preferences, roles, and safety toggles into live UI and storage', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        general: { theme: 'dark', developerMode: true, termsVersionAccepted: 1 },
        safety: { agentConfirmBeforeWrites: false },
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: null,
          favorites: [{ providerId: 'openai', modelId: 'gpt-4o-mini' }],
          customModels: {}
        }
      });

      const settings = await harness.openSettings({ section: 'sync-export' });
      const downloadPromise = settings.waitForEvent('download');
      await settingsLocators(settings).exportJsonBtn.click();
      const download = await downloadPromise;
      const exportedPath = await download.path();
      if (!exportedPath) {
        throw new Error('Expected exported JSON path');
      }

      await harness.clearStorage(['sync', 'local']);
      await settings.reload({ waitUntil: 'domcontentloaded' });
      await expect(settingsLocators(settings).toggleDeveloperMode).not.toBeChecked();
      await expect(settingsLocators(settings).toggleConfirmWrites).toBeChecked();

      await settingsLocators(settings).importJsonInput.setInputFiles(exportedPath);
      await expect
        .poll(async () => {
          const sync = await harness.readStorage('sync', null);
          const general = sync.wk_sync_general as { developerMode?: boolean; theme?: string } | undefined;
          const safety = sync.wk_sync_safety as { agentConfirmBeforeWrites?: boolean } | undefined;
          return general?.developerMode === true && general?.theme === 'dark' && safety?.agentConfirmBeforeWrites === false;
        })
        .toBe(true);

      await settings.reload({ waitUntil: 'domcontentloaded' });
      await expect(settingsLocators(settings).toggleDeveloperMode).toBeChecked();
      await expect(settingsLocators(settings).toggleConfirmWrites).not.toBeChecked();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F03-05: IndexedDB (wukongmind_db) initializes all 13 versioned object stores and persists conversation/audit records', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        textChunks: ['Persisted answer with enough length to verify durable IndexedDB storage across tabs and sessions. '.repeat(3)]
      });

      await askAndWaitForDone(sp, 'Summarize key points');

      const settings = await harness.openSettings();
      const schema = await inspectIdbSchema(settings);
      expect(schema.version).toBeGreaterThanOrEqual(1);
      expect(schema.stores).toEqual([...EXPECTED_IDB_STORES].sort());

      const freshSp = await harness.openSidePanel(tab.tabId);
      await sidepanelLocators(freshSp).historyBtn.click();
      await expect(freshSp.locator('body')).toContainText('Summarize key points');

      const audit = await harness.sendMessage<SwResponse<{ entries: unknown[] }>>('getAuditLog', { limit: 50 }, settings);
      expect(audit.success).toBe(true);
      expect(audit.data?.entries.length ?? 0).toBeGreaterThanOrEqual(1);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F03-06: chrome.storage.session caches model catalog ephemerally while device-local consent/flags stay in chrome.storage.local', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        secrets: { openai: { apiKey: 'sk-sess-mock', baseUrl: `${suite.ai.origin}/v1` } }
      });

      const settings = await harness.openSettings();
      await settingsLocators(settings).providerSelect.selectOption('openai');
      const refreshBtn = settings.getByRole('button', { name: /refresh models|load models|fetch models/i }).first();
      await expect(refreshBtn).toBeVisible();
      await refreshBtn.click();

      await expect.poll(() => suite.ai.requests.filter(r => r.pathname === '/v1/models').length).toBe(1);

      await settings.reload({ waitUntil: 'domcontentloaded' });
      await settingsLocators(settings).providerSelect.selectOption('openai');

      const session = await harness.readStorage('session', null);
      const local = await harness.readStorage('local', null);
      const sync = await harness.readStorage('sync', null);

      expect(session.modelCatalogCache).toBeDefined();
      expect(JSON.stringify(session)).not.toContain('sk-sess-mock');
      expect(suite.ai.requests.filter(r => r.pathname === '/v1/models').length).toBe(1);
      expect(local.wk_local_consent).toBeDefined();
      expect(local.wk_local_flags).toBeDefined();
      expect(sync.wk_local_consent).toBeUndefined();
      expect(sync.wk_local_flags).toBeUndefined();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
