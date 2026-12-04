import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  type SwResponse,
  approveConsentDialog,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  readConsentRecord,
  requireUserScriptsEnabled,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import { EXPECTED_LOCALIZED_COPY, goldRingLocator, onboardingLocators, settingsLocators, sidepanelLocators } from '../helpers/selectors';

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

test.describe('F4 — Local AI DNR Origin Stripping', () => {
  test('T1-F04-01: Install registers idempotent dynamic DNR Rule 1 stripping Origin for localhost/127.0.0.1 scoped to extension initiator', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const rulesBefore = await harness.getDynamicDnrRules();
      expect(rulesBefore.filter(r => r.id === 1)).toHaveLength(1);

      await harness.sendMessage<SwResponse>('syncDnrRules');
      await harness.sendMessage<SwResponse>('syncDnrRules');

      const rulesAfter = await harness.getDynamicDnrRules();
      const matching = rulesAfter.filter(r => r.id === 1);
      expect(matching).toHaveLength(1);

      const rule1 = matching[0];
      expect(rule1).toBeDefined();
      expect(rule1?.action.type).toBe('modifyHeaders');
      expect(rule1?.action.requestHeaders).toEqual(
        expect.arrayContaining([expect.objectContaining({ header: 'origin', operation: 'remove' })])
      );
      expect(rule1?.condition.requestDomains).toEqual(expect.arrayContaining(['localhost', '127.0.0.1']));
      expect(rule1?.condition.initiatorDomains).toEqual([harness.extensionId]);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F04-02: End-to-end Ollama Agent chat and /api/tags succeed against strict Origin-checking server without 403', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      suite.ai.setRejectChromeExtensionOrigin(true);
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        includeOllama: true,
        consentedProviders: [],
        roles: {
          agent: { providerId: 'ollama', modelId: 'llama3.2:latest' },
          summary: { providerId: 'ollama', modelId: 'llama3.2:latest' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      suite.ai.enqueueTurn({ textChunks: ['Ollama ', 'local ', 'answer.'] });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      await askAndWaitForDone(sp, 'Say hi locally');
      await expect(sidepanelLocators(sp).consentDialog).toBeHidden();
      await expect(sidepanelLocators(sp).conversationList).toContainText('Ollama local answer.');

      const ollamaChat = suite.ai.requests.find(r => r.pathname === '/api/chat' && r.providerHint === 'ollama');
      expect(ollamaChat).toBeDefined();
      expect(ollamaChat?.originHeader).toBeUndefined();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F04-03: End-to-end LM Studio OpenAI-compatible local catalog and chat strip Origin cleanly', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        includeLmStudio: true,
        consentedProviders: [],
        roles: {
          agent: { providerId: 'lmstudio', modelId: 'local-model' },
          summary: { providerId: 'lmstudio', modelId: 'local-model' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      const settings = await harness.openSettings();
      await settingsLocators(settings).providerSelect.selectOption('lmstudio');
      const refreshBtn = settings.getByRole('button', { name: /refresh models|load models|fetch models/i }).first();
      await expect(refreshBtn).toBeVisible();
      await refreshBtn.click();
      await expect.poll(() => suite.ai.requests.some(r => r.pathname === '/v1/models')).toBe(true);

      suite.ai.enqueueTurn({ textChunks: ['LM Studio ', 'streamed reply.'] });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await askAndWaitForDone(sp, 'Test LM Studio');

      await expect(sidepanelLocators(sp).consentDialog).toBeHidden();
      await expect(sidepanelLocators(sp).conversationList).toContainText('LM Studio streamed reply.');

      const modelsReq = suite.ai.requests.find(r => r.pathname === '/v1/models');
      const chatReq = suite.ai.requests.find(r => r.pathname === '/v1/chat/completions');
      expect(modelsReq?.originHeader).toBeUndefined();
      expect(chatReq?.originHeader).toBeUndefined();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F04-04: Granted custom LAN Ollama host is dynamically added to DNR Rule 1 and receives stripped Origin', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      hostResolverRules: ['MAP ollama.lan.test 127.0.0.1'],
      extraHostPermissions: ['http://ollama.lan.test/*']
    });
    try {
      const customBaseUrl = `http://ollama.lan.test:${suite.ai.port}`;
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        secrets: { ollama: { baseUrl: customBaseUrl } },
        consentedProviders: ['ollama'],
        roles: {
          agent: { providerId: 'ollama', modelId: 'llama3.2:latest' },
          summary: { providerId: 'ollama', modelId: 'llama3.2:latest' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      const settings = await harness.openSettings();
      await settingsLocators(settings).providerSelect.selectOption('ollama');
      const baseUrlInput = settings.getByLabel(/base url|server url|endpoint/i).first();
      await expect(baseUrlInput).toBeVisible();
      await baseUrlInput.fill(customBaseUrl);
      await settingsLocators(settings).saveSettingsBtn.click();

      await expect
        .poll(async () => {
          const rules = await harness.getDynamicDnrRules();
          return rules.find(r => r.id === 1)?.condition.requestDomains ?? [];
        })
        .toEqual(expect.arrayContaining(['localhost', '127.0.0.1', 'ollama.lan.test']));

      suite.ai.enqueueTurn({ textChunks: ['Custom LAN Ollama works.'] });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await askAndWaitForDone(sp, 'Ping LAN Ollama');

      await expect(sidepanelLocators(sp).conversationList).toContainText('Custom LAN Ollama works.');
      const lanReq = suite.ai.requests.find(r => r.pathname === '/api/chat');
      expect(lanReq?.headers.host).toBe(`ollama.lan.test:${suite.ai.port}`);
      expect(lanReq?.originHeader).toBeUndefined();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F04-05: DNR initiatorDomains scoping preserves Origin header on normal web page fetches to 127.0.0.1', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      hostResolverRules: ['MAP untrusted-web.test 127.0.0.1']
    });
    try {
      const tab = await harness.openTargetTab(`http://untrusted-web.test:${suite.web.port}/article`, { waitUntil: 'load' });
      const status = await tab.page.evaluate(async aiOrigin => {
        const resp = await fetch(`${aiOrigin}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'llama3.2:latest', stream: false, messages: [{ role: 'user', content: 'from web' }] })
        });
        return resp.status;
      }, suite.ai.origin);

      expect(status).toBe(200);
      const webReq = suite.ai.requests.find(r => r.pathname === '/api/chat');
      expect(webReq?.originHeader).toBe(`http://untrusted-web.test:${suite.web.port}`);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F5 — Trilingual Localization (en, zh-CN, zh-TW)', () => {
  test('T1-F05-01: Manifest _locales/{en,zh_CN,zh_TW}/messages.json have key parity, <=132-char CWS descriptions, and zero Simplified leaks in zh_TW', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const settings = await harness.openSettings();
      const locales = await settings.evaluate(async () => {
        const load = async (loc: string) => {
          const resp = await fetch(chrome.runtime.getURL(`_locales/${loc}/messages.json`));
          return {
            status: resp.status,
            json: (await resp.json()) as Record<string, { message: string }>
          };
        };
        return {
          en: await load('en'),
          zhCN: await load('zh_CN'),
          zhTW: await load('zh_TW'),
          runtimeExtName: chrome.i18n.getMessage('extName'),
          runtimeExtDesc: chrome.i18n.getMessage('extDescription'),
          runtimeAction: chrome.i18n.getMessage('actionTitle')
        };
      });

      expect(locales.en.status).toBe(200);
      expect(locales.zhCN.status).toBe(200);
      expect(locales.zhTW.status).toBe(200);

      const enKeys = Object.keys(locales.en.json).sort();
      expect(enKeys).toEqual(['actionTitle', 'commandOpenPanel', 'extDescription', 'extName']);
      expect(Object.keys(locales.zhCN.json).sort()).toEqual(enKeys);
      expect(Object.keys(locales.zhTW.json).sort()).toEqual(enKeys);
      expect(locales.runtimeExtName.length).toBeGreaterThan(0);
      expect(locales.runtimeExtDesc.length).toBeGreaterThan(0);
      expect(locales.runtimeAction.length).toBeGreaterThan(0);

      for (const bundle of [locales.en.json, locales.zhCN.json, locales.zhTW.json]) {
        const desc = bundle.extDescription?.message ?? '';
        expect(desc.length).toBeGreaterThanOrEqual(10);
        expect(desc.length).toBeLessThanOrEqual(132);
        expect(desc).not.toMatch(/[!！]/);
        expect(desc).not.toMatch(/OpenAI|Anthropic|Groq|DeepSeek/);
      }

      const zhTwDesc = locales.zhTW.json.extDescription?.message ?? '';
      expect(zhTwDesc).toMatch(/側邊欄|摘要|網站腳本|瀏覽/);
      expect(zhTwDesc).not.toMatch(/侧边栏|总结|站点脚本/);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F05-02: English (en-US) renders sentence-case English UI across Onboarding, Side Panel, Settings, and Mic Permission', async () => {
    const harness = await launchExtensionContext({ locale: 'en-US', dismissOnboarding: false });
    try {
      const onboarding = await harness.openOnboarding({ reuseAutoOpened: true });
      const sp = await harness.openSidePanel();
      const settings = await harness.openSettings();
      const mic = await harness.openMicPermission();

      for (const page of [onboarding, sp, settings, mic]) {
        await expect(page.locator('html')).toHaveAttribute('lang', 'en');
        const bodyText = (await page.locator('body').textContent()) ?? '';
        expect(bodyText).not.toMatch(/__MSG_|\[missing:|settings\.[a-z]+\.[a-z]+/);
      }

      await expect(onboarding.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY.en.onboardingHeading);
      await expect(settings.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY.en.settingsHeading);
      await expect(settingsLocators(settings).nav).toHaveAttribute('aria-label', EXPECTED_LOCALIZED_COPY.en.settingsNavLabel);
      await expect(mic.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY.en.micHeading);
      await expect(mic.locator('#mic-status')).toHaveText(EXPECTED_LOCALIZED_COPY.en.micStatusIdle);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F05-03: Simplified Chinese (zh-CN) renders natural Simplified Chinese UI across all 4 extension surfaces', async () => {
    const harness = await launchExtensionContext({ locale: 'zh-CN', dismissOnboarding: false });
    try {
      const onboarding = await harness.openOnboarding({ reuseAutoOpened: true });
      const sp = await harness.openSidePanel();
      const settings = await harness.openSettings();
      const mic = await harness.openMicPermission();

      for (const page of [onboarding, sp, settings, mic]) {
        await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
        const bodyText = (await page.locator('body').textContent()) ?? '';
        expect(bodyText).toMatch(/[\u4e00-\u9fff]/);
      }

      await expect(onboarding.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY['zh-CN'].onboardingHeading);
      await expect(settings.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY['zh-CN'].settingsHeading);
      await expect(settingsLocators(settings).nav).toHaveAttribute('aria-label', EXPECTED_LOCALIZED_COPY['zh-CN'].settingsNavLabel);
      await expect(mic.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY['zh-CN'].micHeading);
      await expect(mic.locator('#mic-status')).toHaveText(EXPECTED_LOCALIZED_COPY['zh-CN'].micStatusIdle);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F05-04: Traditional Chinese (zh-TW) renders idiomatic Traditional Chinese with zero Simplified character leaks', async () => {
    const harness = await launchExtensionContext({ locale: 'zh-TW', dismissOnboarding: false });
    try {
      const onboarding = await harness.openOnboarding({ reuseAutoOpened: true });
      const sp = await harness.openSidePanel();
      const settings = await harness.openSettings();
      const mic = await harness.openMicPermission();

      let combinedText = '';
      for (const page of [onboarding, sp, settings, mic]) {
        await expect(page.locator('html')).toHaveAttribute('lang', 'zh-TW');
        combinedText += `\n${(await page.locator('body').textContent()) ?? ''}`;
      }

      await expect(onboarding.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY['zh-TW'].onboardingHeading);
      await expect(settings.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY['zh-TW'].settingsHeading);
      await expect(settingsLocators(settings).nav).toHaveAttribute('aria-label', EXPECTED_LOCALIZED_COPY['zh-TW'].settingsNavLabel);
      await expect(mic.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY['zh-TW'].micHeading);
      await expect(mic.locator('#mic-status')).toHaveText(EXPECTED_LOCALIZED_COPY['zh-TW'].micStatusIdle);

      const simplifiedLeaks = ['设置', '侧边', '脚本', '总结', '麦克风', '权限', '语言', '确认', '导出', '导入'];
      for (const leak of simplifiedLeaks) {
        expect(combinedText, `Unexpected Simplified Chinese term "${leak}" in zh-TW UI`).not.toContain(leak);
      }
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F05-05: Language override in Settings switches UI live across Settings and Side Panel and persists in chrome.storage.sync', async () => {
    const harness = await launchExtensionContext({ locale: 'en-US', dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const settings = await harness.openSettings();
      const languageSelect = settings.getByLabel(/language|界面语言|語言/i).first();
      await expect(languageSelect).toBeVisible();

      await languageSelect.selectOption('zh-TW');
      await settingsLocators(settings).saveSettingsBtn.click();

      await expect(settings.locator('html')).toHaveAttribute('lang', 'zh-TW');
      await expect(settings.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY['zh-TW'].settingsHeading);
      const spTw = await harness.openSidePanel();
      await expect(spTw.locator('html')).toHaveAttribute('lang', 'zh-TW');

      await languageSelect.selectOption('zh-CN');
      await settingsLocators(settings).saveSettingsBtn.click();
      await expect(settings.locator('html')).toHaveAttribute('lang', 'zh-CN');
      await expect(settings.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY['zh-CN'].settingsHeading);

      await spTw.reload({ waitUntil: 'domcontentloaded' });
      await expect(spTw.locator('html')).toHaveAttribute('lang', 'zh-CN');

      await expect
        .poll(async () => {
          const sync = await harness.readStorage('sync', 'wk_sync_general');
          return (sync.wk_sync_general as { locale?: string } | undefined)?.locale;
        })
        .toBe('zh-CN');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F6 — 1.6.x Safety Defaults, Terms v1, AI Consent, Report Draft, Audit Log & Kill-Switch', () => {
  test('T1-F06-01: Fresh install enforces all 1.6.x safe defaults ON/OFF in config and visible Settings switches', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const settings = await harness.openSettings();
      const cfg = await harness.sendMessage<
        SwResponse<{
          general: { developerMode: boolean };
          safety: {
            agentConfirmBeforeWrites: boolean;
            agentSaveScriptsWithoutAsking: boolean;
            agentShareCookieValues: boolean;
            agentPageToolsEnabled: boolean;
            browserScriptsEnabled: boolean;
            browserScriptsAIEnabled: boolean;
            checkScriptUpdatesEnabled: boolean;
            forumRateLimitingEnabled: boolean;
            saveFailedTasksForFeedback: boolean;
          };
        }>
      >('getConfig', undefined, settings);

      expect(cfg.success).toBe(true);
      expect(cfg.data?.safety.agentConfirmBeforeWrites).toBe(true);
      expect(cfg.data?.safety.agentSaveScriptsWithoutAsking).toBe(false);
      expect(cfg.data?.safety.agentShareCookieValues).toBe(false);
      expect(cfg.data?.safety.agentPageToolsEnabled).toBe(true);
      expect(cfg.data?.safety.browserScriptsEnabled).toBe(true);
      expect(cfg.data?.safety.browserScriptsAIEnabled).toBe(true);
      expect(cfg.data?.safety.checkScriptUpdatesEnabled).toBe(true);
      expect(cfg.data?.safety.forumRateLimitingEnabled).toBe(true);
      expect(cfg.data?.general.developerMode).toBe(false);
      expect(cfg.data?.safety.saveFailedTasksForFeedback).toBe(false);

      await expect(settingsLocators(settings).toggleConfirmWrites).toBeChecked();
      await expect(settingsLocators(settings).toggleDeveloperMode).not.toBeChecked();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F06-02: First-run Onboarding requires Terms of Use v1 acceptance and persists termsVersionAccepted=1', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: false });
    try {
      const onboarding = await harness.openOnboarding({ reuseAutoOpened: true });
      const cfgBefore = await harness.sendMessage<SwResponse<{ general: { termsVersionAccepted: number } }>>(
        'getConfig',
        undefined,
        onboarding
      );
      expect(cfgBefore.data?.general.termsVersionAccepted).toBe(0);

      const ui = onboardingLocators(onboarding);
      await expect(ui.termsAcceptBtn).toBeVisible();
      await ui.termsAcceptBtn.click();

      await expect
        .poll(async () => {
          const sync = await harness.readStorage('sync', 'wk_sync_general');
          const local = await harness.readStorage('local', 'wk_local_flags');
          return (
            (sync.wk_sync_general as { termsVersionAccepted?: number } | undefined)?.termsVersionAccepted === 1
            && (local.wk_local_flags as { onboardingCompleted?: boolean } | undefined)?.onboardingCompleted === true
          );
        })
        .toBe(true);

      await expect(ui.openSidepanelBtn).toBeVisible();
      await expect(ui.openSidepanelBtn).toBeEnabled();

      const sp = await harness.openSidePanel();
      await expect(sidepanelLocators(sp).composerInput).toBeVisible();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F06-03: Per-provider AI Data Consent gates first cloud request, records timestamp on Allow, and skips prompt on repeat turns', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        secrets: { openai: { apiKey: 'sk-consent-mock', baseUrl: `${suite.ai.origin}/v1` } },
        consentedProviders: []
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ textChunks: ['First consented reply.'] });
      suite.ai.enqueueTurn({ textChunks: ['Second reply without re-prompt.'] });

      await askInSidePanel(sp, 'Explain this article');
      await expect(sidepanelLocators(sp).consentDialog).toBeVisible({ timeout: 15_000 });
      await expect(sidepanelLocators(sp).consentDialog).toContainText(/OpenAI/i);
      expect(suite.ai.requests).toHaveLength(0);

      await approveConsentDialog(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 15_000 });
      await expect(sidepanelLocators(sp).conversationList).toContainText('First consented reply.');
      expect(suite.ai.requests).toHaveLength(1);

      const local = await harness.readStorage('local', 'wk_local_consent');
      const openaiConsent = readConsentRecord(local, 'openai');
      expect(openaiConsent?.status).toBe('allowed');
      expect(typeof openaiConsent?.timestamp).toBe('string');
      expect(Number.isNaN(Date.parse(openaiConsent?.timestamp ?? ''))).toBe(false);

      await askAndWaitForDone(sp, 'Follow-up question');
      await expect(sidepanelLocators(sp).consentDialog).toBeHidden();
      expect(suite.ai.requests).toHaveLength(2);
      await expect(sidepanelLocators(sp).conversationList).toContainText('Second reply without re-prompt.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F06-04: Mid-run AIConsentGate prompts seamlessly when a tool invokes a second unconsented provider', async () => {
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

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-sum-mid', name: 'summarize_topic', arguments: { text: 'WukongMind is a local-first Chrome extension built on MV3.' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Summary: WukongMind is an MV3 extension.'] });
      suite.ai.enqueueTurn({ textChunks: ['Here is the summary generated by Anthropic.'] });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      await askInSidePanel(sp, 'Summarize this note');
      await expect(sidepanelLocators(sp).consentDialog).toBeVisible({ timeout: 15_000 });
      await expect(sidepanelLocators(sp).consentDialog).toContainText(/Anthropic/i);
      expect(suite.ai.requests.filter(r => r.providerHint === 'anthropic')).toHaveLength(0);

      await approveConsentDialog(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 15_000 });
      expect(suite.ai.requests.filter(r => r.providerHint === 'anthropic')).toHaveLength(1);

      const local = await harness.readStorage('local', 'wk_local_consent');
      expect(readConsentRecord(local, 'anthropic')?.status).toBe('allowed');
      await expect(sidepanelLocators(sp).conversationList).toContainText('Here is the summary generated by Anthropic.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F06-05: "Report this answer" opens 7-reason Report dialog and generates a <=4,000-char secret-free draft', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const secretKey = 'sk-report-secret-xyz987';
      await seedConfiguredAgent(harness, suite, {
        secrets: { openai: { apiKey: secretKey, baseUrl: `${suite.ai.origin}/v1` } }
      });

      suite.ai.enqueueTurn({ textChunks: ['Generated answer that the user wants to report for review.'] });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      await askAndWaitForDone(sp, 'Answer me');

      const reportBtn = sp.getByRole('button', { name: /report this answer|report/i }).first();
      await expect(reportBtn).toBeVisible();
      await reportBtn.click();

      const dialog = sp.getByRole('dialog').last();
      await expect(dialog).toBeVisible();

      const reasonOptions = dialog.locator('input[type="radio"], option[value]:not([value=""])');
      expect(await reasonOptions.count()).toBe(7);

      const firstRadio = dialog.locator('input[type="radio"]').first();
      if (await firstRadio.isVisible().catch(() => false)) {
        await firstRadio.check();
      }
      const noteInput = dialog.locator('textarea, input[type="text"]').first();
      if (await noteInput.isVisible().catch(() => false)) {
        await noteInput.fill('Inaccurate factual claim in mock answer.');
      }

      const draftEl = dialog.locator('pre, textarea[readonly], [data-report-draft], a[href^="mailto:"]').first();
      await expect(draftEl).toBeVisible();
      const draftText =
        (await draftEl.evaluate(el => {
          if (el instanceof HTMLAnchorElement) {
            return decodeURIComponent(el.href);
          }
          if (el instanceof HTMLTextAreaElement) {
            return el.value;
          }
          return el.textContent ?? '';
        }))
        || ((await dialog.textContent()) ?? '');

      expect(draftText.length).toBeGreaterThan(20);
      expect(draftText.length).toBeLessThanOrEqual(4000);
      expect(draftText).not.toContain(secretKey);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F06-06: Audit Log records redacted task/fetch events and global browserScriptsEnabled kill-switch halts userscripts immediately', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      const secretKey = 'sk-audit-secret-55555555';
      await seedConfiguredAgent(harness, suite, {
        general: { developerMode: true },
        safety: { agentConfirmBeforeWrites: false, agentSaveScriptsWithoutAsking: true, browserScriptsEnabled: true },
        secrets: { openai: { apiKey: secretKey, baseUrl: `${suite.ai.origin}/v1` } }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-audit-http', name: 'http_request', arguments: { url: suite.web.url('/api/spa-data'), method: 'GET' } }]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-audit-script',
            name: 'script_save',
            arguments: {
              name: 'KillSwitch Probe',
              match_rules: ['http://127.0.0.1:*/*'],
              environment: 'isolated',
              js: "document.documentElement.dataset.wkKillSwitchProbe = 'ran';"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Done.'] });

      await askAndWaitForDone(sp, 'Fetch data and save a kill-switch probe script');

      await tab.page.reload({ waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkKillSwitchProbe)).toBe('ran');

      const settings = await harness.openSettings({ section: 'safety' });
      const scriptsToggle = settings.getByLabel(/browser scripts|userscripts|site scripts|enable scripts/i).first();
      await expect(scriptsToggle).toBeVisible();
      await scriptsToggle.uncheck();
      await settingsLocators(settings).saveSettingsBtn.click();

      await expect
        .poll(async () => {
          const sync = await harness.readStorage('sync', 'wk_sync_safety');
          return (sync.wk_sync_safety as { browserScriptsEnabled?: boolean } | undefined)?.browserScriptsEnabled;
        })
        .toBe(false);

      await tab.page.reload({ waitUntil: 'load' });
      expect(await tab.page.evaluate(() => document.documentElement.dataset.wkKillSwitchProbe)).toBeUndefined();

      const audit = await harness.sendMessage<SwResponse<{ entries: Array<{ kind?: string; url?: string }> }>>(
        'getAuditLog',
        { limit: 100 },
        settings
      );
      expect(audit.success).toBe(true);
      const entries = audit.data?.entries ?? [];
      expect(entries.some(e => e.kind === 'task')).toBe(true);
      expect(entries.some(e => e.kind === 'fetch' && String(e.url ?? '').includes('/api/spa-data'))).toBe(true);
      expect(entries.some(e => e.kind === 'end')).toBe(true);
      expect(JSON.stringify(entries)).not.toContain(secretKey);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
