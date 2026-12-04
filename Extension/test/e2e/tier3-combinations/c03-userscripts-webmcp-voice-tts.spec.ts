import { type Page, expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../helpers/extension-harness';
import {
  LEARNED_COMMUNITY_READER_JS,
  type SwResponse,
  actOnScriptReviewSheet,
  approveConfirmationCard,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  extractLatestPageContext,
  findInvalidGeminiSchemaViolations,
  getExtensionOnlyErrors,
  getToolMessageByCallId,
  readIdbStore,
  requireUserScriptsEnabled,
  seedConfiguredAgent,
  waitForNetworkHookRegistration
} from '../helpers/scenario-helpers';
import {
  EXPECTED_LOCALIZED_COPY,
  EXTENSION_PAGE_PATHS,
  TEST_IDS,
  goldRingLocator,
  micPermissionLocators,
  settingsLocators,
  sidepanelLocators
} from '../helpers/selectors';

interface ScriptRequirePinSnapshot {
  readonly url?: string;
  readonly sha256?: string;
  readonly sizeBytes?: number;
}

interface ScriptRecordSnapshot {
  readonly id?: string;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly authorVersion?: string;
  readonly updateAvailable?: boolean;
  readonly latestVersion?: string;
  readonly matchRules?: readonly string[];
  readonly grants?: readonly string[];
  readonly connectHosts?: readonly string[];
  readonly js?: string;
  readonly consecutiveLoadErrors?: number;
  readonly disabledReason?: string;
  readonly errors?: ReadonlyArray<{ readonly kind?: string; readonly message?: string }>;
  readonly metadata?: {
    readonly authorVersion?: string;
    readonly grants?: readonly string[];
    readonly connectHosts?: readonly string[];
    readonly requirePins?: ReadonlyArray<ScriptRequirePinSnapshot> | Readonly<Record<string, string>>;
    readonly preservedHeaders?: readonly string[];
  };
}

interface SiteStateSnapshot {
  readonly host?: string;
  readonly slots?: Readonly<
    Record<
      string,
      {
        readonly status?: string;
        readonly failure?: { readonly code?: string; readonly date?: string };
      }
    >
  >;
}

interface AuditEntrySnapshot {
  readonly kind?: string;
  readonly timestamp?: number;
  readonly scriptName?: string;
  readonly tokensIn?: number;
  readonly tokensOut?: number;
  readonly itemsFromCache?: number;
  readonly itemsAsked?: number;
  readonly url?: string;
}

function getScriptAuthorVersion(rec: ScriptRecordSnapshot | undefined): string | undefined {
  return rec?.metadata?.authorVersion ?? rec?.authorVersion;
}

function getScriptRequirePinHashes(rec: ScriptRecordSnapshot | undefined): string[] {
  const pins = rec?.metadata?.requirePins;
  if (!pins) {
    return [];
  }
  if (Array.isArray(pins)) {
    return pins
      .map(item => (item && typeof item === 'object' ? (item as ScriptRequirePinSnapshot).sha256 : undefined))
      .filter((sha): sha is string => typeof sha === 'string');
  }
  return Object.values(pins).filter((sha): sha is string => typeof sha === 'string');
}

function getScriptGrants(rec: ScriptRecordSnapshot | undefined): string[] {
  return [...new Set([...(rec?.metadata?.grants ?? []), ...(rec?.grants ?? [])])];
}

function getScriptConnectHosts(rec: ScriptRecordSnapshot | undefined): string[] {
  return [...new Set([...(rec?.metadata?.connectHosts ?? []), ...(rec?.connectHosts ?? [])])];
}

async function openThisPagePopover(ui: ReturnType<typeof sidepanelLocators>): Promise<void> {
  if (!(await ui.thisPagePopover.isVisible())) {
    await ui.thisPageBtn.click();
  }
  await expect(ui.thisPagePopover).toBeVisible();
}

async function reopenThisPagePopover(ui: ReturnType<typeof sidepanelLocators>): Promise<void> {
  if (await ui.thisPagePopover.isVisible()) {
    await ui.thisPageBtn.click();
    await expect(ui.thisPagePopover).toBeHidden();
  }
  await ui.thisPageBtn.click();
  await expect(ui.thisPagePopover).toBeVisible();
}

function assertNoExtensionErrors(harness: ExtensionHarness): void {
  const extErrors = getExtensionOnlyErrors(harness);
  expect(extErrors.pageErrors).toEqual([]);
  expect(extErrors.consoleErrors).toEqual([]);
}

function extractUserMessagesText(requestJson: unknown): string {
  if (!requestJson || typeof requestJson !== 'object') {
    return '';
  }
  const messages = (requestJson as { readonly messages?: unknown }).messages;
  if (!Array.isArray(messages)) {
    return '';
  }
  const parts: string[] = [];
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const msg = raw as { readonly role?: unknown; readonly content?: unknown };
    if (msg.role !== 'user') {
      continue;
    }
    if (typeof msg.content === 'string') {
      parts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
          parts.push((block as { text: string }).text);
        }
      }
    }
  }
  return parts.join('\n');
}

async function resolveReviewSheetPage(settings: Page, sp: Page): Promise<Page> {
  let host: 'settings' | 'sidepanel' | null = null;
  await expect
    .poll(
      async () => {
        if (await settings.getByTestId(TEST_IDS.scriptReviewSheet).isVisible()) {
          host = 'settings';
          return host;
        }
        if (await sp.getByTestId(TEST_IDS.scriptReviewSheet).isVisible()) {
          host = 'sidepanel';
          return host;
        }
        return null;
      },
      { timeout: 15_000 }
    )
    .not.toBeNull();
  return host === 'sidepanel' ? sp : settings;
}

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

test.describe('Tier 3 — Cross-Feature Pairwise Combinations (Part 3: Userscripts, GM_*, WebMCP, Learn-on-Ask, Voice & TTS)', () => {
  test('T3-C03-01: Agent script_save (verify-before-save with location.search guard) + GM_ai & GM_ai.map + Scripts model role + SHA-256 gmAiCache hit + Audit Log entry', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await requireUserScriptsEnabled(harness);

      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeAnthropic: true,
        consentedProviders: ['openai', 'anthropic'],
        safety: {
          agentSaveScriptsWithoutAsking: false,
          browserScriptsEnabled: true,
          browserScriptsAIEnabled: true
        },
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
      const ui = sidepanelLocators(sp);

      const guardedAiScript = [
        '(async () => {',
        '  if (!location.search) return;',
        "  if (location.search === '?gm_ai=single') {",
        "    const res = await GM_ai('Classify heading: ' + (document.querySelector('h1')?.textContent ?? ''), {",
        "      type: 'object',",
        "      properties: { topic: { type: 'string' }, score: { type: 'number' } },",
        "      required: ['topic', 'score']",
        '    });',
        '    document.documentElement.dataset.wkAiSingle = JSON.stringify(res);',
        "  } else if (location.search === '?gm_ai=map') {",
        '    const items = [',
        "      { id: 's1', text: 'Deterministic Verification Against Real Browsers' },",
        "      { id: 's2', text: 'Prompt Caching and Safe Tool Boundaries' }",
        '    ];',
        "    const mapped = await GM_ai.map(items, 'Return one lowercase tag per section', 'text');",
        '    document.documentElement.dataset.wkAiMap = JSON.stringify(mapped);',
        '  }',
        '})();'
      ].join('\n');

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-01-save',
            name: 'script_save',
            arguments: {
              name: 'Article AI Enricher',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              injection_time: 'document-end',
              grants: ['GM_ai'],
              js: guardedAiScript
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved and verified Article AI Enricher.'] });

      await askInSidePanel(sp, 'Save an AI enricher script for this article');
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible({ timeout: 15_000 });

      if (await ui.scriptReviewSheet.isVisible()) {
        await actOnScriptReviewSheet(sp, 'enable');
      } else {
        await approveConfirmationCard(sp);
      }
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 25_000 });

      expect(suite.web.requests.filter(r => r.pathname === '/article').length).toBeGreaterThanOrEqual(2);
      expect(getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-c03-01-save')).toBeDefined();

      const savedScripts = await readIdbStore<ScriptRecordSnapshot>(sp, 'scripts');
      expect(savedScripts.some(s => s.name === 'Article AI Enricher' && s.enabled === true)).toBe(true);
      expect(suite.ai.requests.filter(r => r.providerHint === 'anthropic')).toHaveLength(0);

      // Live GM_ai call routed to Anthropic Scripts role.
      suite.ai.enqueueTurn({
        textChunks: ['{"topic":"extensions","score":9}'],
        usage: { inputTokens: 64, outputTokens: 14 }
      });
      await tab.page.goto(suite.web.url('/article?gm_ai=single'), { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkAiSingle ?? ''), { timeout: 15_000 }).not.toBe('');

      const singleRaw = await tab.page.evaluate(() => document.documentElement.dataset.wkAiSingle ?? '');
      expect(singleRaw).not.toContain('sk-ant-mock-key');
      expect(singleRaw).not.toContain('sk-mock-openai-key');
      expect(JSON.parse(singleRaw)).toEqual({ topic: 'extensions', score: 9 });

      const anthropicAfterSingle = suite.ai.requests.filter(r => r.providerHint === 'anthropic');
      expect(anthropicAfterSingle).toHaveLength(1);
      expect(anthropicAfterSingle[0]?.pathname).toBe('/v1/messages');
      expect(anthropicAfterSingle[0]?.authHeader).toBe('sk-ant-mock-key');
      expect(anthropicAfterSingle[0]?.anthropicBrowserAccess).toBe('true');

      // Live GM_ai.map call populates gmAiCache.
      suite.ai.enqueueTurn({
        textChunks: ['{"s1":"testing","s2":"security"}'],
        usage: { inputTokens: 82, outputTokens: 16 }
      });
      await tab.page.goto(suite.web.url('/article?gm_ai=map'), { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkAiMap ?? ''), { timeout: 15_000 }).not.toBe('');

      const mapRaw = await tab.page.evaluate(() => document.documentElement.dataset.wkAiMap ?? '');
      expect(JSON.parse(mapRaw)).toEqual({ s1: 'testing', s2: 'security' });
      expect(suite.ai.requests.filter(r => r.providerHint === 'anthropic')).toHaveLength(2);
      expect((await readIdbStore(sp, 'gmAiCache')).length).toBeGreaterThanOrEqual(2);

      // Reload hits SHA-256 gmAiCache with ZERO LLM requests.
      const aiCountBeforeReload = suite.ai.requests.length;
      await tab.page.reload({ waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkAiMap ?? ''), { timeout: 15_000 }).not.toBe('');
      expect(JSON.parse(await tab.page.evaluate(() => document.documentElement.dataset.wkAiMap ?? ''))).toEqual({
        s1: 'testing',
        s2: 'security'
      });
      expect(suite.ai.requests.length).toBe(aiCountBeforeReload);

      // Audit Log verification
      const auditRes = await harness.sendMessage<SwResponse<{ entries: AuditEntrySnapshot[] }>>('getAuditLog', { limit: 50 }, sp);
      expect(auditRes.success).toBe(true);
      const entries = auditRes.data?.entries ?? [];
      const scriptAiEntries = entries.filter(e => e.kind === 'scriptAI');
      expect(scriptAiEntries.length).toBeGreaterThanOrEqual(2);
      expect(scriptAiEntries.some(e => e.scriptName === 'Article AI Enricher' && (e.tokensIn ?? 0) > 0 && (e.tokensOut ?? 0) > 0)).toBe(
        true
      );
      const latestScriptAi = [...scriptAiEntries].sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))[0];
      expect((latestScriptAi?.itemsFromCache ?? 0) >= 2 || latestScriptAi?.itemsAsked === 0).toBe(true);

      const serializedAudit = JSON.stringify(entries);
      expect(serializedAudit).not.toContain('sk-ant-mock-key');
      expect(serializedAudit).not.toContain('sk-mock-openai-key');

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C03-02: .user.js URL import (navigate interception) + @require SHA-256 cache + script-review-sheet (same-frame!) + version update check (Mock Demo Script!) + rollback', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await requireUserScriptsEnabled(harness);

      await seedConfiguredAgent(harness, suite, {
        safety: { browserScriptsEnabled: true, checkScriptUpdatesEnabled: true }
      });
      suite.web.setUpdateScriptVersion('1.0.0');

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const spUi = sidepanelLocators(sp);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-02-nav',
            name: 'navigate',
            arguments: { url: suite.web.url('/scripts/demo-update.user.js') }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Opened review sheet for Mock Demo Script.'] });

      await askInSidePanel(sp, 'Navigate to the demo userscript URL');
      await expect(spUi.scriptReviewSheet).toBeVisible({ timeout: 15_000 });
      await expect(spUi.scriptReviewSheet).toContainText('Mock Demo Script');
      await expect(spUi.scriptReviewSheet).toContainText('127.0.0.1');
      await expect(spUi.scriptReviewSheet).toContainText('http://127.0.0.1:*/*');
      await expect(spUi.scriptReviewSheet).toContainText('lib-helper.js');

      expect(tab.page.url()).toBe(suite.web.url('/article'));
      const scriptFetch = suite.web.requests.find(r => r.pathname === '/scripts/demo-update.user.js');
      const libFetch = suite.web.requests.find(r => r.pathname === '/scripts/lib-helper.js');
      expect(scriptFetch).toBeDefined();
      expect(libFetch).toBeDefined();
      expect(scriptFetch?.headers.cookie).toBeUndefined();
      expect(libFetch?.headers.cookie).toBeUndefined();
      expect(await readIdbStore(sp, 'scripts')).toHaveLength(0);

      await actOnScriptReviewSheet(sp, 'enable');
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const navOut = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-c03-02-nav') ?? '';
      expect(navOut).toMatch(/review|import|userscript/i);

      const scripts = await readIdbStore<ScriptRecordSnapshot>(sp, 'scripts');
      const demoScript = scripts.find(s => s.name === 'Mock Demo Script');
      expect(demoScript).toBeDefined();
      expect(getScriptAuthorVersion(demoScript)).toBe('1.0.0');
      expect(demoScript?.enabled).toBe(true);
      const pinValues = getScriptRequirePinHashes(demoScript);
      expect(pinValues.some(pin => /^[a-f0-9]{64}$/i.test(pin))).toBe(true);
      expect((await readIdbStore(sp, 'requireCache')).length).toBeGreaterThanOrEqual(1);

      // Verify @require helper ran and is served from SHA-256 requireCache on reload.
      const libFetchesBeforeReload = suite.web.requests.filter(r => r.pathname === '/scripts/lib-helper.js').length;
      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-demo-banner')).toBeVisible({ timeout: 10_000 });
      await expect(tab.page.locator('#wk-demo-banner')).toContainText('[wk:Mock Demo v1]');
      expect(suite.web.requests.filter(r => r.pathname === '/scripts/lib-helper.js').length).toBe(libFetchesBeforeReload);

      // Upstream v2.0.0 update check (never auto-applies before explicit review approval).
      suite.web.setUpdateScriptVersion('2.0.0');
      const settings = await harness.openSettings({ section: 'scripts' });
      await settings
        .getByRole('button', { name: /check for updates|check updates/i })
        .first()
        .click();
      await expect(settings.locator('body')).toContainText(/Update available/i, { timeout: 15_000 });

      const listRes = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, settings);
      const pendingDemo = listRes.data?.scripts?.find(s => s.name === 'Mock Demo Script');
      expect(pendingDemo?.updateAvailable).toBe(true);
      expect(pendingDemo?.latestVersion).toBe('2.0.0');
      expect(getScriptAuthorVersion(pendingDemo)).toBe('1.0.0');

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-demo-banner')).toContainText('[wk:Mock Demo v1]');

      await settings
        .getByRole('button', { name: /review update/i })
        .first()
        .click();
      const reviewPage = await resolveReviewSheetPage(settings, sp);
      await expect(reviewPage.getByTestId(TEST_IDS.scriptReviewSheet)).toContainText('Mock Demo Script');
      await expect(reviewPage.getByTestId(TEST_IDS.scriptReviewSheet)).toContainText('GM_ai');
      await actOnScriptReviewSheet(reviewPage, 'update');

      await expect
        .poll(
          async () => {
            const updatedRes = await harness?.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>(
              'listScripts',
              undefined,
              settings
            );
            const rec = updatedRes?.data?.scripts?.find(s => s.name === 'Mock Demo Script');
            return { version: getScriptAuthorVersion(rec), updateAvailable: rec?.updateAvailable };
          },
          { timeout: 10_000 }
        )
        .toEqual({ version: '2.0.0', updateAvailable: false });

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-demo-banner')).toContainText('[wk:Mock Demo v2]');

      const versions = await readIdbStore<Record<string, unknown>>(settings, 'scriptVersions');
      expect(versions.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(versions)).toContain('Mock Demo v1');

      // Rollback to v1 in Settings UI.
      await settings
        .getByRole('button', { name: /history|versions|rollback|restore/i })
        .first()
        .click();
      await settings
        .getByRole('button', { name: /restore|rollback/i })
        .first()
        .click();

      await expect
        .poll(
          async () => {
            const rolledRes = await harness?.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>(
              'listScripts',
              undefined,
              settings
            );
            const rec = rolledRes?.data?.scripts?.find(s => s.name === 'Mock Demo Script');
            return getScriptAuthorVersion(rec);
          },
          { timeout: 10_000 }
        )
        .toBe('1.0.0');

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-demo-banner')).toContainText('[wk:Mock Demo v1]', { timeout: 10_000 });

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C03-03: SPA pushState/popstate navigation + userscript re-execution (worldId isolation) + MAIN-world network_log 200-entry buffer + PageFeedback', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await requireUserScriptsEnabled(harness);

      // Capture from page load needs the document-start hook, which is registered only in Developer Mode.
      await seedConfiguredAgent(harness, suite, {
        general: { developerMode: true },
        safety: { agentSaveScriptsWithoutAsking: true, browserScriptsEnabled: true }
      });
      await waitForNetworkHookRegistration(harness, true);

      const tab = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const scriptA = [
        "globalThis.__wkSpaSecretA = 'secret-a';",
        "let log = document.getElementById('wk-spa-log');",
        "if (!log) { log = document.createElement('div'); log.id = 'wk-spa-log'; document.body.appendChild(log); }",
        "const hit = document.createElement('span');",
        "hit.className = 'wk-spa-hit';",
        'hit.textContent = location.pathname;',
        'log.appendChild(hit);',
        'document.documentElement.dataset.spaASawB = String(typeof globalThis.__wkSpaSecretB);'
      ].join('\n');

      const scriptB = [
        "globalThis.__wkSpaSecretB = 'secret-b';",
        'document.documentElement.dataset.spaBSawA = String(typeof globalThis.__wkSpaSecretA);',
        'document.documentElement.dataset.spaBRuns = String(Number(document.documentElement.dataset.spaBRuns || 0) + 1);'
      ].join('\n');

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-03-iso-a',
            name: 'script_save',
            arguments: {
              name: 'SPA Isolated Tracker A',
              match_rules: [`${suite.web.origin}/spa*`],
              environment: 'isolated',
              js: scriptA
            }
          },
          {
            id: 'tc-c03-03-iso-b',
            name: 'script_save',
            arguments: {
              name: 'SPA Isolated Probe B',
              match_rules: [`${suite.web.origin}/spa*`],
              environment: 'isolated',
              js: scriptB
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved both isolated SPA scripts.'] });
      await askAndWaitForDone(sp, 'Save two isolated userscripts for /spa', 25_000);

      const sw = await harness.getServiceWorker();
      const registered = await sw.evaluate(() => chrome.userScripts.getScripts());
      expect(registered.length).toBeGreaterThanOrEqual(2);
      const worldIds = new Set(registered.map(s => s.worldId).filter(Boolean));
      expect(worldIds.size).toBeGreaterThanOrEqual(2);
      for (const reg of registered) {
        expect(reg.id.startsWith('_')).toBe(false);
        expect((reg.worldId ?? '').startsWith('_')).toBe(false);
      }

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-spa-log .wk-spa-hit')).toContainText(['/spa']);

      const spaHttpBefore = suite.web.requests.filter(r => r.pathname.startsWith('/spa')).length;

      // SPA pushState navigation + 226 MAIN-world fetches across routes + popstate back.
      await tab.page.click('#nav-thread-1');
      await tab.page.evaluate(async () => {
        for (let start = 1; start <= 110; start += 25) {
          const end = Math.min(start + 24, 110);
          const batch: Promise<Response>[] = [];
          for (let i = start; i <= end; i += 1) {
            batch.push(fetch(`/api/spa-data?seq=${i}`));
          }
          await Promise.all(batch);
        }
      });

      await tab.page.click('#nav-thread-2');
      await tab.page.evaluate(async () => {
        for (let start = 111; start <= 225; start += 25) {
          const end = Math.min(start + 24, 225);
          const batch: Promise<Response>[] = [];
          for (let i = start; i <= end; i += 1) {
            batch.push(fetch(`/api/spa-data?seq=${i}`));
          }
          await Promise.all(batch);
        }
        await fetch('/cookies/echo?setResp=1&token=spaNetSecretTok#access_token=spaHashTok', {
          headers: { Authorization: 'Bearer spaBearer777' }
        });
      });

      await tab.page.goBack();

      await expect
        .poll(async () => tab.page.locator('#wk-spa-log .wk-spa-hit').allTextContents(), { timeout: 15_000 })
        .toEqual(expect.arrayContaining(['/spa', '/spa/thread-1', '/spa/thread-2']));

      const allHits = await tab.page.locator('#wk-spa-log .wk-spa-hit').allTextContents();
      expect(allHits.length).toBeGreaterThanOrEqual(4);
      expect(allHits.at(-1)).toBe('/spa/thread-1');
      expect(suite.web.requests.filter(r => r.pathname.startsWith('/spa')).length).toBe(spaHttpBefore);

      const isolationCheck = await tab.page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        return {
          spaASawB: document.documentElement.dataset.spaASawB,
          spaBSawA: document.documentElement.dataset.spaBSawA,
          spaBRuns: Number(document.documentElement.dataset.spaBRuns ?? 0),
          mainSawA: typeof w.__wkSpaSecretA,
          mainSawB: typeof w.__wkSpaSecretB
        };
      });
      expect(isolationCheck.spaASawB).toBe('undefined');
      expect(isolationCheck.spaBSawA).toBe('undefined');
      expect(isolationCheck.spaBRuns).toBeGreaterThanOrEqual(4);
      expect(isolationCheck.mainSawA).toBe('undefined');
      expect(isolationCheck.mainSawB).toBe('undefined');

      // Agent inspects 200-entry MAIN-world network_log and runs benign run_js.
      const netlogReqStart = suite.ai.requests.length;
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-c03-03-netlog', name: 'network_log', arguments: { limit: 200, include_bodies: true } },
          {
            id: 'tc-c03-03-benign',
            name: 'run_js',
            arguments: { environment: 'isolated', code: "return document.getElementById('spa-route')?.textContent;" }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Inspected SPA network log and route cleanly.'] });
      await askAndWaitForDone(sp, 'Check network_log and current SPA route');

      const netlogOut = getToolMessageByCallId(suite.ai.requests[netlogReqStart + 1]?.json, 'tc-c03-03-netlog') ?? '';
      expect(netlogOut).toContain('seq=225');
      expect(netlogOut).toContain('seq=224');
      expect(netlogOut).not.toMatch(/seq=(?:1|2|3|4|5)(?:[^0-9]|$)/);
      const uniqueSeqs = new Set(Array.from(netlogOut.matchAll(/seq=(\d+)/g), m => m[1]));
      expect(uniqueSeqs.size).toBeGreaterThanOrEqual(1);
      expect(uniqueSeqs.size).toBeLessThanOrEqual(200);
      for (const secret of ['spaBearer777', 'spaNetSecretTok', 'spaHashTok', 'wk_resp_secret', 'never_expose_me']) {
        expect(netlogOut).not.toContain(secret);
      }

      const benignOut = getToolMessageByCallId(suite.ai.requests[netlogReqStart + 1]?.json, 'tc-c03-03-benign') ?? '';
      expect(benignOut).toContain('thread-1');
      expect(benignOut).not.toContain('The page may be broken');

      // Navigate to /article (no @match /spa*) and trigger destructive PageFeedback.
      await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      expect(await tab.page.evaluate(() => document.documentElement.dataset.spaBRuns)).toBeUndefined();

      const pfReqStart = suite.ai.requests.length;
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-03-pf-collapse',
            name: 'run_js',
            arguments: {
              environment: 'isolated',
              code: [
                "for (const sel of ['header', '#article-form', '.tall-section']) {",
                '  for (const el of document.querySelectorAll(sel)) el.remove();',
                '}',
                "document.body.style.height = '60px';",
                "document.body.style.overflow = 'hidden';",
                "return 'collapsed';"
              ].join('\n')
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Observed PageFeedback after collapsing article layout.'] });
      await askAndWaitForDone(sp, 'Collapse article sections to test PageFeedback');

      const collapseOut = getToolMessageByCallId(suite.ai.requests[pfReqStart + 1]?.json, 'tc-c03-03-pf-collapse') ?? '';
      const noteIdx = collapseOut.indexOf('Tool note (from WukongMind, trusted):');
      const untrustedIdx = collapseOut.indexOf('<untrusted_web_content tool="run_js">');
      expect(noteIdx).toBeGreaterThanOrEqual(0);
      expect(untrustedIdx).toBeGreaterThan(noteIdx);
      expect(collapseOut.slice(0, untrustedIdx)).toMatch(/broken|dropped|scroll|links|form|text|height/i);

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C03-04: Userscript 3-load auto-disable (/article exact @match) vs service error non-disable (/article?outage=1) + This page "Let the Agent fix it" + non-widening repair guardrail', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await requireUserScriptsEnabled(harness);

      await seedConfiguredAgent(harness, suite, {
        safety: {
          agentSaveScriptsWithoutAsking: true,
          browserScriptsEnabled: true,
          browserScriptsAIEnabled: true
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      // 1. Install broken.user.js (exact @match http://127.0.0.1:*/article).
      const importPromise = harness.sendMessage('importScriptUrl', { url: suite.web.url('/scripts/broken.user.js') }, sp);
      await actOnScriptReviewSheet(sp, 'enable');
      await importPromise;

      // 2. Save Service Outage Script guarded strictly on ?outage=1.
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-04-save-svc',
            name: 'script_save',
            arguments: {
              name: 'Service Outage Script',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: ['GM_ai'],
              js: "if (location.search !== '?outage=1') return; void GM_ai('trigger outage');"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Service Outage Script.'] });
      await askAndWaitForDone(sp, 'Save Service Outage Script', 20_000);

      // Trigger 3 loads of /article (script error -> auto-disable) and 3 loads of /article?outage=1 (service error -> stays enabled).
      suite.ai.setDefaultTurn({ status: 500, errorBody: { error: { message: 'Service outage 500' } } });

      for (let i = 0; i < 3; i += 1) {
        await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      }
      await expect
        .poll(
          async () => {
            const list = await harness?.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
            return list?.data?.scripts?.find(s => s.name === 'Broken Mock Script')?.enabled;
          },
          { timeout: 15_000 }
        )
        .toBe(false);

      const after3List = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      const brokenAfter3 = after3List.data?.scripts?.find(s => s.name === 'Broken Mock Script');
      expect(brokenAfter3?.id).toBeDefined();
      const brokenId = brokenAfter3?.id ?? '';
      const originalMatchRules = [...(brokenAfter3?.matchRules ?? [])];
      const errorsAfter3 = brokenAfter3?.errors?.length ?? 0;

      for (let i = 0; i < 3; i += 1) {
        await tab.page.goto(suite.web.url('/article?outage=1'), { waitUntil: 'load' });
      }
      await expect
        .poll(
          async () => {
            const list = await harness?.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
            return list?.data?.scripts?.find(s => s.name === 'Service Outage Script')?.errors?.length ?? 0;
          },
          { timeout: 15_000 }
        )
        .toBeGreaterThanOrEqual(3);

      // 4th load of /article: disabled broken script must record 0 new errors.
      await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      const after4List = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      const brokenAfter4 = after4List.data?.scripts?.find(s => s.name === 'Broken Mock Script');
      const svcAfter4 = after4List.data?.scripts?.find(s => s.name === 'Service Outage Script');

      expect(brokenAfter4?.enabled).toBe(false);
      expect(brokenAfter4?.consecutiveLoadErrors).toBeGreaterThanOrEqual(3);
      expect(Boolean(brokenAfter4?.disabledReason)).toBe(true);
      expect((brokenAfter4?.errors ?? []).some(e => e.kind === 'script')).toBe(true);
      expect((brokenAfter4?.errors ?? []).length).toBe(errorsAfter3);

      expect(svcAfter4?.enabled).toBe(true);
      expect(svcAfter4?.consecutiveLoadErrors ?? 0).toBe(0);
      expect(Boolean(svcAfter4?.disabledReason)).toBe(false);
      expect((svcAfter4?.errors ?? []).length).toBeGreaterThanOrEqual(1);
      for (const err of svcAfter4?.errors ?? []) {
        expect(err.kind).toBe('service');
      }

      // Repair flow: 2 widening attempts MUST be refused, then compliant narrow fix succeeds.
      suite.ai.setDefaultTurn({ textChunks: ['Fallback'] });
      const reqStart = suite.ai.requests.length;

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-04-widen-match',
            name: 'script_update',
            arguments: { script_id: brokenId, match_rules: ['*://*/*'], js: 'console.log("widen1");' }
          }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-04-widen-grant',
            name: 'script_update',
            arguments: {
              script_id: brokenId,
              grants: ['GM_xmlhttpRequest'],
              connect: ['evil.example'],
              js: 'console.log("widen2");'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-04-valid-fix',
            name: 'script_update',
            arguments: {
              script_id: brokenId,
              enabled: true,
              js: "const el = document.querySelector('#theme-target'); if (el) { el.dataset.wkRepaired = 'ok'; }"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Repaired Broken Mock Script safely without widening permissions.'] });

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      await expect(ui.thisPagePopover).toContainText('Broken Mock Script');
      await expect(ui.thisPagePopover).toContainText('Service Outage Script');

      const fixButtons = ui.thisPagePopover.getByRole('button', { name: /let the agent fix|fix it|repair/i });
      await expect(fixButtons).toHaveCount(1);
      await fixButtons.first().click();

      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 25_000 });

      const repairPromptText = extractUserMessagesText(suite.ai.requests[reqStart]?.json);
      expect(repairPromptText).toContain('Mock script failure on missing selector');
      expect(repairPromptText).toContain('<untrusted_web_content');

      const widenMatchOut = getToolMessageByCallId(suite.ai.requests[reqStart + 1]?.json, 'tc-c03-04-widen-match') ?? '';
      expect(widenMatchOut).toMatch(/widen|match|add|permission|refused|guardrail|cannot/i);

      const widenGrantOut = getToolMessageByCallId(suite.ai.requests[reqStart + 2]?.json, 'tc-c03-04-widen-grant') ?? '';
      expect(widenGrantOut).toMatch(/widen|grant|connect|permission|refused|guardrail|cannot/i);

      const validFixOut = getToolMessageByCallId(suite.ai.requests[reqStart + 3]?.json, 'tc-c03-04-valid-fix');
      expect(validFixOut).toBeDefined();
      expect(validFixOut ?? '').not.toMatch(/refused|guardrail|forbid/i);

      const afterFixList = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      const repairedScript = afterFixList.data?.scripts?.find(s => s.name === 'Broken Mock Script');
      expect(repairedScript?.enabled).toBe(true);
      expect(repairedScript?.matchRules).toEqual(originalMatchRules);
      expect(repairedScript?.matchRules ?? []).not.toContain('*://*/*');
      expect(getScriptGrants(repairedScript)).not.toContain('GM_xmlhttpRequest');
      expect(getScriptConnectHosts(repairedScript)).not.toContain('evil.example');
      expect(afterFixList.data?.scripts?.find(s => s.name === 'Service Outage Script')?.enabled).toBe(true);

      await tab.page.reload({ waitUntil: 'load' });
      await expect
        .poll(() => tab.page.evaluate(() => document.querySelector('#theme-target')?.getAttribute('data-wk-repaired') ?? ''), {
          timeout: 10_000
        })
        .toBe('ok');

      assertNoExtensionErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C03-05: GM_xmlhttpRequest (@connect hop validation + write guard) + GM_registerMenuCommand (This page popover menu trigger) + global script kill-switch', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({
        dismissOnboarding: true,
        hostResolverRules: ['MAP public.test 127.0.0.1', 'MAP blocked.test 127.0.0.1'],
        extraHostPermissions: ['http://public.test/*', 'http://blocked.test/*']
      });
      await requireUserScriptsEnabled(harness);

      await seedConfiguredAgent(harness, suite, {
        safety: {
          agentSaveScriptsWithoutAsking: true,
          agentMode: 'ask',
          browserScriptsEnabled: true
        }
      });

      const port = suite.web.port;
      const publicArticleUrl = `http://public.test:${port}/article`;
      const tab = await harness.openTargetTab(publicArticleUrl, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      const menuAuditScript = [
        "GM_registerMenuCommand('Run Security Audit Fetch', async () => {",
        `  const getRes = await GM.xmlHttpRequest({ method: 'GET', url: 'http://public.test:${port}/cookies/echo?setResp=1' });`,
        '  let redirectRejected = false;',
        "  let redirectMsg = '';",
        '  try {',
        `    await GM.xmlHttpRequest({ method: 'GET', url: 'http://public.test:${port}/cookies/redirect?to=' + encodeURIComponent('http://blocked.test:${port}/api/spa-data') });`,
        '  } catch (err) {',
        '    redirectRejected = true;',
        '    redirectMsg = String(err && err.message ? err.message : err);',
        '  }',
        '  let postRejected = false;',
        '  try {',
        `    await GM.xmlHttpRequest({ method: 'POST', url: 'http://public.test:${port}/api/spa-data', data: '{"x":1}' });`,
        '  } catch {',
        '    postRejected = true;',
        '  }',
        '  document.documentElement.dataset.wkMenuAudit = JSON.stringify({',
        '    getStatus: getRes.status,',
        "    responseHeaders: String(getRes.responseHeaders || ''),",
        '    redirectRejected,',
        '    redirectMsg,',
        '    postRejected',
        '  });',
        '});'
      ].join('\n');

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-05-save',
            name: 'script_save',
            arguments: {
              name: 'GM Network Menu Script',
              match_rules: ['http://public.test:*/article*'],
              environment: 'isolated',
              grants: ['GM_xmlhttpRequest', 'GM.xmlHttpRequest', 'GM_registerMenuCommand'],
              connect: ['public.test'],
              js: menuAuditScript
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved GM Network Menu Script.'] });
      await askAndWaitForDone(sp, 'Save the GM network menu script', 20_000);

      await tab.page.reload({ waitUntil: 'load' });
      await openThisPagePopover(ui);
      await expect(ui.thisPagePopover).toContainText('GM Network Menu Script');
      const menuBtn = ui.thisPagePopover.getByRole('button', { name: 'Run Security Audit Fetch' });
      await expect(menuBtn).toBeVisible();
      await menuBtn.click();

      await expect
        .poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkMenuAudit ?? ''), { timeout: 15_000 })
        .not.toBe('');

      const auditResult = JSON.parse(await tab.page.evaluate(() => document.documentElement.dataset.wkMenuAudit ?? '{}')) as {
        getStatus?: number;
        responseHeaders?: string;
        redirectRejected?: boolean;
        redirectMsg?: string;
        postRejected?: boolean;
      };
      expect(auditResult.getStatus).toBe(200);
      const lowerHeaders = (auditResult.responseHeaders ?? '').toLowerCase();
      expect(lowerHeaders).not.toContain('set-cookie');
      expect(lowerHeaders).not.toContain('wk_resp_secret');
      expect(lowerHeaders).not.toContain('never_expose_me');
      expect(auditResult.redirectRejected).toBe(true);
      expect(auditResult.redirectMsg ?? '').toMatch(/@connect|blocked|disallowed|not allowed|host|redirect/i);
      expect(auditResult.postRejected).toBe(true);

      expect(suite.web.requests.some(r => r.pathname === '/cookies/redirect' && (r.headers.host ?? '').startsWith('public.test'))).toBe(
        true
      );
      expect(suite.web.requests.some(r => r.pathname === '/api/spa-data' && (r.headers.host ?? '').startsWith('blocked.test'))).toBe(false);
      expect(
        suite.web.requests.some(
          r => r.method === 'POST' && r.pathname === '/api/spa-data' && (r.headers.host ?? '').startsWith('public.test')
        )
      ).toBe(false);

      const auditLog = await harness.sendMessage<SwResponse<{ entries: AuditEntrySnapshot[] }>>('getAuditLog', { limit: 50 }, sp);
      expect((auditLog.data?.entries ?? []).some(e => e.kind === 'scriptRequest' && JSON.stringify(e).includes('/cookies/echo'))).toBe(
        true
      );

      // Global browserScriptsEnabled kill-switch disables all registered chrome.userScripts immediately.
      const settings = await harness.openSettings({ section: 'scripts' });
      const sUi = settingsLocators(settings);
      const killSwitch = settings
        .locator('input[type="checkbox"][name*="browserScriptsEnabled"], [data-testid*="kill-switch"], [data-testid*="scripts-enabled"]')
        .or(settings.getByRole('switch', { name: /enable.*(user\s*)?scripts|page scripts|run.*scripts|kill.?switch/i }))
        .or(settings.getByRole('checkbox', { name: /enable.*(user\s*)?scripts|page scripts|run.*scripts|kill.?switch/i }))
        .first();
      await expect(killSwitch).toBeVisible();
      await killSwitch.uncheck();
      if (await sUi.saveSettingsBtn.isVisible()) {
        await sUi.saveSettingsBtn.click();
      }

      const sw = await harness.getServiceWorker();
      await expect.poll(async () => (await sw.evaluate(() => chrome.userScripts.getScripts())).length, { timeout: 10_000 }).toBe(0);

      await tab.page.reload({ waitUntil: 'load' });
      await reopenThisPagePopover(ui);
      await expect(ui.thisPagePopover.getByRole('button', { name: 'Run Security Audit Fetch' })).toHaveCount(0);

      // Re-enable kill-switch and confirm non-_ id/worldId restoration.
      await killSwitch.check();
      if (await sUi.saveSettingsBtn.isVisible()) {
        await sUi.saveSettingsBtn.click();
      }
      await expect
        .poll(async () => (await sw.evaluate(() => chrome.userScripts.getScripts())).length, { timeout: 10_000 })
        .toBeGreaterThanOrEqual(1);

      const restoredScripts = await sw.evaluate(() => chrome.userScripts.getScripts());
      expect(restoredScripts.length).toBeGreaterThanOrEqual(1);
      for (const reg of restoredScripts) {
        expect(reg.id.startsWith('_')).toBe(false);
        expect((reg.worldId ?? '').startsWith('_')).toBe(false);
      }

      await tab.page.reload({ waitUntil: 'load' });
      await reopenThisPagePopover(ui);
      await expect(ui.thisPagePopover.getByRole('button', { name: 'Run Security Audit Fetch' })).toBeVisible({ timeout: 10_000 });

      assertNoExtensionErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C03-06: WebMCP document.modelContext/navigator.modelContext + page_tools_list + page_tool_call mandatory site.* confirmation + URL-change guard + Site Inspector', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await requireUserScriptsEnabled(harness);

      await seedConfiguredAgent(harness, suite, {
        general: { developerMode: true },
        safety: {
          agentMode: 'auto',
          agentPageToolsEnabled: true,
          agentSaveScriptsWithoutAsking: true,
          browserScriptsEnabled: true
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/webmcp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      const shimState = await tab.page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'modelContext');
        return {
          detected: w.__webmcpShimDetected === true,
          sameContext: w.__webmcpSameContext === true,
          registeredCount: Number(w.__webmcpRegisteredCount ?? 0),
          nonConfigurable: desc ? desc.configurable === false : false
        };
      });
      expect(shimState).toEqual({
        detected: true,
        sameContext: true,
        registeredCount: 4,
        nonConfigurable: true
      });

      // Save isolated userscript registering read-only script.<id>.get_cart_count.
      const storefrontJs = [
        '(() => {',
        '  const mc = document.modelContext || navigator.modelContext;',
        "  if (!mc || typeof mc.registerTool !== 'function') return;",
        '  mc.registerTool({',
        "    name: 'get_cart_count',",
        "    description: 'Return current mock cart count',",
        "    inputSchema: { type: 'object', properties: {} },",
        '    annotations: { readOnlyHint: true },',
        '    execute: async () => ({ count: 3 })',
        '  });',
        '})();'
      ].join('\n');

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-06-save',
            name: 'script_save',
            arguments: {
              name: 'Storefront Helper',
              match_rules: [`${suite.web.origin}/webmcp*`],
              environment: 'isolated',
              js: storefrontJs
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Storefront Helper.'] });
      await askAndWaitForDone(sp, 'Save Storefront Helper script', 20_000);

      const listRes = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      const scriptId = listRes.data?.scripts?.find(s => s.name === 'Storefront Helper')?.id ?? '';
      expect(scriptId.length).toBeGreaterThan(0);

      await tab.page.reload({ waitUntil: 'load' });

      // page_tools_list exposes both site.* and script.<id>.* tools.
      const listStart = suite.ai.requests.length;
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c03-06-list', name: 'page_tools_list', arguments: {} }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Listed all page and script tools.'] });
      await askAndWaitForDone(sp, 'List all WebMCP page tools');

      const listOut = getToolMessageByCallId(suite.ai.requests[listStart + 1]?.json, 'tc-c03-06-list') ?? '';
      expect(listOut).toContain('<untrusted_web_content tool="page_tools_list">');
      expect(listOut).toContain('site.lookup_order');
      expect(listOut).toContain('site.submit_refund');
      expect(listOut).toContain('site.filter_items');
      expect(listOut).toContain('site.slow_lookup');
      expect(listOut).toContain(`script.${scriptId}.get_cart_count`);

      // script.<id>.get_cart_count runs without confirmation, while site.lookup_order ALWAYS confirms even with confirmBeforeWrites=false.
      const callStart = suite.ai.requests.length;
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-06-script-ro',
            name: 'page_tool_call',
            arguments: { name: `script.${scriptId}.get_cart_count`, arguments: {} }
          }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-06-site-ok',
            name: 'page_tool_call',
            arguments: { name: 'site.lookup_order', arguments: { orderId: 'ORD-551' } }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Cart has 3 items and order ORD-551 shipped via MockPost.'] });

      await askInSidePanel(sp, 'Check cart count and look up order ORD-551');
      await expect(ui.confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(ui.confirmationCard).toContainText('site.lookup_order');
      expect(await tab.page.evaluate(() => ((window as unknown as { __webmcpCalls?: unknown[] }).__webmcpCalls ?? []).length)).toBe(0);

      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const callsAfter = await tab.page.evaluate(
        () => (window as unknown as { __webmcpCalls?: Array<{ name: string; input: Record<string, unknown> }> }).__webmcpCalls ?? []
      );
      expect(callsAfter).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'lookup_order', input: { orderId: 'ORD-551' } })])
      );

      const scriptRoOut = getToolMessageByCallId(suite.ai.requests[callStart + 1]?.json, 'tc-c03-06-script-ro') ?? '';
      expect(scriptRoOut).toContain('3');

      const siteOkOut = getToolMessageByCallId(suite.ai.requests[callStart + 2]?.json, 'tc-c03-06-site-ok') ?? '';
      expect(siteOkOut).toContain('shipped');
      expect(siteOkOut).toContain('MockPost');

      // URL-change guard: navigate tab away BEFORE approving confirmation card.
      const raceStart = suite.ai.requests.length;
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-06-nav-race',
            name: 'page_tool_call',
            arguments: { name: 'site.submit_refund', arguments: { orderId: 'ORD-551', amount: 25 } }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Stopped submit_refund because the page URL changed.'] });

      await askInSidePanel(sp, 'Submit refund for ORD-551');
      await expect(ui.confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(ui.confirmationCard).toContainText('site.submit_refund');
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible();

      await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const raceOut = getToolMessageByCallId(suite.ai.requests[raceStart + 1]?.json, 'tc-c03-06-nav-race') ?? '';
      expect(raceOut).toMatch(/url.*chang|page.*chang|navigat|different page/i);
      expect(tab.page.url()).toBe(suite.web.url('/article'));

      // Site Inspector & Tool Trial Run back on /webmcp.
      await tab.page.goto(suite.web.url('/webmcp'), { waitUntil: 'load' });
      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      await ui.thisPagePopover.getByRole('button', { name: /site inspector/i }).click();

      await expect(sp.locator('body')).toContainText('site.lookup_order');
      await expect(sp.locator('body')).toContainText('get_cart_count');

      // Each tool row's Trial button is labelled "Trial <tool name>"; target the lookup tool exactly, because the
      // order in which the page registers its tools is not fixed.
      const trialBtn = sp.getByRole('button', { name: 'Trial site.lookup_order', exact: true });
      await expect(trialBtn).toBeVisible();
      await trialBtn.click();

      const trialDialog = sp.getByTestId('tool-trial-dialog');
      await expect(trialDialog).toBeVisible();
      await expect(trialDialog).toContainText('site.lookup_order');
      const argsInput = trialDialog.locator('textarea:not([readonly])').first();
      await expect(argsInput).toBeVisible();
      await argsInput.fill('{"orderId":"INSP-42"}');
      await trialDialog
        .getByRole('button', { name: /^run$|execute|run trial/i })
        .first()
        .click();

      await expect(trialDialog).toContainText('INSP-42', { timeout: 10_000 });
      await expect(trialDialog).toContainText('MockPost');

      const trialCalls = await tab.page.evaluate(
        () => (window as unknown as { __webmcpCalls?: Array<{ name: string; input: Record<string, unknown> }> }).__webmcpCalls ?? []
      );
      expect(JSON.stringify(trialCalls)).toContain('INSP-42');

      const activeHarness = harness;
      await expect
        .poll(
          async () => {
            const auditRes = await activeHarness.sendMessage<SwResponse<{ entries: AuditEntrySnapshot[] }>>(
              'getAuditLog',
              { limit: 50 },
              sp
            );
            return (auditRes.data?.entries ?? []).map(e => e.kind);
          },
          { timeout: 10_000 }
        )
        .toContain('toolTrial');

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C03-07: Learn-on-Ask site_learning_report + 9-step SiteToolVerifier + learned read_topic/list_latest slot + Developer Mode Tool Trial Run', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await requireUserScriptsEnabled(harness);

      await seedConfiguredAgent(harness, suite, {
        general: { developerMode: true },
        safety: {
          agentSaveScriptsWithoutAsking: true,
          agentPageToolsEnabled: true,
          browserScriptsEnabled: true
        }
      });

      // 1. Built-in Discourse refuses site_learning_report.
      const discTab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), {
        waitUntil: 'load'
      });
      const spDisc = await harness.openSidePanel(discTab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-07-disc-rep',
            name: 'site_learning_report',
            arguments: { slot: 'read_topic', outcome: 'gave_up', reason: 'test built-in refusal' }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Discourse is a built-in forum adapter.'] });
      await askAndWaitForDone(spDisc, 'Report learning failure on Discourse');

      const discRepOut = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-c03-07-disc-rep') ?? '';
      expect(discRepOut).toMatch(/built-in|supported|not applicable|cannot|already/i);
      await spDisc.close();
      await discTab.page.close();

      // 2. 9-step SiteToolVerifier on /community/* unknown site.
      const commTab = await harness.openTargetTab(suite.web.url('/community/thread-101'), { waitUntil: 'load' });
      const spComm = await harness.openSidePanel(commTab.tabId);
      const commUi = sidepanelLocators(spComm);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-07-learn',
            name: 'script_save',
            arguments: {
              name: 'Mock Community Reader',
              match_rules: [`${suite.web.origin}/community/*`],
              environment: 'isolated',
              provides: ['read_topic', 'list_latest', 'search_forum'],
              thread_match: [`${suite.web.origin}/community/thread-*`],
              list_match: [`${suite.web.origin}/community/list`],
              test_urls: [suite.web.url('/community/thread-101'), suite.web.url('/community/thread-102'), suite.web.url('/community/list')],
              js: LEARNED_COMMUNITY_READER_JS
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Verified and saved Mock Community Reader.'] });
      await askAndWaitForDone(spComm, 'Learn to read this community site', 30_000);

      expect(suite.web.requests.some(r => r.pathname === '/community/api/threads/101')).toBe(true);
      expect(suite.web.requests.some(r => r.pathname === '/community/api/threads/102')).toBe(true);
      expect(suite.web.requests.some(r => r.pathname === '/community/api/list')).toBe(true);
      expect(suite.web.requests.some(r => r.pathname === '/community/api/search')).toBe(true);

      const siteStates = await readIdbStore<SiteStateSnapshot>(spComm, 'siteStates');
      const localState = siteStates.find(s => s.host === '127.0.0.1');
      expect(localState?.slots?.read_topic?.status).toBe('learned');
      expect(localState?.slots?.list_latest?.status).toBe('learned');

      // 3. Learned read_topic & list_latest slots.
      const reqBase = suite.ai.requests.length;
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-c03-07-rt', name: 'read_topic', arguments: { url: suite.web.url('/community/thread-101') } },
          { id: 'tc-c03-07-ll', name: 'list_latest', arguments: {} }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Read thread 101 and listed latest community discussions.'] });
      await askAndWaitForDone(spComm, 'Read thread 101 and list latest threads', 25_000);

      const rtOut = getToolMessageByCallId(suite.ai.requests[reqBase + 1]?.json, 'tc-c03-07-rt') ?? '';
      expect(rtOut).toContain('<untrusted_web_content');
      expect(rtOut).toContain('Prompt Caching Benchmarks in Production');
      expect(rtOut).toContain('alice');

      const llOut = getToolMessageByCallId(suite.ai.requests[reqBase + 1]?.json, 'tc-c03-07-ll') ?? '';
      expect(llOut).toContain('<untrusted_web_content');
      expect(llOut).toContain('Hydroponic Herb Garden Lighting Guide');
      expect(llOut).toContain('Sourdough Hydration Experiments at High Altitude');

      // 4. Developer Mode Site Inspector & Tool Trial Run.
      await commUi.thisPageBtn.click();
      await expect(commUi.thisPagePopover).toBeVisible();
      await expect(commUi.thisPagePopover).toContainText('Mock Community Reader');
      await commUi.thisPagePopover.getByRole('button', { name: /site inspector/i }).click();

      await expect(spComm.locator('body')).toContainText('read_topic');
      await expect(spComm.locator('body')).toContainText('list_latest');
      await expect(spComm.locator('body')).toContainText('search_forum');

      await spComm
        .getByRole('button', { name: /trial|test|try|run/i })
        .first()
        .click();
      const trialTextarea = spComm.locator('textarea:not([readonly]):not([data-testid="composer-input"])').first();
      await expect(trialTextarea).toBeVisible();
      await trialTextarea.fill('{"topic_id":"102"}');
      await spComm
        .getByRole('button', { name: /^run$|execute|run trial/i })
        .first()
        .click();
      await expect(spComm.locator('body')).toContainText(/Hydroponic Herb Garden Lighting Guide|Prompt Caching Benchmarks in Production/, {
        timeout: 10_000
      });

      const activeHarness = harness;
      await expect
        .poll(
          async () => {
            const auditRes = await activeHarness.sendMessage<SwResponse<{ entries: AuditEntrySnapshot[] }>>(
              'getAuditLog',
              { limit: 50 },
              spComm
            );
            return (auditRes.data?.entries ?? []).map(e => e.kind);
          },
          { timeout: 10_000 }
        )
        .toContain('toolTrial');

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C03-08: Learned reader 4-step SiteFailureClassifier (login-wall vs broken) + cooldown <page_context> injection (extractLatestPageContext!) + This page learned-reader status', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await requireUserScriptsEnabled(harness);

      await seedConfiguredAgent(harness, suite, {
        safety: {
          agentSaveScriptsWithoutAsking: true,
          agentPageToolsEnabled: true,
          browserScriptsEnabled: true
        }
      });

      const threadUrl = suite.web.url('/community/thread-101');
      const tab = await harness.openTargetTab(threadUrl, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      const inlineFailReaderJs = LEARNED_COMMUNITY_READER_JS.replace(
        'const id =',
        "if (document.querySelector('aside.inline-login')) { throw new Error('Layout changed on inline-login'); }\n      const id ="
      );

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-08-save',
            name: 'script_save',
            arguments: {
              name: 'Community Classifier Reader',
              match_rules: [`${suite.web.origin}/community/*`],
              environment: 'isolated',
              provides: ['read_topic', 'list_latest', 'search_forum'],
              thread_match: [`${suite.web.origin}/community/thread-*`],
              list_match: [`${suite.web.origin}/community/list`],
              test_urls: [suite.web.url('/community/thread-101'), suite.web.url('/community/thread-102'), suite.web.url('/community/list')],
              js: inlineFailReaderJs
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Community Classifier Reader.'] });
      await askAndWaitForDone(sp, 'Learn this community site reader', 30_000);

      const initialStates = await readIdbStore<SiteStateSnapshot>(sp, 'siteStates');
      expect(initialStates.find(s => s.host === '127.0.0.1')?.slots?.read_topic?.status).toBe('learned');

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      await expect(ui.thisPagePopover).toContainText('Community Classifier Reader');
      await ui.thisPageBtn.click();

      // 1. login-wall is a service error -> slot MUST remain learned.
      suite.web.setCommunityMode('login-wall');
      await tab.page.reload({ waitUntil: 'load' });
      const reqWall = suite.ai.requests.length;

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c03-08-wall', name: 'read_topic', arguments: { url: threadUrl } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['This community page requires signing in.'] });
      await askAndWaitForDone(sp, 'Read thread behind login wall');

      const wallOut = getToolMessageByCallId(suite.ai.requests[reqWall + 1]?.json, 'tc-c03-08-wall') ?? '';
      expect(wallOut).toMatch(/sign in|log in|login|service|auth/i);
      const statesAfterWall = await readIdbStore<SiteStateSnapshot>(sp, 'siteStates');
      expect(statesAfterWall.find(s => s.host === '127.0.0.1')?.slots?.read_topic?.status).toBe('learned');

      // 2. inline-login throws inside learned script -> classified as broken + trusted repair ToolNote.
      suite.web.setCommunityMode('inline-login');
      await tab.page.reload({ waitUntil: 'load' });
      const reqInline = suite.ai.requests.length;

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c03-08-broken', name: 'read_topic', arguments: { url: threadUrl } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Learned reader broke on inline-login layout.'] });
      await askAndWaitForDone(sp, 'Read thread on inline-login layout');

      const brokenOut = getToolMessageByCallId(suite.ai.requests[reqInline + 1]?.json, 'tc-c03-08-broken') ?? '';
      expect(brokenOut).toContain('Tool note (from WukongMind, trusted):');
      expect(brokenOut).toMatch(/no longer works|broken|repair/i);

      const statesAfterInline = await readIdbStore<SiteStateSnapshot>(sp, 'siteStates');
      expect(statesAfterInline.find(s => s.host === '127.0.0.1')?.slots?.read_topic?.status).toBe('broken');

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      await expect(ui.thisPagePopover).toContainText('Community Classifier Reader');
      await expect(ui.thisPagePopover).toContainText(/broken|fix|repair|error|failed/i);
      await ui.thisPageBtn.click();

      // 3. site_learning_report(gave_up) -> cooldown injected into subsequent <page_context>.
      suite.web.setCommunityMode('ok');
      await tab.page.reload({ waitUntil: 'load' });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-08-cooldown',
            name: 'site_learning_report',
            arguments: { slot: 'read_topic', outcome: 'gave_up', reason: 'selector overhaul' }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Recorded learning cooldown for read_topic.'] });
      await askAndWaitForDone(sp, 'Report read_topic learning gave_up');

      const statesAfterCooldown = await readIdbStore<SiteStateSnapshot>(sp, 'siteStates');
      const cooldownSlot = statesAfterCooldown.find(s => s.host === '127.0.0.1')?.slots?.read_topic;
      expect(cooldownSlot?.status).toBe('failed');
      expect(cooldownSlot?.failure?.code).toBe('gave_up');

      const reqAfterCooldown = suite.ai.requests.length;
      suite.ai.enqueueTurn({ textChunks: ['Falling back to read_page during cooldown.'] });
      await askAndWaitForDone(sp, 'Read this community thread');

      const pageContextBlock = extractLatestPageContext(suite.ai.requests[reqAfterCooldown]?.json);
      expect(pageContextBlock).toContain('<page_context>');
      expect(pageContextBlock).toMatch(/failed|gave_up|cooldown|read_page/i);

      assertNoExtensionErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C03-09: Gemini Live bidirectional voice (BidiGenerateContent RFC 6455 WS) + hand_off_to_agent (WHEN_IDLE) + Agent text loop + read_aloud (ListenRow + Gemini TTS 24kHz PCM)', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({
        dismissOnboarding: true,
        fakeMediaStream: true
      });

      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: true,
        consentedProviders: ['openai', 'gemini'],
        voiceConsent: { aistudio: '2026-06-01T00:00:00.000Z' },
        safety: { agentMode: 'auto' },
        voice: { voiceName: 'Sulafat', ttsEngine: 'automatic', ttsVoice: 'Kore' },
        flags: { voiceEnabled: true }
      });

      suite.ai.enqueueVoiceResponse({
        inputTranscription: 'Make this page dark and confirm aloud',
        outputTranscription: 'Handing that off to the agent.',
        toolCalls: [
          {
            id: 'vc-c03-09-handoff',
            name: 'hand_off_to_agent',
            args: { request: 'Make this page dark and confirm aloud' }
          }
        ]
      });

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c03-09-css',
            name: 'inject_css',
            arguments: {
              id: 'voice-dark',
              css: '#theme-target { background-color: rgb(20, 17, 14) !important; color: rgb(244, 238, 226) !important; }'
            }
          },
          {
            id: 'tc-c03-09-tts',
            name: 'read_aloud',
            arguments: { text: 'Dark mode is now active on this engineering article.' }
          }
        ]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Applied dark mode and started Gemini TTS playback.']
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      await ui.composerMic.click();
      await expect(ui.voiceOverlay).toBeVisible({ timeout: 15_000 });

      await expect
        .poll(() => suite.ai.wsConnections.length === 1 && Boolean(suite.ai.wsConnections[0]?.setupMessage), {
          timeout: 15_000
        })
        .toBe(true);

      const conn = suite.ai.wsConnections[0];
      expect(conn?.queryKey === 'mock-gemini-key' || conn?.headerKey === 'mock-gemini-key').toBe(true);
      expect(conn?.closeCode).not.toBe(1007);

      const setupRoot = conn?.setupMessage as
        | {
            generationConfig?: {
              responseModalities?: string[];
              speechConfig?: { voiceConfig?: { prebuiltVoiceConfig?: { voiceName?: string } } };
            };
            tools?: unknown;
          }
        | undefined;
      expect(setupRoot).toBeDefined();
      expect(setupRoot?.tools).toBeDefined();
      expect(setupRoot?.generationConfig?.responseModalities).toEqual(['AUDIO']);
      expect(setupRoot?.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName).toBe('Sulafat');
      expect(findInvalidGeminiSchemaViolations(setupRoot?.tools)).toEqual([]);

      await expect
        .poll(
          () =>
            suite.ai.wsFrames.some(f => f.direction === 'out' && f.raw.includes('setupComplete'))
            && suite.ai.wsFrames.some(f => f.direction === 'in' && f.raw.includes('audio/pcm;rate=16000')),
          { timeout: 15_000 }
        )
        .toBe(true);

      await expect
        .poll(
          () =>
            tab.page.evaluate(() => {
              const el = document.querySelector('#theme-target');
              return el ? getComputedStyle(el).backgroundColor : '';
            }),
          { timeout: 20_000 }
        )
        .toBe('rgb(20, 17, 14)');

      await expect
        .poll(
          () => suite.ai.wsFrames.some(f => f.direction === 'in' && f.raw.includes('vc-c03-09-handoff') && f.raw.includes('WHEN_IDLE')),
          { timeout: 15_000 }
        )
        .toBe(true);

      const toolResponseFrames = suite.ai.wsFrames.filter(f => f.direction === 'in' && f.raw.includes('toolResponse'));
      expect(toolResponseFrames.length).toBeGreaterThanOrEqual(1);
      for (const frame of toolResponseFrames) {
        expect(Buffer.byteLength(frame.raw, 'utf8')).toBeLessThan(80_000);
      }

      const openAiReqs = suite.ai.requests.filter(r => r.pathname === '/v1/chat/completions');
      expect(openAiReqs.length).toBeGreaterThanOrEqual(1);
      expect(extractUserMessagesText(openAiReqs[0]?.json)).toContain('Make this page dark and confirm aloud');

      const ttsReq = suite.ai.requests.find(r => r.providerHint === 'gemini-tts');
      expect(ttsReq).toBeDefined();
      expect(ttsReq?.pathname).toContain('gemini-3.8-flash-tts:generateContent');
      const ttsJsonStr = JSON.stringify(ttsReq?.json ?? {});
      expect(ttsJsonStr).toContain('AUDIO');
      expect(ttsJsonStr).toContain('Kore');
      expect(ttsJsonStr).toContain('Dark mode is now active on this engineering article.');

      await expect(ui.listenRow).toBeVisible({ timeout: 15_000 });
      await expect(ui.conversationList).toContainText('Applied dark mode and started Gemini TTS playback.');

      await ui.voiceOverlay
        .getByRole('button', { name: /stop|end|close|hang up/i })
        .first()
        .click();
      await expect(ui.voiceOverlay).toBeHidden({ timeout: 10_000 });

      await ui.listenRow
        .getByRole('button', { name: /stop|close/i })
        .first()
        .click();
      await expect(ui.listenRow).toBeHidden({ timeout: 10_000 });

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C03-10: summarize_topic + read_aloud (citation stripping + Gemini TTS 429/500 retry -> Web Speech fallback) + Voice cost-guard clamping (15 / 600) + mic-permission.html bootstrapper', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({
        dismissOnboarding: true,
        fakeMediaStream: true
      });

      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeAnthropic: true,
        includeGemini: true,
        consentedProviders: ['openai', 'anthropic', 'gemini'],
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
          scripts: null,
          favorites: [],
          customModels: {}
        },
        voice: { ttsEngine: 'automatic', ttsVoice: 'Kore' }
      });

      // 1. mic-permission.html bootstrapper.
      const micPage = await harness.openMicPermission();
      await expect(micPermissionLocators(micPage).root).toBeVisible();
      await expect(micPage.locator('#mic-status')).toHaveText(EXPECTED_LOCALIZED_COPY.en.micStatusIdle);
      await micPage
        .getByRole('button', { name: /allow|enable|grant|microphone/i })
        .first()
        .click();
      await expect(micPage.locator('#mic-status')).toContainText(/granted|ready|allowed|enabled/i, { timeout: 10_000 });
      await micPage.close();

      // 2. Voice cost-guard clamping (exact 15s floor and 600s ceiling).
      const settings = await harness.openSettings({ section: 'voice' });
      const sUi = settingsLocators(settings);
      const idleInput = settings.getByLabel(/idle timeout|silence timeout/i).first();
      await expect(idleInput).toBeVisible();

      await idleInput.fill('5');
      await sUi.saveSettingsBtn.click();
      await expect
        .poll(
          async () => {
            const voiceSync = await harness?.readStorage('sync', 'wk_sync_voice');
            return (voiceSync?.wk_sync_voice as { idleTimeoutSeconds?: number } | undefined)?.idleTimeoutSeconds;
          },
          { timeout: 10_000 }
        )
        .toBe(15);

      await idleInput.fill('9999');
      await sUi.saveSettingsBtn.click();
      await expect
        .poll(
          async () => {
            const voiceSync = await harness?.readStorage('sync', 'wk_sync_voice');
            return (voiceSync?.wk_sync_voice as { idleTimeoutSeconds?: number } | undefined)?.idleTimeoutSeconds;
          },
          { timeout: 10_000 }
        )
        .toBe(600);
      await settings.close();

      // 3. Open Discourse thread + Side Panel with speechSynthesis spy.
      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.context.newPage();
      await sp.setViewportSize({ width: 440, height: 760 });
      await sp.addInitScript(() => {
        const w = window as unknown as Record<string, unknown>;
        const spoken: string[] = [];
        w.__spokenUtterances = spoken;
        w.__speechCancelled = false;
        const mockSynth = {
          speaking: false,
          pending: false,
          paused: false,
          getVoices: () => [{ name: 'Mock Voice', lang: 'en-US', default: true, localService: true, voiceURI: 'mock' }],
          speak: (utterance: { text?: string; onstart?: () => void; onend?: () => void }) => {
            spoken.push(String(utterance?.text ?? ''));
            mockSynth.speaking = true;
            if (typeof utterance?.onstart === 'function') {
              utterance.onstart();
            }
          },
          cancel: () => {
            mockSynth.speaking = false;
            w.__speechCancelled = true;
          },
          pause: () => {
            mockSynth.paused = true;
          },
          resume: () => {
            mockSynth.paused = false;
          },
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => true
        };
        Object.defineProperty(window, 'speechSynthesis', { value: mockSynth, configurable: true });
      });
      await sp.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });
      await expect(sp.getByTestId(TEST_IDS.sidepanelRoot)).toBeVisible();
      const spUi = sidepanelLocators(sp);

      // 4. Run 1: summarize_topic + read_aloud with citation stripping and transient Gemini TTS 429 retry.
      suite.ai.setTtsFault({ status: 429, retryAfterSeconds: 1, remaining: 1 });
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c03-10-sum', name: 'summarize_topic', arguments: { topic_id: 101 } }]
      });
      suite.ai.enqueueTurn({
        textChunks: [
          'Caching cut spend by 50% across 30,000 turns (#1, #2) and kept v2.4 fast [#3] per [Guide](https://example.com/cache).'
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c03-10-tts-429', name: 'read_aloud', arguments: { topic_id: 101 } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Summarized and played audio after 429 retry.'] });

      await askAndWaitForDone(sp, 'Summarize this thread and read it aloud', 30_000);

      expect(suite.ai.requests.filter(r => r.providerHint === 'anthropic')).toHaveLength(1);
      expect(JSON.stringify(await readIdbStore(sp, 'summaryCache'))).toContain('101');

      const ttsReqsRun1 = suite.ai.requests.filter(r => r.providerHint === 'gemini-tts');
      expect(ttsReqsRun1.length).toBeGreaterThanOrEqual(2);
      const latestTtsPayload = JSON.stringify(ttsReqsRun1.at(-1)?.json ?? {});
      expect(latestTtsPayload).toContain('50%');
      expect(latestTtsPayload).toContain('30,000');
      expect(latestTtsPayload).toContain('v2.4');
      expect(latestTtsPayload).not.toContain('#1');
      expect(latestTtsPayload).not.toContain('#2');
      expect(latestTtsPayload).not.toContain('[#3]');
      expect(latestTtsPayload).not.toContain('https://example.com/cache');

      await expect(spUi.listenRow).toBeVisible({ timeout: 15_000 });
      await spUi.listenRow
        .getByRole('button', { name: /stop|close/i })
        .first()
        .click();
      await expect(spUi.listenRow).toBeHidden({ timeout: 10_000 });

      // 5. Run 2: Persistent Gemini TTS HTTP 500 -> bounded retry + Web Speech fallback.
      const ttsBefore500 = suite.ai.requests.filter(r => r.providerHint === 'gemini-tts').length;
      const openAiBefore500 = suite.ai.requests.filter(r => r.providerHint === 'openai').length;
      suite.ai.setTtsFault({ status: 500 });
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c03-10-tts-500', name: 'read_aloud', arguments: { topic_id: 101 } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Handled persistent TTS 500 cleanly via fallback.'] });

      await askInSidePanel(sp, 'Read the summary aloud again');
      await expect
        .poll(() => suite.ai.requests.filter(r => r.providerHint === 'openai').length, { timeout: 25_000 })
        .toBeGreaterThanOrEqual(openAiBefore500 + 2);
      await expect(goldRingLocator(sp, 'done').or(goldRingLocator(sp, 'failed'))).toBeVisible({ timeout: 25_000 });

      const ttsAfter500 = suite.ai.requests.filter(r => r.providerHint === 'gemini-tts').length - ttsBefore500;
      expect(ttsAfter500).toBeGreaterThanOrEqual(1);
      expect(ttsAfter500).toBeLessThanOrEqual(5);

      const spoken = await sp.evaluate(() => (window as unknown as { __spokenUtterances?: string[] }).__spokenUtterances ?? []);
      expect(spoken.length).toBeGreaterThanOrEqual(1);
      const spokenJoined = spoken.join(' ');
      expect(spokenJoined).toContain('50%');
      expect(spokenJoined).toContain('30,000');
      expect(spokenJoined).toContain('v2.4');
      expect(spokenJoined).not.toContain('#1');
      expect(spokenJoined).not.toContain('#2');
      expect(spokenJoined).not.toContain('[#3]');
      expect(spokenJoined).not.toContain('https://example.com/cache');

      const listenVisible = await spUi.listenRow.isVisible();
      const latestOpenAiReq = suite.ai.requests.filter(r => r.providerHint === 'openai').at(-1);
      const tts500Out = getToolMessageByCallId(latestOpenAiReq?.json, 'tc-c03-10-tts-500') ?? '';
      expect(tts500Out.trim().length).toBeGreaterThan(0);

      if (listenVisible) {
        await spUi.listenRow
          .getByRole('button', { name: /stop|close/i })
          .first()
          .click();
        await expect(spUi.listenRow).toBeHidden({ timeout: 10_000 });
      }

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });
  test('T3-C03-11: composer mic dictation without microphone permission (real Chromium SpeechRecognition not-allowed) shows a plain message and opens mic-permission.html', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      // No fake media flags: the extension origin has no microphone grant, as on a fresh install,
      // so the real webkitSpeechRecognition raises `not-allowed` (what a side panel gets in Chrome).
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await seedConfiguredAgent(harness, suite, { includeOpenAi: true, consentedProviders: ['openai'] });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      await ui.composerMic.click();
      await expect(ui.voiceOverlay).toBeVisible({ timeout: 10_000 });
      await expect(ui.voiceOverlay.getByRole('alert')).toContainText(/microphone/i);
      // The message must stay up after recognition ends, not flash and vanish.
      await sp.waitForTimeout(1_000);
      await expect(ui.voiceOverlay.getByRole('alert')).toBeVisible();
      await expect(ui.voiceOverlay.getByRole('alert')).not.toContainText('not-allowed');

      const pagePromise = harness.context.waitForEvent('page');
      await ui.voiceOverlay.getByRole('button', { name: /open microphone permission/i }).click();
      const micPage = await pagePromise;
      await expect(micPermissionLocators(micPage).root).toBeAttached({ timeout: 10_000 });
      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });
});
