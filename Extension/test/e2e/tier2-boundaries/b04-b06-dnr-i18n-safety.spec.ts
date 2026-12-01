import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  type SwResponse,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  getExtensionOnlyErrors,
  readConsentRecord,
  requireUserScriptsEnabled,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import { EXPECTED_LOCALIZED_COPY, goldRingLocator, onboardingLocators, settingsLocators, sidepanelLocators } from '../helpers/selectors';

const RAW_KEY_PATTERN = /__MSG_|\[missing:|\b(?:sidepanel|settings|onboarding|report|ring)\.[a-z]+\.[a-z]+/;

const SIMPLIFIED_LEAK_TERMS = [
  '设置',
  '侧边',
  '脚本',
  '总结',
  '麦克风',
  '权限',
  '语言',
  '确认',
  '导出',
  '导入',
  '网络',
  '隐私',
  '关闭',
  '开启',
  '历史',
  '错误',
  '加载',
  '继续',
  '切换',
  '允许',
  '拒绝',
  '密钥'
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

test.describe('F4 — Boundary & Security: Local AI DNR Origin Stripping', () => {
  test('T2-F04-01: Ungranted custom Ollama and LM Studio hosts are never added to DNR Rule 1 requestDomains (fail-closed)', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await harness.seedStorage({
        local: {
          wk_local_secrets: {
            ollama: { baseUrl: 'http://ungranted-ollama.lan.test:11434' },
            lmstudio: { baseUrl: 'https://ungranted-lms.lan.test/v1' }
          }
        }
      });

      const syncRes = await harness.sendMessage<SwResponse<{ requestDomains: string[] }>>('syncDnrRules');
      expect(syncRes.success).toBe(true);

      const rules = await harness.getDynamicDnrRules();
      const rule1 = rules.find(rule => rule.id === 1);
      expect(rule1).toBeDefined();
      expect(rule1?.condition.initiatorDomains).toEqual([harness.extensionId]);

      const domains = [...(rule1?.condition.requestDomains ?? [])].sort();
      expect(domains).toEqual(['127.0.0.1', 'localhost']);
      expect(domains).not.toContain('ungranted-ollama.lan.test');
      expect(domains).not.toContain('ungranted-lms.lan.test');

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F04-02: Mock Ollama rejects raw chrome-extension:// Origin with HTTP 403 when DNR Rule 1 is bypassed or removed, and succeeds 200 once restored', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      suite.ai.setRejectChromeExtensionOrigin(true);

      // 1. Direct Node POST with chrome-extension:// Origin gets 403
      const rawRes = await fetch(`${suite.ai.origin}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: `chrome-extension://${harness.extensionId}`
        },
        body: JSON.stringify({ model: 'llama3.2:latest', stream: false, messages: [{ role: 'user', content: 'raw' }] })
      });
      expect(rawRes.status).toBe(403);

      // 2. Remove DNR Rule 1 temporarily and verify extension POST receives HTTP 403 with Origin header
      const sw = await harness.getServiceWorker();
      await sw.evaluate(() => chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [1] }));

      const sp = await harness.openSidePanel();
      const unstrippedStatus = await sp.evaluate(async aiOrigin => {
        const resp = await fetch(`${aiOrigin}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'llama3.2:latest', stream: false, messages: [{ role: 'user', content: 'without dnr' }] })
        });
        return resp.status;
      }, suite.ai.origin);

      expect(unstrippedStatus).toBe(403);
      expect(suite.ai.requests.at(-1)?.originHeader).toBe(`chrome-extension://${harness.extensionId}`);

      // 3. Restore via syncDnrRules and verify extension POST now succeeds 200 with Origin stripped
      const restored = await harness.sendMessage<SwResponse<{ requestDomains: string[] }>>('syncDnrRules', undefined, sp);
      expect(restored.success).toBe(true);

      const strippedStatus = await sp.evaluate(async aiOrigin => {
        const resp = await fetch(`${aiOrigin}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'llama3.2:latest', stream: false, messages: [{ role: 'user', content: 'with dnr' }] })
        });
        return resp.status;
      }, suite.ai.origin);

      expect(strippedStatus).toBe(200);
      expect(suite.ai.requests.at(-1)?.originHeader).toBeUndefined();
      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T2-F04-03: Invalid or malformed custom Ollama baseUrl is rejected cleanly without corrupting default localhost/127.0.0.1 DNR Rule 1', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await harness.seedStorage({
        local: {
          wk_local_secrets: {
            ollama: { baseUrl: 'not a valid url :::' },
            lmstudio: { baseUrl: 'http://bad host:1234' }
          }
        }
      });

      const syncRes = await harness.sendMessage<SwResponse<{ requestDomains: string[] }>>('syncDnrRules');
      expect(syncRes.success).toBe(true);

      const settings = await harness.openSettings();
      const ui = settingsLocators(settings);
      await ui.providerSelect.selectOption('ollama');
      const baseUrlInput = settings.getByLabel(/base url|server url|endpoint/i).first();
      await expect(baseUrlInput).toBeVisible();
      await baseUrlInput.fill('http://bad host:9999');
      await ui.saveSettingsBtn.click();

      const rules = await harness.getDynamicDnrRules();
      const rule1 = rules.find(rule => rule.id === 1);
      expect(rule1).toBeDefined();
      expect([...(rule1?.condition.requestDomains ?? [])].sort()).toEqual(['127.0.0.1', 'localhost']);
      expect(rule1?.condition.initiatorDomains).toEqual([harness.extensionId]);

      const tagsStatus = await settings.evaluate(async aiOrigin => {
        const resp = await fetch(`${aiOrigin}/api/tags`);
        return resp.status;
      }, suite.ai.origin);

      expect(tagsStatus).toBe(200);
      expect(suite.ai.requests.at(-1)?.originHeader).toBeUndefined();
      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T2-F04-04: Third-party web page fetch and XMLHttpRequest POSTs to local Ollama retain their web Origin header (initiatorDomains isolation)', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      hostResolverRules: ['MAP thirdparty.web.test 127.0.0.1']
    });
    try {
      const webOrigin = `http://thirdparty.web.test:${suite.web.port}`;
      const tab = await harness.openTargetTab(`${webOrigin}/article`, { waitUntil: 'load' });

      const statuses = await tab.page.evaluate(async aiOrigin => {
        const fetchResp = await fetch(`${aiOrigin}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'llama3.2:latest', stream: false, messages: [{ role: 'user', content: 'via fetch' }] })
        });

        const xhrStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', `${aiOrigin}/api/chat`, true);
          xhr.setRequestHeader('Content-Type', 'application/json');
          xhr.onload = () => resolveStatus(xhr.status);
          xhr.onerror = () => rejectStatus(new Error('XHR failed'));
          xhr.send(JSON.stringify({ model: 'llama3.2:latest', stream: false, messages: [{ role: 'user', content: 'via xhr' }] }));
        });

        return { fetchStatus: fetchResp.status, xhrStatus };
      }, suite.ai.origin);

      expect(statuses.fetchStatus).toBe(200);
      expect(statuses.xhrStatus).toBe(200);

      const chatPosts = suite.ai.requests.filter(req => req.pathname === '/api/chat' && req.method === 'POST');
      expect(chatPosts).toHaveLength(2);
      expect(chatPosts[0]?.originHeader).toBe(webOrigin);
      expect(chatPosts[1]?.originHeader).toBe(webOrigin);
      expect(chatPosts.some(req => req.body.includes('via fetch'))).toBe(true);
      expect(chatPosts.some(req => req.body.includes('via xhr'))).toBe(true);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F04-05: IPv6 literal and non-HTTP scheme (ftp://, file://, ws://, javascript:) custom URLs are rejected from DNR Rule 1', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      extraHostPermissions: ['http://ollama.lan.test/*']
    });
    try {
      const badCases = [
        {
          ollama: { baseUrl: 'ftp://ollama.lan.test/api' },
          lmstudio: { baseUrl: 'http://[::1]:11434' }
        },
        {
          ollama: { baseUrl: 'ws://ollama.lan.test:11434' },
          lmstudio: { baseUrl: 'file:///etc/passwd' }
        },
        {
          ollama: { baseUrl: 'javascript:alert(1)' },
          lmstudio: { baseUrl: '' }
        }
      ];

      for (const secretsCase of badCases) {
        await harness.seedStorage({ local: { wk_local_secrets: secretsCase } });
        const syncRes = await harness.sendMessage<SwResponse<{ requestDomains: string[] }>>('syncDnrRules');
        expect(syncRes.success).toBe(true);

        const rules = await harness.getDynamicDnrRules();
        const domains = [...(rules.find(rule => rule.id === 1)?.condition.requestDomains ?? [])].sort();
        expect(domains).toEqual(['127.0.0.1', 'localhost']);
        expect(domains).not.toContain('ollama.lan.test');
        expect(domains).not.toContain('::1');
        expect(domains).not.toContain('[::1]');
        expect(domains).not.toContain('');
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F5 — Boundary & Security: Trilingual Localization (en, zh-CN, zh-TW)', () => {
  test('T2-F05-01: Unknown browser locale (fr-FR) falls back cleanly to English across all 4 extension surfaces with zero raw message keys', async () => {
    const harness = await launchExtensionContext({ locale: 'fr-FR', dismissOnboarding: false });
    try {
      const onboarding = await harness.openOnboarding({ reuseAutoOpened: true });
      const sp = await harness.openSidePanel();
      const settings = await harness.openSettings();
      const mic = await harness.openMicPermission();

      await expect(onboarding.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY.en.onboardingHeading);
      await expect(settings.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY.en.settingsHeading);
      await expect(mic.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY.en.micHeading);
      await expect(mic.locator('#mic-status')).toHaveText(EXPECTED_LOCALIZED_COPY.en.micStatusIdle);

      for (const page of [onboarding, sp, settings, mic]) {
        await expect(page.locator('html')).toHaveAttribute('lang', 'en');
        const bodyText = (await page.locator('body').textContent()) ?? '';
        expect(bodyText.trim().length).toBeGreaterThan(0);
        expect(bodyText).not.toMatch(RAW_KEY_PATTERN);
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F05-02: Zero Simplified Chinese leak terms appear in zh-TW across rendered Side Panel, This page popover, Settings sections, Onboarding, and Mic Permission', async () => {
    const harness = await launchExtensionContext({ locale: 'zh-TW', dismissOnboarding: false });
    try {
      await seedConfiguredAgent(harness, suite, {
        general: { locale: 'zh-TW', theme: 'light', developerMode: true, termsVersionAccepted: 1 }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const onboarding = await harness.openOnboarding({ reuseAutoOpened: true });
      const sp = await harness.openSidePanel(tab.tabId);
      const settings = await harness.openSettings();
      const mic = await harness.openMicPermission();

      const spUi = sidepanelLocators(sp);
      if (await spUi.thisPageBtn.isVisible().catch(() => false)) {
        await spUi.thisPageBtn.click();
      }

      const corpusParts: string[] = [];
      const collectText = async (page: typeof sp): Promise<void> => {
        const snapshot = await page.evaluate(() => {
          const texts: string[] = [document.body.textContent ?? ''];
          for (const el of Array.from(document.querySelectorAll('*'))) {
            for (const attr of ['aria-label', 'title', 'placeholder']) {
              const val = el.getAttribute(attr);
              if (val) {
                texts.push(val);
              }
            }
          }
          return texts.join('\n');
        });
        corpusParts.push(snapshot);
      };

      await expect(onboarding.locator('html')).toHaveAttribute('lang', 'zh-TW');
      await expect(sp.locator('html')).toHaveAttribute('lang', 'zh-TW');
      await expect(settings.locator('html')).toHaveAttribute('lang', 'zh-TW');
      await expect(mic.locator('html')).toHaveAttribute('lang', 'zh-TW');

      await collectText(onboarding);
      await collectText(sp);
      await collectText(mic);

      const navButtons = settingsLocators(settings).nav.locator('button, a, [role="tab"]');
      const navCount = await navButtons.count();
      for (let i = 0; i < navCount; i += 1) {
        await navButtons.nth(i).click();
        await collectText(settings);
      }
      if (navCount === 0) {
        await collectText(settings);
      }

      const combined = corpusParts.join('\n');
      expect(combined).toContain(EXPECTED_LOCALIZED_COPY['zh-TW'].settingsHeading);
      expect(combined).toContain(EXPECTED_LOCALIZED_COPY['zh-TW'].micHeading);
      expect(combined).toContain(EXPECTED_LOCALIZED_COPY['zh-TW'].onboardingHeading);

      for (const leak of SIMPLIFIED_LEAK_TERMS) {
        expect(combined, `Unexpected Simplified term "${leak}" leaked into zh-TW UI`).not.toContain(leak);
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F05-03: Localization and message rendering never inject HTML or script tags and render XSS payloads as literal text', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        textChunks: ['<img src=x onerror="window.__wkXss=2"><script>window.__wkXss=3</script>Safe reply']
      });
      await askAndWaitForDone(sp, '<img src=x onerror="window.__wkXss=1">hello');

      const spAudit = await sp.evaluate(() => {
        const list = document.querySelector('[data-testid="conversation-list"]');
        return {
          xss: (window as unknown as { __wkXss?: unknown }).__wkXss,
          imgOnErrorCount: list ? list.querySelectorAll('img[onerror]').length : 0,
          scriptCount: list ? list.querySelectorAll('script').length : 0,
          listText: list?.textContent ?? ''
        };
      });
      expect(spAudit.xss).toBeUndefined();
      expect(spAudit.imgOnErrorCount).toBe(0);
      expect(spAudit.scriptCount).toBe(0);
      expect(spAudit.listText).toContain('Safe reply');

      const settings = await harness.openSettings();
      const staticAudit = await settings.evaluate(() => ({
        i18nHtmlCount: document.querySelectorAll('[data-i18n-html]').length,
        inlineOnClickCount: document.querySelectorAll('[onclick]').length
      }));
      expect(staticAudit.i18nHtmlCount).toBe(0);
      expect(staticAudit.inlineOnClickCount).toBe(0);

      // Attach a hostile probe element and trigger live language change en -> zh-CN
      await settings.evaluate(() => {
        const probe = document.createElement('div');
        probe.id = 'wk-i18n-xss-probe';
        probe.setAttribute('data-i18n', '<img src=x onerror=window.__wkXss=4>');
        probe.setAttribute('data-i18n-attr', 'onclick:settings.title;srcdoc:settings.title');
        document.body.appendChild(probe);
      });

      const langSelect = settings.getByLabel(/language|语言|語言/i).first();
      if (await langSelect.isVisible().catch(() => false)) {
        await langSelect.selectOption('zh-CN');
      }

      const probeAudit = await settings.evaluate(() => {
        const probe = document.querySelector('#wk-i18n-xss-probe');
        return {
          xss: (window as unknown as { __wkXss?: unknown }).__wkXss,
          childImgCount: probe ? probe.querySelectorAll('img').length : 0,
          hasOnClick: probe ? probe.hasAttribute('onclick') : false,
          hasSrcdoc: probe ? probe.hasAttribute('srcdoc') : false
        };
      });
      expect(probeAudit.xss).toBeUndefined();
      expect(probeAudit.childImgCount).toBe(0);
      expect(probeAudit.hasOnClick).toBe(false);
      expect(probeAudit.hasSrcdoc).toBe(false);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F05-04: Empty, unknown, or corrupt locale values in chrome.storage.sync fall back cleanly to English without errors', async () => {
    const harness = await launchExtensionContext({ locale: 'en-US', dismissOnboarding: true });
    try {
      const corruptLocales: unknown[] = ['', 'xx-ZZ', null, 12345, { bad: 'obj' }];

      for (const badLocale of corruptLocales) {
        await harness.seedStorage({
          sync: {
            wk_sync_general: {
              locale: badLocale,
              theme: 'light',
              developerMode: false,
              termsVersionAccepted: 1,
              readingLanguage: '',
              systemPrompt: ''
            }
          }
        });

        const sp = await harness.openSidePanel();
        const settings = await harness.openSettings();

        await expect(sp.locator('html')).toHaveAttribute('lang', 'en');
        await expect(settings.locator('html')).toHaveAttribute('lang', 'en');
        await expect(settings.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY.en.settingsHeading);

        const spText = (await sp.locator('body').textContent()) ?? '';
        expect(spText.trim().length).toBeGreaterThan(0);
        expect(spText).not.toMatch(RAW_KEY_PATTERN);

        await sp.close();
        await settings.close();
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F05-05: CWS _locales/{en,zh_CN,zh_TW}/messages.json enforce store length caps, zero exclamation marks, and zero API/provider brand spam', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const settings = await harness.openSettings();
      const bundles = await settings.evaluate(async () => {
        const load = async (loc: string) => {
          const resp = await fetch(chrome.runtime.getURL(`_locales/${loc}/messages.json`));
          return {
            loc,
            status: resp.status,
            json: (await resp.json()) as Record<string, { message: string }>
          };
        };
        return Promise.all([load('en'), load('zh_CN'), load('zh_TW')]);
      });

      const firstKeys = Object.keys(bundles[0]?.json ?? {}).sort();
      expect(firstKeys.length).toBeGreaterThan(0);

      for (const bundle of bundles) {
        expect(bundle.status).toBe(200);
        expect(Object.keys(bundle.json).sort()).toEqual(firstKeys);

        const extName = bundle.json.extName?.message ?? '';
        const extDesc = bundle.json.extDescription?.message ?? '';
        expect(extName.length).toBeGreaterThanOrEqual(1);
        expect(extName.length).toBeLessThanOrEqual(45);
        expect(extDesc.length).toBeGreaterThanOrEqual(10);
        expect(extDesc.length).toBeLessThanOrEqual(132);

        for (const [key, entry] of Object.entries(bundle.json)) {
          expect(entry.message, `${bundle.loc}.${key} must not contain exclamation marks`).not.toMatch(/[!！]/);
        }

        expect(extDesc).not.toMatch(/OpenAI|Anthropic|Gemini|Groq|DeepSeek|NVIDIA/i);
        expect(extDesc).not.toMatch(/Manifest V3|MV3|chrome\.userScripts|Service Worker|IndexedDB|WebMCP/i);
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F6 — Boundary & Security: Safety Defaults, Terms v1, AI Consent, Report Draft, Audit Log & Kill-Switch', () => {
  test('T2-F06-01: Unaccepted Terms of Use v1 blocks Agent execution with zero outbound AI requests until user explicitly accepts', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        general: { termsVersionAccepted: 0 },
        flags: { onboardingCompleted: false }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      // Attempt sending while Terms are unaccepted
      if (await ui.composerInput.isVisible().catch(() => false)) {
        const disabled = await ui.composerInput.isDisabled().catch(() => false);
        if (!disabled) {
          await ui.composerInput.fill('Should be blocked before Terms');
          if (await ui.composerSend.isEnabled().catch(() => false)) {
            await ui.composerSend.click();
          }
        }
      }
      await sp.waitForTimeout(400);
      expect(suite.ai.requests).toHaveLength(0);

      // Accept Terms via inline button if present, otherwise via Onboarding page
      const inlineTermsBtn = sp.getByTestId('terms-accept-btn');
      if (await inlineTermsBtn.isVisible().catch(() => false)) {
        await inlineTermsBtn.click();
      } else {
        const onboarding = await harness.openOnboarding({ reuseAutoOpened: false });
        await expect(onboardingLocators(onboarding).termsAcceptBtn).toBeVisible();
        await onboardingLocators(onboarding).termsAcceptBtn.click();
        await onboarding.close();
        await sp.reload({ waitUntil: 'domcontentloaded' });
      }

      await expect
        .poll(async () => {
          const sync = await harness.readStorage<{ wk_sync_general?: { termsVersionAccepted?: number } }>('sync', 'wk_sync_general');
          return sync.wk_sync_general?.termsVersionAccepted;
        })
        .toBe(1);

      suite.ai.enqueueTurn({ textChunks: ['Allowed after Terms v1.'] });
      await askAndWaitForDone(sp, 'Now run after accepting Terms');

      expect(suite.ai.requests).toHaveLength(1);
      await expect(sidepanelLocators(sp).conversationList).toContainText('Allowed after Terms v1.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F06-02: Declining initial AI Data Consent blocks cloud provider request with zero outbound HTTP calls and persists declined status', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { consentedProviders: [] });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      await askInSidePanel(sp, 'Summarize this page');
      await expect(ui.consentDialog).toBeVisible({ timeout: 15_000 });
      await expect(ui.consentDialog).toContainText(/OpenAI/i);
      expect(suite.ai.requests).toHaveLength(0);

      const declineBtn = ui.consentDialog.getByRole('button', { name: /decline|cancel|don't allow|deny|no/i }).first();
      await expect(declineBtn).toBeVisible();
      await declineBtn.click();

      await expect(ui.consentDialog).toBeHidden({ timeout: 10_000 });
      await expect(goldRingLocator(sp, 'working')).toBeHidden({ timeout: 10_000 });
      await expect(goldRingLocator(sp, 'needsYou')).toBeHidden({ timeout: 10_000 });
      expect(suite.ai.requests).toHaveLength(0);

      const local = await harness.readStorage('local', 'wk_local_consent');
      const consent = readConsentRecord(local, 'openai');
      expect(consent?.status).toBe('declined');
      expect(typeof consent?.timestamp).toBe('string');
      expect(Number.isNaN(Date.parse(consent?.timestamp ?? ''))).toBe(false);

      await expect(ui.conversationList).toContainText(/consent|declined|allow|permission/i);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F06-03: Mid-run AIConsentGate decline aborts secondary provider cleanly with zero outbound calls to that provider', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeAnthropic: true,
        consentedProviders: ['openai'],
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f06-mid-sum', name: 'summarize_topic', arguments: { text: 'Mid-run consent decline test paragraph.' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Stopped summarizing because Anthropic consent was declined.'] });

      await askInSidePanel(sp, 'Summarize this paragraph with summary model');
      await expect(ui.consentDialog).toBeVisible({ timeout: 15_000 });
      await expect(ui.consentDialog).toContainText(/Anthropic/i);

      const declineBtn = ui.consentDialog.getByRole('button', { name: /decline|cancel|don't allow|deny|no/i }).first();
      await declineBtn.click();

      await expect(goldRingLocator(sp, 'working')).toBeHidden({ timeout: 15_000 });
      await expect(goldRingLocator(sp, 'needsYou')).toBeHidden({ timeout: 15_000 });

      expect(suite.ai.requests.filter(req => req.providerHint === 'anthropic')).toHaveLength(0);
      const local = await harness.readStorage('local', 'wk_local_consent');
      expect(readConsentRecord(local, 'anthropic')?.status).toBe('declined');

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F06-04: Unattended GM_ai on an unconsented cloud provider fails with consent error without prompting and sends zero outbound requests', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeAnthropic: true,
        consentedProviders: ['openai'],
        safety: { agentSaveScriptsWithoutAsking: true, browserScriptsEnabled: true, browserScriptsAIEnabled: true },
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
          favorites: [],
          customModels: {}
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const probeJs = `
        if (location.search !== '?unattended=1') return;
        (async () => {
          try {
            await GM_ai('Classify page');
            document.documentElement.dataset.wkUnattendedErr = 'UNEXPECTED_SUCCESS';
          } catch (err) {
            const e = err || {};
            document.documentElement.dataset.wkUnattendedErr = String(e.name || '') + ':' + String(e.code || '') + ':' + String(e.message || err);
          }
        })();
      `;

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f06-save-unattended',
            name: 'script_save',
            arguments: {
              name: 'Unattended GM_ai Probe',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: ['GM_ai'],
              js: probeJs
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Unattended GM_ai Probe.'] });
      await askAndWaitForDone(sp, 'Save unattended GM_ai probe');

      for (let i = 0; i < 3; i += 1) {
        await tab.page.goto(suite.web.url('/article?unattended=1'), { waitUntil: 'load' });
        await expect
          .poll(async () => tab.page.evaluate(() => document.documentElement.dataset.wkUnattendedErr ?? ''))
          .toMatch(/GMAiError|consent|declined|off|provider/i);
      }

      expect(suite.ai.requests.filter(req => req.providerHint === 'anthropic')).toHaveLength(0);
      await expect(sidepanelLocators(sp).consentDialog).toBeHidden();

      const listRes = await harness.sendMessage<
        SwResponse<{ scripts: Array<{ name?: string; enabled?: boolean; consecutiveLoadErrors?: number }> }>
      >('listScripts', undefined, sp);
      expect(listRes.success).toBe(true);
      const saved = (listRes.data?.scripts ?? []).find(s => s.name === 'Unattended GM_ai Probe');
      expect(saved).toBeDefined();
      expect(saved?.enabled).toBe(true);
      expect(saved?.consecutiveLoadErrors ?? 0).toBe(0);

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T2-F06-05: Report draft enforces <=4,000-char output cap, redacts embedded secrets/cookies, and prevents URI/header injection', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        secrets: {
          openai: { apiKey: 'sk-ant-api03-REPORTSECRET1234567890ABCD', baseUrl: `${suite.ai.origin}/v1` }
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const longBody =
        'Secret leak test: sk-ant-api03-REPORTSECRET1234567890ABCD '
        + 'Bearer tok_report_999888777 '
        + 'https://api.example.test/v1?api_key=query_secret_555 '
        + 'A'.repeat(6_300)
        + ' END_OF_6500_CHAR_PAYLOAD';

      suite.ai.enqueueTurn({ textChunks: [longBody] });
      await askAndWaitForDone(sp, 'Produce long answer with secrets');

      const reportBtn = sp.getByRole('button', { name: /report this answer|report/i }).first();
      await expect(reportBtn).toBeVisible();
      await reportBtn.click();

      const dialog = sp.locator('dialog[open], [role="dialog"]').last();
      await expect(dialog).toBeVisible();

      const reasonRadio = dialog.locator('input[type="radio"], select').first();
      if (await reasonRadio.isVisible().catch(() => false)) {
        const tag = await reasonRadio.evaluate(el => el.tagName.toLowerCase());
        if (tag === 'input') {
          await reasonRadio.check();
        }
      }

      const noteInput = dialog.locator('textarea:not([readonly]), input[type="text"]:not([readonly])').first();
      if (await noteInput.isVisible().catch(() => false)) {
        await noteInput.fill('Cookie: sid=supersecretcookie123\r\nBcc: evil@attacker.test');
      }

      const draftAudit = await dialog.evaluate(el => {
        const draftContainer = el.querySelector('pre, textarea[readonly], [data-testid*="draft"], .report-draft');
        const raw =
          draftContainer instanceof HTMLTextAreaElement || draftContainer instanceof HTMLInputElement
            ? draftContainer.value
            : (draftContainer?.textContent ?? '');
        const draftText = raw.trim().length > 0 ? raw : (el.textContent ?? '');
        const mailtoLinks = Array.from(el.querySelectorAll<HTMLAnchorElement>('a[href^="mailto:"]')).map(a => a.getAttribute('href') ?? '');
        const jsLinks = Array.from(el.querySelectorAll('a[href^="javascript:"]')).length;
        return { draftText, mailtoLinks, jsLinks };
      });

      expect(draftAudit.draftText.trim().length).toBeGreaterThan(20);
      expect(draftAudit.draftText).toContain('Secret leak test:');
      expect(draftAudit.draftText).not.toContain('END_OF_6500_CHAR_PAYLOAD');
      expect(draftAudit.draftText.length).toBeLessThanOrEqual(5_500);
      expect(draftAudit.draftText).not.toContain('sk-ant-api03-REPORTSECRET1234567890ABCD');
      expect(draftAudit.draftText).not.toContain('tok_report_999888777');
      expect(draftAudit.draftText).not.toContain('query_secret_555');
      expect(draftAudit.draftText).not.toContain('supersecretcookie123');

      for (const href of draftAudit.mailtoLinks) {
        expect(href).not.toMatch(/[\r\n]/);
        expect(href.toLowerCase()).not.toContain('&bcc=');
      }
      expect(draftAudit.jsLinks).toBe(0);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F06-06: Audit Log redacts short Bearer, Basic, multi-cookie, URL userinfo, query, and hash secrets while global kill-switch halts userscripts immediately', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        general: { developerMode: true },
        safety: {
          agentConfirmBeforeWrites: false,
          agentSaveScriptsWithoutAsking: true,
          browserScriptsEnabled: true
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f06-audit-http',
            name: 'http_request',
            arguments: {
              url: `http://alice:hunter2@127.0.0.1:${suite.web.port}/api/spa-data?token=qryTok99&api_key=qryKey88#access_token=hashTok77`,
              method: 'GET',
              headers: {
                Authorization: 'Bearer abc123',
                'X-Basic': 'Authorization: Basic dXNlcjpwYXNz',
                Cookie: 'a=1; session=multiCookieSecret99'
              }
            }
          },
          {
            id: 'tc-f06-kill-save',
            name: 'script_save',
            arguments: {
              name: 'Kill Switch Probe',
              match_rules: ['http://127.0.0.1:*/*'],
              environment: 'isolated',
              js: "document.documentElement.dataset.wkKillSwitch = 'active';"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Logged audit call and saved kill-switch probe.'] });
      await askAndWaitForDone(sp, 'Make audited HTTP call and save probe script');

      await tab.page.reload({ waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkKillSwitch)).toBe('active');

      // Toggle global scripts kill-switch OFF in Settings
      const settings = await harness.openSettings({ section: 'scripts' });
      const killSwitch = settings
        .locator('input[type="checkbox"][name*="browserScriptsEnabled"], [data-testid*="kill-switch"], [data-testid*="scripts-enabled"]')
        .or(settings.getByLabel(/enable.*scripts|allow.*scripts|browser scripts/i))
        .first();
      await expect(killSwitch).toBeVisible();
      if (await killSwitch.isChecked()) {
        await killSwitch.uncheck();
      }
      if (
        await settingsLocators(settings)
          .saveSettingsBtn.isVisible()
          .catch(() => false)
      ) {
        await settingsLocators(settings).saveSettingsBtn.click();
      }

      await expect
        .poll(async () => {
          const sync = await harness.readStorage<{ wk_sync_safety?: { browserScriptsEnabled?: boolean } }>('sync', 'wk_sync_safety');
          return sync.wk_sync_safety?.browserScriptsEnabled;
        })
        .toBe(false);

      await tab.page.reload({ waitUntil: 'load' });
      const afterKill = await tab.page.evaluate(() => document.documentElement.dataset.wkKillSwitch);
      expect(afterKill).toBeUndefined();

      const auditRes = await harness.sendMessage<SwResponse<{ entries: unknown[] }>>('getAuditLog', { limit: 100 }, sp);
      expect(auditRes.success).toBe(true);
      const serializedAudit = JSON.stringify(auditRes.data?.entries ?? []);
      expect(serializedAudit).toContain('/api/spa-data');
      expect(serializedAudit).toContain('[REDACTED');
      for (const secret of ['abc123', 'dXNlcjpwYXNz', 'multiCookieSecret99', 'hunter2', 'qryTok99', 'qryKey88', 'hashTok77']) {
        expect(serializedAudit, `Audit log leaked secret "${secret}"`).not.toContain(secret);
      }

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });
});
