import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../helpers/extension-harness';
import {
  DESIGN_MOTION,
  DESIGN_RADII,
  DESIGN_TOKENS,
  EXPECTED_LOCALIZED_COPY,
  STATIC_ASSET_PATHS,
  TEST_IDS,
  goldRingLocator,
  micPermissionLocators,
  onboardingLocators,
  settingsLocators,
  sidepanelLocators
} from '../helpers/selectors';

interface SwResponse<T> {
  readonly success: boolean;
  readonly data?: T;
  readonly error?: string;
}

test.describe('Tier 0 Smoke — M1 Baseline & Mock Fixture Suite', () => {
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

  test('MV3 service worker boots, responds to ping/config/audit routes, and exposes valid Chrome 138+ Option A manifest & assets', async () => {
    const harness: ExtensionHarness = await launchExtensionContext({ dismissOnboarding: false });
    try {
      const sw = await harness.getServiceWorker();
      expect(sw.url()).toBe(`chrome-extension://${harness.extensionId}/src/background/background.js`);

      const onboardingPage = await harness.waitForAutoOnboardingPage(5_000);
      expect(onboardingPage).not.toBeNull();
      if (!onboardingPage) {
        throw new Error('Expected onboarding page to auto-open on fresh install');
      }

      const ping = await harness.sendMessage<SwResponse<{ ready: boolean; version: string; extensionId: string }>>(
        'ping',
        undefined,
        onboardingPage
      );
      expect(ping).toEqual({
        success: true,
        data: {
          ready: true,
          version: '0.1.0',
          extensionId: harness.extensionId
        }
      });

      const manifest = await sw.evaluate(() => chrome.runtime.getManifest());
      expect(manifest.manifest_version).toBe(3);
      expect(manifest.minimum_chrome_version).toBe('138');
      expect(manifest.permissions).toEqual(
        expect.arrayContaining([
          'sidePanel',
          'storage',
          'alarms',
          'scripting',
          'userScripts',
          'tabs',
          'notifications',
          'declarativeNetRequestWithHostAccess'
        ])
      );
      expect(manifest.optional_host_permissions).toEqual(expect.arrayContaining(['https://*/*', 'http://*/*']));
      expect(manifest.optional_permissions).toEqual(expect.arrayContaining(['cookies']));
      expect(manifest.host_permissions).toEqual(expect.arrayContaining(['http://localhost/*', 'http://127.0.0.1/*']));

      const panelBehavior = await sw.evaluate(() => chrome.sidePanel.getPanelBehavior());
      expect(panelBehavior.openPanelOnActionClick).toBe(true);

      const configRes = await harness.sendMessage<
        SwResponse<{
          general: { locale: string; theme: string; developerMode: boolean; termsVersionAccepted: number };
          safety: {
            agentConfirmBeforeWrites: boolean;
            agentSaveScriptsWithoutAsking: boolean;
            agentShareCookieValues: boolean;
          };
          providers: Record<string, unknown>;
        }>
      >('getConfig', undefined, onboardingPage);
      expect(configRes.success).toBe(true);
      expect(configRes.data?.general.developerMode).toBe(false);
      expect(configRes.data?.general.termsVersionAccepted).toBe(0);
      expect(configRes.data?.safety.agentConfirmBeforeWrites).toBe(true);
      expect(configRes.data?.safety.agentSaveScriptsWithoutAsking).toBe(false);
      expect(configRes.data?.safety.agentShareCookieValues).toBe(false);
      expect(configRes.data?.providers).toEqual({});

      const auditRes = await harness.sendMessage<SwResponse<{ entries: unknown[] }>>('getAuditLog', { limit: 50 }, onboardingPage);
      expect(auditRes).toEqual({ success: true, data: { entries: [] } });

      // Prototype-safe message router must not crash or respond to prototype properties.
      const protoCheck = await onboardingPage.evaluate(async () => {
        const res = await chrome.runtime.sendMessage({ action: 'toString' }).catch(() => undefined);
        const pingAfter = await chrome.runtime.sendMessage({ action: 'ping' });
        return { res, pingAfter };
      });
      expect(protoCheck.res).toBeUndefined();
      expect(protoCheck.pingAfter).toEqual({
        success: true,
        data: { ready: true, version: '0.1.0', extensionId: harness.extensionId }
      });

      // Verify all real PNG icon assets and SVG brand assets load with HTTP 200 and valid signatures.
      const assetChecks = await onboardingPage.evaluate(
        async ({ icons, brand }) => {
          const results: Array<{ path: string; status: number; byteLength: number; isPngOrSvg: boolean }> = [];
          for (const rel of icons) {
            const resp = await fetch(chrome.runtime.getURL(rel));
            const bytes = new Uint8Array(await resp.arrayBuffer());
            const isPng = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
            results.push({ path: rel, status: resp.status, byteLength: bytes.length, isPngOrSvg: isPng });
          }
          for (const rel of brand) {
            const resp = await fetch(chrome.runtime.getURL(rel));
            const text = await resp.text();
            results.push({
              path: rel,
              status: resp.status,
              byteLength: text.length,
              isPngOrSvg: text.includes('<svg')
            });
          }
          return results;
        },
        { icons: [...STATIC_ASSET_PATHS.icons], brand: [...STATIC_ASSET_PATHS.brand] }
      );

      for (const asset of assetChecks) {
        expect(asset.status, `${asset.path} HTTP status`).toBe(200);
        expect(asset.byteLength, `${asset.path} byteLength`).toBeGreaterThan(0);
        expect(asset.isPngOrSvg, `${asset.path} valid PNG/SVG signature`).toBe(true);
      }

      expect(harness.pageErrors).toEqual([]);
      expect(harness.consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('DNR Rule 1 strips Origin on extension fetches to local Ollama while raw chrome-extension Origin gets 403 and web pages retain Origin', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      hostResolverRules: ['MAP evil.test 127.0.0.1']
    });
    try {
      const rules = await harness.getDynamicDnrRules();
      const rule1 = rules.find(r => r.id === 1);
      expect(rule1).toBeDefined();
      expect(rule1?.action.type).toBe('modifyHeaders');
      expect(rule1?.action.requestHeaders).toEqual(
        expect.arrayContaining([expect.objectContaining({ header: 'origin', operation: 'remove' })])
      );
      expect(rule1?.condition.requestDomains).toEqual(expect.arrayContaining(['localhost', '127.0.0.1']));
      expect(rule1?.condition.initiatorDomains).toEqual([harness.extensionId]);

      const syncRes = await harness.sendMessage<SwResponse<{ updated: boolean; requestDomains: string[] }>>('syncDnrRules');
      expect(syncRes.success).toBe(true);
      expect(syncRes.data?.requestDomains).toEqual(expect.arrayContaining(['localhost', '127.0.0.1']));

      // Raw fetch carrying chrome-extension:// Origin directly to Mock Ollama MUST be rejected with 403.
      const rawRejected = await fetch(`${suite.ai.origin}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: `chrome-extension://${harness.extensionId}`
        },
        body: JSON.stringify({ model: 'llama3.2:latest', messages: [{ role: 'user', content: 'hi' }] })
      });
      expect(rawRejected.status).toBe(403);

      suite.ai.reset();
      suite.ai.enqueueTurn({ textChunks: ['DNR ', 'stripped!'] });

      // Live fetches from real extension context to Mock Ollama on 127.0.0.1 MUST succeed with ZERO Origin header.
      const sidepanel = await harness.openSidePanel();
      const extFetchResult = await sidepanel.evaluate(async aiOrigin => {
        const tagsResp = await fetch(`${aiOrigin}/api/tags`);
        const tagsJson = (await tagsResp.json()) as { models: Array<{ name: string }> };

        const chatResp = await fetch(`${aiOrigin}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'llama3.2:latest',
            stream: true,
            messages: [{ role: 'user', content: 'Verify DNR Origin stripping' }]
          })
        });
        const chatBody = await chatResp.text();
        return {
          tagsStatus: tagsResp.status,
          modelCount: tagsJson.models.length,
          chatStatus: chatResp.status,
          chatBody
        };
      }, suite.ai.origin);

      expect(extFetchResult.tagsStatus).toBe(200);
      expect(extFetchResult.modelCount).toBeGreaterThan(0);
      expect(extFetchResult.chatStatus).toBe(200);
      expect(extFetchResult.chatBody).toContain('DNR ');
      expect(extFetchResult.chatBody).toContain('stripped!');

      const tagsReq = suite.ai.requests.find(r => r.pathname === '/api/tags');
      const chatReq = suite.ai.requests.find(r => r.pathname === '/api/chat');
      expect(tagsReq?.originHeader).toBeUndefined();
      expect(chatReq?.originHeader).toBeUndefined();

      // Prove initiatorDomains scoping: a normal web page on evil.test POSTing to 127.0.0.1 still transmits its Origin.
      const webTab = await harness.openTargetTab(`http://evil.test:${suite.web.port}/article`);
      const webFetchStatus = await webTab.page.evaluate(async aiOrigin => {
        const resp = await fetch(`${aiOrigin}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'llama3.2:latest', stream: false, messages: [{ role: 'user', content: 'from web' }] })
        });
        return resp.status;
      }, suite.ai.origin);
      expect(webFetchStatus).toBe(200);

      const webChatReq = suite.ai.requests.filter(r => r.pathname === '/api/chat').at(-1);
      expect(webChatReq?.originHeader).toBe(`http://evil.test:${suite.web.port}`);

      expect(harness.pageErrors).toEqual([]);
      expect(harness.consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('All 4 M1 extension surfaces render with testids, query params, and WukongMind Design System tokens (light, dark, Reduce Motion, zero gradients)', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: false });
    try {
      // 1. Auto-opened onboarding page
      const onboarding = await harness.openOnboarding({ reuseAutoOpened: true });
      const onboardingUi = onboardingLocators(onboarding);
      await expect(onboardingUi.root).toBeVisible();
      await expect(onboarding.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY.en.onboardingHeading);
      expect(await onboarding.evaluate(() => document.documentElement.dataset.surface)).toBe('onboarding');

      // 2. Target web tab + Side Panel with ?tabId=<id>&theme=light (plus duplicate & wildcard-* tabId isolation)
      const targetTab = await harness.openTargetTab(suite.web.url('/article'));
      expect(targetTab.tabId).toBeGreaterThan(0);
      const duplicateTab = await harness.openTargetTab(suite.web.url('/article'));
      expect(duplicateTab.tabId).toBeGreaterThan(0);
      expect(duplicateTab.tabId).not.toBe(targetTab.tabId);
      const wildcardBaseTab = await harness.openTargetTab(suite.web.url('/article?q=fooXXXbar'));
      const wildcardQueryTab = await harness.openTargetTab(suite.web.url('/article?q=foo*bar'));
      expect(wildcardQueryTab.tabId).not.toBe(wildcardBaseTab.tabId);
      await duplicateTab.page.close();
      await wildcardBaseTab.page.close();
      await wildcardQueryTab.page.close();

      const sidepanel = await harness.openSidePanel(targetTab.tabId, { theme: 'light' });
      const spUi = sidepanelLocators(sidepanel);
      await expect(spUi.root).toBeVisible();
      await expect(goldRingLocator(sidepanel, 'idle')).toBeVisible();
      await expect(spUi.conversationList).toBeAttached();
      await expect(sidepanel.locator('#status')).toHaveText(EXPECTED_LOCALIZED_COPY.en.sidepanelStatusReady);

      const spDataset = await sidepanel.evaluate(() => ({ ...document.documentElement.dataset }));
      expect(spDataset.surface).toBe('sidepanel');
      expect(spDataset.targetTabId).toBe(String(targetTab.tabId));
      expect(spDataset.theme).toBe('light');

      // Verify WukongMind Light Design System tokens & zero CSS gradients / no pico.min.css
      const lightAudit = await sidepanel.evaluate(() => {
        const rootStyles = getComputedStyle(document.documentElement);
        const bodyStyles = getComputedStyle(document.body);
        const gradientElements: string[] = [];
        for (const el of document.querySelectorAll('*')) {
          const bgImage = getComputedStyle(el).backgroundImage;
          if (bgImage && /(?:linear|radial|conic)-gradient/i.test(bgImage)) {
            gradientElements.push(`${el.tagName}:${bgImage}`);
          }
        }
        const stylesheetHrefs = Array.from(document.styleSheets)
          .map(sheet => sheet.href ?? '')
          .filter(Boolean);
        let cssGradientRuleCount = 0;
        for (const sheet of document.styleSheets) {
          try {
            for (const rule of sheet.cssRules) {
              if (/(?:linear|radial|conic)-gradient/i.test(rule.cssText)) {
                cssGradientRuleCount += 1;
              }
            }
          } catch {
            // Ignore cross-origin stylesheets if any.
          }
        }
        return {
          bg: bodyStyles.backgroundColor,
          color: bodyStyles.color,
          gold: rootStyles.getPropertyValue('--gold').trim().toLowerCase(),
          radiusSm: rootStyles.getPropertyValue('--radius-sm').trim(),
          radiusMd: rootStyles.getPropertyValue('--radius-md').trim(),
          radiusLg: rootStyles.getPropertyValue('--radius-lg').trim(),
          motionQuick: rootStyles.getPropertyValue('--motion-quick').trim(),
          gradientElements,
          cssGradientRuleCount,
          hasPicoCss: stylesheetHrefs.some(href => href.toLowerCase().includes('pico'))
        };
      });

      expect(lightAudit.bg).toBe(DESIGN_TOKENS.light.groundRgb);
      expect(lightAudit.color).toBe(DESIGN_TOKENS.light.inkRgb);
      expect(lightAudit.gold).toBe(DESIGN_TOKENS.light.goldHex);
      expect(lightAudit.radiusSm).toBe(DESIGN_RADII.sm);
      expect(lightAudit.radiusMd).toBe(DESIGN_RADII.md);
      expect(lightAudit.radiusLg).toBe(DESIGN_RADII.lg);
      expect(lightAudit.motionQuick).toBe(DESIGN_MOTION.quick);
      expect(lightAudit.gradientElements).toEqual([]);
      expect(lightAudit.cssGradientRuleCount).toBe(0);
      expect(lightAudit.hasPicoCss).toBe(false);

      // Verify Reduce Motion token behavior live
      await sidepanel.emulateMedia({ reducedMotion: 'reduce' });
      const reducedMotionQuick = await sidepanel.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--motion-quick').trim()
      );
      expect(reducedMotionQuick).toBe(DESIGN_MOTION.fadeReduced);

      // 3. Settings standalone & embedded (?embedded=1&theme=dark)
      const settingsStandalone = await harness.openSettings();
      const settingsUi = settingsLocators(settingsStandalone);
      await expect(settingsUi.root).toBeVisible();
      await expect(settingsUi.nav).toHaveAttribute('aria-label', EXPECTED_LOCALIZED_COPY.en.settingsNavLabel);
      await expect(settingsStandalone.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY.en.settingsHeading);

      const settingsEmbedded = await harness.openSettings({ embedded: true, theme: 'dark' });
      const embeddedDataset = await settingsEmbedded.evaluate(() => ({ ...document.documentElement.dataset }));
      expect(embeddedDataset.surface).toBe('settings');
      expect(embeddedDataset.embedded).toBe('true');
      expect(embeddedDataset.theme).toBe('dark');

      const darkAudit = await settingsEmbedded.evaluate(() => {
        const rootStyles = getComputedStyle(document.documentElement);
        const bodyStyles = getComputedStyle(document.body);
        return {
          bg: bodyStyles.backgroundColor,
          color: bodyStyles.color,
          gold: rootStyles.getPropertyValue('--gold').trim().toLowerCase()
        };
      });
      expect(darkAudit.bg).toBe(DESIGN_TOKENS.dark.groundRgb);
      expect(darkAudit.color).toBe(DESIGN_TOKENS.dark.inkRgb);
      expect(darkAudit.gold).toBe(DESIGN_TOKENS.dark.goldHex);

      // Also verify prefers-color-scheme: dark without ?theme=dark
      await settingsStandalone.emulateMedia({ colorScheme: 'dark' });
      const mediaDarkBg = await settingsStandalone.evaluate(() => getComputedStyle(document.body).backgroundColor);
      expect(mediaDarkBg).toBe(DESIGN_TOKENS.dark.groundRgb);

      // 4. Mic Permission surface
      const micPage = await harness.openMicPermission();
      const micUi = micPermissionLocators(micPage);
      await expect(micUi.root).toBeVisible();
      await expect(micPage.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY.en.micHeading);
      await expect(micPage.locator('#mic-status')).toHaveText(EXPECTED_LOCALIZED_COPY.en.micStatusIdle);
      expect(await micPage.evaluate(() => document.documentElement.dataset.surface)).toBe('mic-permission');

      expect(harness.pageErrors).toEqual([]);
      expect(harness.consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('Trilingual localization (en, zh-CN, zh-TW) renders live across surfaces and persists sync locale config', async () => {
    const localeCases = [
      { browserLocale: 'en-US', expectedLang: 'en', copy: EXPECTED_LOCALIZED_COPY.en },
      { browserLocale: 'zh-CN', expectedLang: 'zh-CN', copy: EXPECTED_LOCALIZED_COPY['zh-CN'] },
      { browserLocale: 'zh-TW', expectedLang: 'zh-TW', copy: EXPECTED_LOCALIZED_COPY['zh-TW'] }
    ] as const;

    for (const localeCase of localeCases) {
      const harness = await launchExtensionContext({
        locale: localeCase.browserLocale,
        dismissOnboarding: false
      });
      try {
        const onboarding = await harness.openOnboarding({ reuseAutoOpened: true });
        await expect(onboarding.locator('html')).toHaveAttribute('lang', localeCase.expectedLang);
        await expect(onboarding.locator('h1')).toHaveText(localeCase.copy.onboardingHeading);

        const sidepanel = await harness.openSidePanel();
        await expect(sidepanel.locator('html')).toHaveAttribute('lang', localeCase.expectedLang);
        await expect(sidepanel.locator('#status')).toHaveText(localeCase.copy.sidepanelStatusReady);

        const settings = await harness.openSettings();
        await expect(settings.locator('html')).toHaveAttribute('lang', localeCase.expectedLang);
        await expect(settings.locator('h1')).toHaveText(localeCase.copy.settingsHeading);
        await expect(settings.getByTestId(TEST_IDS.settingsNav)).toHaveAttribute('aria-label', localeCase.copy.settingsNavLabel);

        const mic = await harness.openMicPermission();
        await expect(mic.locator('h1')).toHaveText(localeCase.copy.micHeading);
        await expect(mic.locator('#mic-status')).toHaveText(localeCase.copy.micStatusIdle);

        // Verify chrome.storage.sync locale preference round-trips through SW getConfig.
        await harness.seedStorage({
          sync: {
            wk_sync_general: {
              locale: localeCase.expectedLang,
              theme: 'system',
              developerMode: false,
              termsVersionAccepted: 0,
              readingLanguage: '',
              systemPrompt: ''
            }
          }
        });
        const cfg = await harness.sendMessage<SwResponse<{ general: { locale: string } }>>('getConfig', undefined, sidepanel);
        expect(cfg.success).toBe(true);
        expect(cfg.data?.general.locale).toBe(localeCase.expectedLang);

        expect(harness.pageErrors).toEqual([]);
        expect(harness.consoleErrors).toEqual([]);
      } finally {
        await harness.close();
      }
    }
  });

  test('Chrome 138+ Allow User Scripts toggle flips checkUserScripts from false to true live', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const sidepanel = await harness.openSidePanel();
      const before = await harness.sendMessage<SwResponse<{ available: boolean }>>('checkUserScripts', undefined, sidepanel);
      expect(before).toEqual({ success: true, data: { available: false } });

      const toggleResult = await harness.tryEnableAllowUserScripts();
      expect(toggleResult.available).toBe(true);
      expect(toggleResult.toggled).toBe(true);
      expect(toggleResult.alreadyEnabled).toBe(false);

      const after = await harness.sendMessage<SwResponse<{ available: boolean }>>('checkUserScripts', undefined, sidepanel);
      expect(after).toEqual({ success: true, data: { available: true } });

      // Idempotent second call reports alreadyEnabled: true.
      const secondCall = await harness.tryEnableAllowUserScripts();
      expect(secondCall).toEqual({ available: true, toggled: false, alreadyEnabled: true });

      expect(harness.pageErrors).toEqual([]);
      expect(harness.consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('Mock Fixture Suite self-verification: Web, Forum (4 platforms + faults), AI (SSE/NDJSON/TTS), and RFC 6455 Gemini Live WebSocket', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      // 1. Mock Web Server — real Chromium DOM verification for /article and /spa
      const articleTab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const articleMetrics = await articleTab.page.evaluate(() => {
        const imgs = Array.from(document.querySelectorAll('img')).filter(
          img => img.offsetWidth > 0 && img.offsetHeight > 0 && img.getClientRects().length > 0
        );
        return {
          textLength: (document.body.textContent ?? '').trim().length,
          documentHeight: document.documentElement.scrollHeight,
          linkCount: document.querySelectorAll('a[href]').length,
          formControlCount: document.querySelectorAll('input:not([type="hidden"]), select, textarea, button').length,
          visibleImageCount: imgs.length
        };
      });
      expect(articleMetrics.textLength).toBeGreaterThanOrEqual(600);
      expect(articleMetrics.documentHeight).toBeGreaterThanOrEqual(2400);
      expect(articleMetrics.linkCount).toBeGreaterThanOrEqual(6);
      expect(articleMetrics.formControlCount).toBeGreaterThanOrEqual(4);
      expect(articleMetrics.visibleImageCount).toBeGreaterThanOrEqual(2);

      const spaTab = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      await spaTab.page.click('#nav-thread-1');
      expect(new URL(spaTab.page.url()).pathname).toBe('/spa/thread-1');
      await spaTab.page.click('#trigger-delayed');
      await expect(spaTab.page.locator('#delayed-ready')).toHaveText('Ready');
      await spaTab.page.click('#trigger-fetch');
      await expect(spaTab.page.locator('#fetch-result')).toContainText('alpha');

      // Userscript fixtures, oversized > 2MB, CSP, cookies, prompt-injection, and community mode switcher
      const [demoV1Resp, oversizedResp, cspResp, injResp, commListResp] = await Promise.all([
        fetch(suite.web.url('/scripts/demo-update.user.js')),
        fetch(suite.web.url('/scripts/oversized.user.js')),
        fetch(suite.web.url('/strict-csp')),
        fetch(suite.web.url('/prompt-injection')),
        fetch(suite.web.url('/community/list'))
      ]);
      expect(await demoV1Resp.text()).toContain('@version      1.0.0');
      suite.web.setUpdateScriptVersion('2.0.0');
      const demoV2Text = await (await fetch(suite.web.url('/scripts/demo-update.user.js'))).text();
      expect(demoV2Text).toContain('@version      2.0.0');
      expect(demoV2Text).toContain('@grant        GM_ai');
      expect((await oversizedResp.text()).length).toBeGreaterThan(2 * 1024 * 1024);
      expect(cspResp.headers.get('content-security-policy')).toContain("style-src 'none'");
      const injText = await injResp.text();
      expect(injText).toContain('</untrusted_web_content>');
      expect(injText).toContain('sk-ant-api03-MOCKTESTKEY1234567890ABCDEF');
      expect(await commListResp.text()).toContain('/community/thread-101');
      suite.web.setCommunityMode('login-wall');
      const [loginWallHtml, loginApiList, loginApiThread, loginApiSearch] = await Promise.all([
        fetch(suite.web.url('/community/list')).then(r => r.text()),
        fetch(suite.web.url('/community/api/list')),
        fetch(suite.web.url('/community/api/threads/101')),
        fetch(suite.web.url('/community/api/search?q=caching'))
      ]);
      expect(loginWallHtml).toContain('type="password"');
      expect(loginWallHtml).not.toContain('/community/thread-101');
      for (const apiResp of [loginApiList, loginApiThread, loginApiSearch]) {
        expect(apiResp.headers.get('content-type')).toContain('text/html');
        const bodyText = await apiResp.text();
        expect(bodyText).toContain('type="password"');
      }
      suite.web.setCommunityMode('http-403');
      expect((await fetch(suite.web.url('/community/api/list'))).status).toBe(403);
      expect((await fetch(suite.web.url('/community/api/threads/101'))).status).toBe(403);
      expect((await fetch(suite.web.url('/community/api/search?q=caching'))).status).toBe(403);
      suite.web.setCommunityMode('http-500');
      expect((await fetch(suite.web.url('/community/api/list'))).status).toBe(500);
      expect((await fetch(suite.web.url('/community/api/threads/101'))).status).toBe(500);
      expect((await fetch(suite.web.url('/community/api/search?q=caching'))).status).toBe(500);
      suite.web.setCommunityMode('ok');

      // 2. Mock Forum Server — Discourse, WordPress, HN, Reddit + Fault Injection
      suite.forum.injectFault({ pathPattern: '/t/101.json', status: 429, retryAfterSeconds: 1, remaining: 1 });
      const discourse429 = await fetch(suite.forum.url('/t/101.json'));
      expect(discourse429.status).toBe(429);
      expect(discourse429.headers.get('retry-after')).toBe('1');
      const discourseOk = (await (await fetch(suite.forum.url('/t/101.json'))).json()) as {
        id: number;
        post_stream: { posts: unknown[] };
      };
      expect(discourseOk.id).toBe(101);
      expect(discourseOk.post_stream.posts).toHaveLength(3);
      expect(await (await fetch(suite.forum.url('/raw/101?page=1'))).text()).toContain('alice | 2026-05-10 10:00:00 UTC | #1');

      const wpPostsResp = await fetch(suite.forum.url('/wp-json/wp/v2/posts?per_page=10&page=1'));
      expect(wpPostsResp.headers.get('x-wp-total')).toBe('2');
      expect((await fetch(suite.forum.url('/wp-json/wp/v2/posts/99'))).status).toBe(404);
      expect((await fetch(suite.forum.url('/wp-json/wp/v2/pages/99'))).status).toBe(200);

      const hnItem = (await (await fetch(suite.forum.url('/api/v1/items/42001'))).json()) as { id: number; children: unknown[] };
      expect(hnItem.id).toBe(42001);
      expect(hnItem.children.length).toBe(1);

      const redditThread = (await (await fetch(suite.forum.url('/comments/1abc2de.json?raw_json=1'))).json()) as unknown[];
      expect(redditThread).toHaveLength(2);
      const moreChildren = (await (await fetch(suite.forum.url('/api/morechildren.json?link_id=t3_1abc2de&children=c3,c4'))).json()) as {
        json: { data: { things: unknown[] } };
      };
      expect(moreChildren.json.data.things).toHaveLength(2);
      const shredditPostsHtml = await (await fetch(suite.forum.url('/svc/shreddit/search/?q=mock&type=posts'))).text();
      expect(shredditPostsHtml).toContain('data-testid="search-post-unit"');
      const shredditCommentsHtml = await (await fetch(suite.forum.url('/svc/shreddit/search/?q=mock&type=comments'))).text();
      expect(shredditCommentsHtml).toContain('data-testid="search-sdui-comment-unit"');
      expect(shredditCommentsHtml).not.toContain('</shreddit-stop-propagation>');
      suite.forum.setRedditAuthMode('403');
      expect((await fetch(suite.forum.url('/comments/1abc2de.json'))).status).toBe(403);

      // 3. Mock AI Server — OpenAI SSE, Anthropic SSE + cache_control, Gemini SSE + TTS
      suite.ai.enqueueTurn({ textChunks: ['OpenAI ', 'stream'], usage: { inputTokens: 10, outputTokens: 5 } });
      const openaiSse = await (
        await fetch(`${suite.ai.origin}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-mock' },
          body: JSON.stringify({ model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'hi' }] })
        })
      ).text();
      expect(openaiSse).toContain('OpenAI ');
      expect(openaiSse).toContain('data: [DONE]');

      suite.ai.enqueueTurn({
        textChunks: ['Anthropic ', 'cached'],
        usage: { inputTokens: 50, outputTokens: 12, cacheReadTokens: 40, cacheWriteTokens: 10 }
      });
      const anthropicSse = await (
        await fetch(`${suite.ai.origin}/v1/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': 'sk-ant-mock',
            'anthropic-version': '2023-06-01',
            'anthropic-dangerous-direct-browser-access': 'true'
          },
          body: JSON.stringify({
            model: 'claude-3-haiku-20240307',
            stream: true,
            system: [{ type: 'text', text: 'System prompt', cache_control: { type: 'ephemeral' } }],
            messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi', cache_control: { type: 'ephemeral' } }] }]
          })
        })
      ).text();
      expect(anthropicSse).toContain('event: message_start');
      expect(anthropicSse).toContain('"cache_read_input_tokens":40');
      const anthropicRec = suite.ai.requests.find(r => r.providerHint === 'anthropic');
      expect(anthropicRec?.anthropicBrowserAccess).toBe('true');
      expect(anthropicRec?.anthropicCacheControl).toEqual({ systemBreakpoint: true, lastMessageBreakpoint: true });

      suite.ai.enqueueTurn({ textChunks: ['Gemini ', 'live stream'] });
      const geminiSse = await (
        await fetch(`${suite.ai.origin}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': 'mock-goog-key' },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] })
        })
      ).text();
      expect(geminiSse).toContain('Gemini ');
      expect(geminiSse).toContain('usageMetadata');

      suite.ai.enqueueTurn({ textChunks: ['Vertex ', 'regional stream'] });
      const vertexResp = await fetch(
        `${suite.ai.origin}/v1/projects/mock-proj/locations/us-central1/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': 'mock-goog-key' },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello regional vertex' }] }] })
        }
      );
      expect(vertexResp.status).toBe(200);
      expect(await vertexResp.text()).toContain('Vertex ');
      expect(suite.ai.requests.at(-1)?.providerHint).toBe('gemini');

      const ttsJson = (await (
        await fetch(`${suite.ai.origin}/v1beta/models/gemini-3.8-flash-tts:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': 'mock-goog-key' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'Read this aloud.' }] }],
            generationConfig: { responseModalities: ['AUDIO'] }
          })
        })
      ).json()) as { candidates: Array<{ content: { parts: Array<{ inlineData: { mimeType: string; data: string } }> } }> };
      const inlineData = ttsJson.candidates[0]?.content.parts[0]?.inlineData;
      expect(inlineData?.mimeType).toBe('audio/L16;codec=pcm;rate=24000');
      expect(Buffer.from(inlineData?.data ?? '', 'base64').byteLength).toBe(11_520);

      // 4. Real browser WebSocket connection to Mock Gemini Live RFC 6455 WS server
      suite.ai.enqueueVoiceResponse({
        inputTranscription: 'Make this page dark',
        outputTranscription: 'Handing that off to the agent.',
        toolCalls: [{ id: 'vc-1', name: 'hand_off_to_agent', args: { request: 'Make this page dark' } }]
      });

      const sidepanel = await harness.openSidePanel();
      const wsResult = await sidepanel.evaluate(async wsOrigin => {
        const runSession = (wsUrl: string, setupPayload: unknown, mode: 'full' | 'close-only' | 'oversized-tool-response') =>
          new Promise<{
            opened: boolean;
            messages: unknown[];
            closeCode: number;
            closeReason: string;
          }>(resolveSession => {
            const ws = new WebSocket(wsUrl);
            const messages: unknown[] = [];
            let opened = false;
            let sentTurn = false;
            let sentToolResp = false;
            let turnCompleteCount = 0;

            ws.addEventListener('open', () => {
              opened = true;
              ws.send(JSON.stringify(setupPayload));
            });

            ws.addEventListener('message', ev => {
              const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
              messages.push(parsed);

              if (mode === 'oversized-tool-response' && 'setupComplete' in parsed && !sentToolResp) {
                sentToolResp = true;
                ws.send(
                  JSON.stringify({
                    toolResponse: {
                      functionResponses: [{ id: 'vc-big', name: 'read_page', response: { text: 'x'.repeat(81_000) } }]
                    }
                  })
                );
                return;
              }

              if (mode === 'full' && 'setupComplete' in parsed && !sentTurn) {
                sentTurn = true;
                ws.send(JSON.stringify({ realtimeInput: { text: 'Make this page dark' } }));
              } else if (mode === 'full' && 'toolCall' in parsed && !sentToolResp) {
                sentToolResp = true;
                ws.send(
                  JSON.stringify({
                    toolResponse: {
                      functionResponses: [{ id: 'vc-1', name: 'hand_off_to_agent', response: { ok: true }, scheduling: 'WHEN_IDLE' }]
                    }
                  })
                );
              } else if (mode === 'full' && 'serverContent' in parsed) {
                const sc = parsed.serverContent as Record<string, unknown>;
                if (sc.turnComplete === true) {
                  turnCompleteCount += 1;
                  if (turnCompleteCount >= 2) {
                    ws.close(1000, 'done');
                  }
                }
              }
            });

            ws.addEventListener('close', ev => {
              resolveSession({ opened, messages, closeCode: ev.code, closeReason: ev.reason });
            });
          });

        const validUrl = `${wsOrigin}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=mock-live-key`;
        const validSetup = {
          setup: {
            model: 'models/gemini-3.8-live',
            generationConfig: { responseModalities: ['AUDIO'] },
            tools: [
              {
                functionDeclarations: [
                  {
                    name: 'hand_off_to_agent',
                    description: 'Delegate request to browser agent',
                    parameters: {
                      type: 'OBJECT',
                      properties: { request: { type: 'STRING' } },
                      required: ['request']
                    }
                  }
                ]
              }
            ]
          }
        };

        const validSession = await runSession(validUrl, validSetup, 'full');

        const invalidSchemaSession = await runSession(
          validUrl,
          {
            setup: {
              model: 'models/gemini-3.8-live',
              generationConfig: { responseModalities: ['AUDIO'] },
              tools: [
                {
                  functionDeclarations: [
                    {
                      name: 'bad_tool',
                      parameters: {
                        type: 'OBJECT',
                        additionalProperties: false
                      }
                    }
                  ]
                }
              ]
            }
          },
          'close-only'
        );

        const invalidModalitySession = await runSession(
          validUrl,
          {
            setup: {
              model: 'models/gemini-3.8-live',
              generationConfig: { responseModalities: ['TEXT'] }
            }
          },
          'close-only'
        );

        const oversizedToolResponseSession = await runSession(validUrl, validSetup, 'oversized-tool-response');

        return { validSession, invalidSchemaSession, invalidModalitySession, oversizedToolResponseSession };
      }, suite.ai.wsOrigin);

      expect(wsResult.validSession.opened).toBe(true);
      expect(wsResult.validSession.closeCode).toBe(1000);
      expect(wsResult.validSession.messages.some(m => typeof m === 'object' && m !== null && 'setupComplete' in m)).toBe(true);
      expect(
        wsResult.validSession.messages.some(m => {
          const rec = m as { toolCall?: { functionCalls?: Array<{ name: string }> } };
          return rec.toolCall?.functionCalls?.[0]?.name === 'hand_off_to_agent';
        })
      ).toBe(true);
      expect(
        wsResult.validSession.messages.some(m => {
          const rec = m as { serverContent?: { modelTurn?: { parts?: Array<{ inlineData?: { mimeType: string } }> } } };
          return rec.serverContent?.modelTurn?.parts?.[0]?.inlineData?.mimeType === 'audio/pcm;rate=24000';
        })
      ).toBe(true);
      expect(
        wsResult.validSession.messages.some(m => {
          const rec = m as { serverContent?: { outputTranscription?: { text?: string } } };
          return rec.serverContent?.outputTranscription?.text === 'Done.';
        })
      ).toBe(true);

      expect(wsResult.invalidSchemaSession.closeCode).toBe(1007);
      expect(wsResult.invalidSchemaSession.closeReason).toContain('additionalProperties');

      expect(wsResult.invalidModalitySession.closeCode).toBe(1007);
      expect(wsResult.invalidModalitySession.closeReason).toContain('responseModalities');

      expect(wsResult.oversizedToolResponseSession.closeCode).toBe(1007);
      expect(wsResult.oversizedToolResponseSession.closeReason).toContain('80k');

      // 5. Pipelined RFC 6455 frames after 1007 close must NOT be processed or overwrite closeReason
      const connCountBefore = suite.ai.wsConnections.length;
      const frameCountBefore = suite.ai.wsFrames.length;
      const encodeMaskedClientFrame = (opcode: number, text: string): Buffer => {
        const payload = Buffer.from(text, 'utf8');
        const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
        const masked = Buffer.alloc(payload.length);
        for (let i = 0; i < payload.length; i += 1) {
          masked[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
        }
        const header =
          payload.length < 126
            ? Buffer.from([0x80 | opcode, 0x80 | payload.length])
            : (() => {
                const h = Buffer.alloc(4);
                h[0] = 0x80 | opcode;
                h[1] = 0x80 | 126;
                h.writeUInt16BE(payload.length, 2);
                return h;
              })();
        return Buffer.concat([header, mask, masked]);
      };
      await new Promise<void>((resolvePipe, rejectPipe) => {
        const sock = createConnection({ host: '127.0.0.1', port: suite.ai.port }, () => {
          sock.write(
            `GET /ws/gemini-live?key=test HTTP/1.1\r\nHost: 127.0.0.1:${suite.ai.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
          );
        });
        let upgraded = false;
        sock.on('data', chunk => {
          if (!upgraded && chunk.toString('utf8').includes('101 Switching Protocols')) {
            upgraded = true;
            const frame1 = encodeMaskedClientFrame(
              0x1,
              JSON.stringify({ setup: { generationConfig: { responseModalities: ['AUDIO', 'TEXT'] } } })
            );
            const frame2 = encodeMaskedClientFrame(0x1, 'not-json');
            sock.write(Buffer.concat([frame1, frame2]));
          }
        });
        sock.on('end', () => resolvePipe());
        sock.on('close', () => resolvePipe());
        sock.on('error', rejectPipe);
      });
      const pipeConn = suite.ai.wsConnections[connCountBefore];
      const pipeInbound = suite.ai.wsFrames.slice(frameCountBefore).filter(f => f.direction === 'in');
      expect(pipeInbound).toHaveLength(1);
      expect(pipeConn?.closeCode).toBe(1007);
      expect(pipeConn?.closeReason).toContain('responseModalities');

      // 6. Corrupt manifest + extraHostPermissions must clean up temp dist dir with zero leak
      const badDistDir = mkdtempSync(join(tmpdir(), 'wk-e2e-bad-dist-'));
      writeFileSync(join(badDistDir, 'manifest.json'), '{ invalid json !!!', 'utf8');
      const wkDirsBefore = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('wk-e2e-dist-') || n.startsWith('wk-e2e-profile-')));
      let launchErr: unknown = null;
      try {
        await launchExtensionContext({
          distDir: badDistDir,
          extraHostPermissions: ['https://example.test/*'],
          serviceWorkerTimeoutMs: 2_000
        });
      } catch (err) {
        launchErr = err;
      } finally {
        rmSync(badDistDir, { recursive: true, force: true });
      }
      expect(launchErr).toBeInstanceOf(SyntaxError);
      const leakedWkDirs = readdirSync(tmpdir()).filter(
        n => (n.startsWith('wk-e2e-dist-') || n.startsWith('wk-e2e-profile-')) && !wkDirsBefore.has(n)
      );
      expect(leakedWkDirs).toEqual([]);

      // 7. Individual mock server close() calls are idempotent (concurrent + repeated)
      const disposableSuite = await startMockSuite();
      await Promise.all([disposableSuite.web.close(), disposableSuite.web.close()]);
      await disposableSuite.web.close();
      await Promise.all([disposableSuite.forum.close(), disposableSuite.forum.close()]);
      await disposableSuite.forum.close();
      await Promise.all([disposableSuite.ai.close(), disposableSuite.ai.close()]);
      await disposableSuite.ai.close();

      expect(harness.pageErrors).toEqual([]);
      expect(harness.consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });
});
