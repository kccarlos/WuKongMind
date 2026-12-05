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
  getExtensionOnlyErrors,
  getToolMessageByCallId,
  readIdbStore,
  requireUserScriptsEnabled,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import { DESIGN_TOKENS, TEST_IDS, goldRingLocator, settingsLocators, sidepanelLocators } from '../helpers/selectors';

interface ScriptSnapshot {
  readonly id?: string;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly matchRules?: readonly string[];
  readonly consecutiveLoadErrors?: number;
  readonly disabledReason?: string;
  readonly errors?: ReadonlyArray<{ readonly kind?: string; readonly message?: string }>;
}

interface SiteStateSnapshot {
  readonly host?: string;
  readonly slots?: Readonly<
    Record<
      string,
      {
        readonly status?: string;
        readonly failure?: { readonly code?: string };
      }
    >
  >;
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

test.describe('Tier 4 — Real-World Workloads (Part 2: Userscripts & Learn-on-Ask)', () => {
  test('T4-W02-01: Agent-authored userscript full lifecycle: customize /article -> script_save (verify-before-save with location.search guard) -> user approves -> GM_addStyle / GM_setValue / GM_ai -> GM_registerMenuCommand in This page -> script_update + version history rollback', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await requireUserScriptsEnabled(harness);

      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeAnthropic: true,
        consentedProviders: ['openai', 'anthropic'],
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
          favorites: [],
          customModels: {}
        },
        safety: {
          agentSaveScriptsWithoutAsking: false,
          browserScriptsEnabled: true,
          browserScriptsAIEnabled: true
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      const v1Js = [
        "GM_addStyle('#theme-target { border-left: 6px solid rgb(176, 127, 12) !important; }');",
        "const runs = Number(GM_getValue('runs', 0)) + 1;",
        "GM_setValue('runs', runs);",
        "const badge = document.createElement('div');",
        "badge.id = 'wk-custom-badge';",
        "badge.textContent = 'Custom v1 #' + String(runs);",
        'document.body.prepend(badge);',
        "GM_registerMenuCommand('Highlight Heading', () => {",
        "  document.documentElement.dataset.wkMenuClicked = 'v1';",
        '});',
        "if (location.search === '?runai=1') {",
        "  void GM_ai('Summarize title in 3 words').then(res => {",
        '    document.documentElement.dataset.wkGmAiOut = String(res);',
        '  });',
        '}'
      ].join('\n');

      // 1. Agent authors & saves v1 script (verify-before-save + user approval).
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w02-s1',
            name: 'script_save',
            arguments: {
              name: 'Article Reader Enhancer',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: ['GM_addStyle', 'GM_getValue', 'GM_setValue', 'GM_registerMenuCommand', 'GM_ai'],
              js: v1Js
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Article Reader Enhancer v1 after verification and your approval.'] });

      await askInSidePanel(sp, 'Customize this article with a gold border, run counter, menu action, and AI summary');
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible({ timeout: 15_000 });
      if (await ui.scriptReviewSheet.isVisible()) {
        await actOnScriptReviewSheet(sp, 'enable');
      } else {
        await approveConfirmationCard(sp);
      }
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 25_000 });

      expect(getToolMessageByCallId(suite.ai.requests[1]?.json, 'w02-s1')).toBeDefined();
      expect(suite.ai.requests.filter(r => r.providerHint === 'anthropic')).toHaveLength(0);

      // 2. Execute v1 on /article?runai=1 -> GM_addStyle, GM_setValue, GM_ai (Anthropic Scripts role), GM_registerMenuCommand.
      suite.ai.enqueueTurn({ textChunks: ['Local Extension Design'] });
      await tab.page.goto(suite.web.url('/article?runai=1'), { waitUntil: 'load' });

      await expect
        .poll(
          () =>
            tab.page.evaluate(() => {
              const el = document.querySelector('#theme-target');
              return el ? getComputedStyle(el).borderLeftColor : '';
            }),
          { timeout: 10_000 }
        )
        .toBe('rgb(176, 127, 12)');

      await expect(tab.page.locator('#wk-custom-badge')).toHaveText(/Custom v1 #\d+/);
      const firstRunLabel = (await tab.page.locator('#wk-custom-badge').textContent()) ?? '';
      const firstRunNum = Number(firstRunLabel.match(/#(\d+)/)?.[1] ?? '0');

      await expect
        .poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkGmAiOut ?? ''), { timeout: 15_000 })
        .toContain('Local Extension Design');

      expect(suite.ai.requests.some(r => r.providerHint === 'anthropic')).toBe(true);
      expect((await readIdbStore(sp, 'gmAiCache')).length).toBeGreaterThanOrEqual(1);
      const auditEntries = await readIdbStore<{ kind?: string }>(sp, 'auditLog');
      expect(auditEntries.some(e => e.kind === 'scriptAI')).toBe(true);

      // Reload verifies GM_setValue persisted and incremented counter.
      await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      await expect(tab.page.locator('#wk-custom-badge')).toHaveText(/Custom v1 #\d+/);
      const secondRunLabel = (await tab.page.locator('#wk-custom-badge').textContent()) ?? '';
      const secondRunNum = Number(secondRunLabel.match(/#(\d+)/)?.[1] ?? '0');
      expect(secondRunNum).toBeGreaterThan(firstRunNum);

      // Trigger GM_registerMenuCommand via This page popover.
      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      const menuBtn = ui.thisPagePopover.getByRole('button', { name: 'Highlight Heading' });
      await expect(menuBtn).toBeVisible();
      await menuBtn.click();
      await expect
        .poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkMenuClicked ?? ''), { timeout: 10_000 })
        .toBe('v1');
      await ui.thisPageBtn.click();

      // 3. script_update to v2 + Version History rollback to v1.
      const scripts = await readIdbStore<ScriptSnapshot>(sp, 'scripts');
      const enhancer = scripts.find(s => s.name === 'Article Reader Enhancer');
      expect(enhancer?.id).toBeDefined();
      const scriptId = enhancer?.id ?? '';

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w02-s2',
            name: 'script_update',
            arguments: { script_id: scriptId, js: v1Js.replace('Custom v1 #', 'Custom v2 #') }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Updated Article Reader Enhancer to v2.'] });

      await askInSidePanel(sp, 'Update the badge label to Custom v2');
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible({ timeout: 15_000 });
      if (await ui.scriptReviewSheet.isVisible()) {
        await actOnScriptReviewSheet(sp, 'update');
      } else {
        await approveConfirmationCard(sp);
      }
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 25_000 });

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-custom-badge')).toContainText('Custom v2 #');

      const versions = await readIdbStore<Record<string, unknown>>(sp, 'scriptVersions');
      expect(versions.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(versions)).toContain('Custom v1 #');

      const settings = await harness.openSettings({ section: 'scripts' });
      await settings
        .getByRole('button', { name: /history|versions|rollback|restore/i })
        .first()
        .click();
      await settings
        .getByRole('button', { name: /restore|rollback/i })
        .first()
        .click();
      // The Restore click handler is fire-and-forget: wait until rollbackScript has resolved (it persists the
      // restored revision and re-registers it with chrome.userScripts before replying) before reloading.
      await expect(settings.locator('#section-scripts').getByRole('status')).toHaveText('Done');

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-custom-badge')).toContainText('Custom v1 #', { timeout: 10_000 });

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T4-W02-02: Broken script recovery journey: install /scripts/broken.user.js -> 3 loads of /article (exact @match) auto-disable vs 3 loads of /article?outage=1 service error non-disable -> This page "Let the Agent fix it" -> Agent patches without widening rules/grants -> re-enables & succeeds', async () => {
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

      // 1. Install broken.user.js (exact @match http://127.0.0.1:*/article) + save Service Outage Script (?outage=1 guard).
      const importPromise = harness.sendMessage('importScriptUrl', { url: suite.web.url('/scripts/broken.user.js') }, sp);
      await actOnScriptReviewSheet(sp, 'enable');
      await importPromise;

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w02-save-outage',
            name: 'script_save',
            arguments: {
              name: 'Service Outage Script',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: ['GM_ai'],
              js: "if (location.search !== '?outage=1') return; void GM_ai('outage probe');"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Service Outage Script.'] });
      await askAndWaitForDone(sp, 'Save Service Outage Script', 20_000);

      // 2. 3 loads of /article auto-disable Broken Mock Script; 3 loads of /article?outage=1 record service errors without disabling.
      suite.ai.setDefaultTurn({ status: 500, errorBody: { error: { message: 'Mock AI outage 500' } } });

      for (let i = 0; i < 3; i += 1) {
        await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      }
      await expect
        .poll(
          async () => {
            const list = await harness?.sendMessage<SwResponse<{ scripts: ScriptSnapshot[] }>>('listScripts', undefined, sp);
            return list?.data?.scripts?.find(s => s.name === 'Broken Mock Script')?.enabled;
          },
          { timeout: 15_000 }
        )
        .toBe(false);

      for (let i = 0; i < 3; i += 1) {
        await tab.page.goto(suite.web.url('/article?outage=1'), { waitUntil: 'load' });
      }
      await expect
        .poll(
          async () => {
            const list = await harness?.sendMessage<SwResponse<{ scripts: ScriptSnapshot[] }>>('listScripts', undefined, sp);
            return list?.data?.scripts?.find(s => s.name === 'Service Outage Script')?.errors?.length ?? 0;
          },
          { timeout: 15_000 }
        )
        .toBeGreaterThanOrEqual(3);

      const listBeforeFix = await harness.sendMessage<SwResponse<{ scripts: ScriptSnapshot[] }>>('listScripts', undefined, sp);
      const brokenBefore = listBeforeFix.data?.scripts?.find(s => s.name === 'Broken Mock Script');
      const outageBefore = listBeforeFix.data?.scripts?.find(s => s.name === 'Service Outage Script');

      expect(brokenBefore?.enabled).toBe(false);
      expect(brokenBefore?.consecutiveLoadErrors).toBeGreaterThanOrEqual(3);
      expect(Boolean(brokenBefore?.disabledReason)).toBe(true);
      expect((brokenBefore?.errors ?? []).some(e => e.kind === 'script')).toBe(true);
      const brokenId = brokenBefore?.id ?? '';
      expect(brokenId.length).toBeGreaterThan(0);

      expect(outageBefore?.enabled).toBe(true);
      expect(outageBefore?.consecutiveLoadErrors ?? 0).toBe(0);
      expect((outageBefore?.errors ?? []).length).toBeGreaterThanOrEqual(1);
      for (const err of outageBefore?.errors ?? []) {
        expect(err.kind).toBe('service');
      }

      // 3. Return to /article and trigger "Let the Agent fix it" guardrail + compliant fix.
      await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      suite.ai.reset();

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w02-fix-widen',
            name: 'script_update',
            arguments: {
              script_id: brokenId,
              match_rules: ['*://*/*'],
              grants: ['GM_xmlhttpRequest'],
              js: "document.documentElement.dataset.wkFixed = 'bad';"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w02-fix-ok',
            name: 'script_update',
            arguments: {
              script_id: brokenId,
              enabled: true,
              js: "const el = document.createElement('div'); el.id = 'wk-repaired-banner'; el.textContent = 'Repaired cleanly'; document.body.prepend(el);"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Fixed Broken Mock Script without widening its match rules or grants, and re-enabled it.']
      });

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      const fixButtons = ui.thisPagePopover.getByRole('button', { name: /let the agent fix|fix it|repair/i });
      await expect(fixButtons).toHaveCount(1);
      await fixButtons.first().click();

      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 25_000 });

      const widenOut = getToolMessageByCallId(suite.ai.requests[1]?.json, 'w02-fix-widen') ?? '';
      expect(widenOut).toMatch(/widen|forbid|not allowed|refus|match|grant/i);

      const listAfterFix = await harness.sendMessage<SwResponse<{ scripts: ScriptSnapshot[] }>>('listScripts', undefined, sp);
      const brokenAfter = listAfterFix.data?.scripts?.find(s => s.name === 'Broken Mock Script');
      expect(brokenAfter?.enabled).toBe(true);
      expect(brokenAfter?.consecutiveLoadErrors ?? 0).toBe(0);
      expect(brokenAfter?.matchRules ?? []).not.toContain('*://*/*');

      await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      await expect(tab.page.locator('#wk-repaired-banner')).toBeVisible({ timeout: 10_000 });
      await expect(tab.page.locator('#wk-repaired-banner')).toHaveText('Repaired cleanly');

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T4-W02-03: Community .user.js URL import (navigate interception of /scripts/demo-update.user.js) -> @require SHA-256 caching -> same-frame script-review-sheet -> v2.0.0 update check (Mock Demo Script) with changed-host cinnabar warning -> global kill-switch emergency disable', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await requireUserScriptsEnabled(harness);

      await seedConfiguredAgent(harness, suite, {
        general: { theme: 'light' },
        safety: { checkScriptUpdatesEnabled: true, browserScriptsEnabled: true }
      });
      suite.web.setUpdateScriptVersion('1.0.0');

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId, { theme: 'light' });
      const spUi = sidepanelLocators(sp);

      // 1. Agent navigate intercepts http://localhost:<port>/scripts/demo-update.user.js (host differs from @updateURL 127.0.0.1).
      const localhostScriptUrl = `http://localhost:${suite.web.port}/scripts/demo-update.user.js`;
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'w02-nav-us', name: 'navigate', arguments: { url: localhostScriptUrl } }]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Opened the review sheet for Mock Demo Script so you can inspect it before installing.']
      });

      await askInSidePanel(sp, 'Open the demo userscript link');
      // The agent wrote this URL to another site itself (not offered on the page or in the prompt): asks first (finding 3).
      await expect(spUi.confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(spUi.confirmationCard).toContainText('demo-update.user.js');
      await approveConfirmationCard(sp);
      await expect(spUi.scriptReviewSheet).toBeVisible({ timeout: 15_000 });
      await expect(spUi.scriptReviewSheet).toContainText('Mock Demo Script');
      await expect(spUi.scriptReviewSheet).toContainText('lib-helper.js');

      await actOnScriptReviewSheet(sp, 'enable');
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      // 2. Verify @require SHA-256 cache & v1 execution.
      const requireCache = await readIdbStore<Record<string, unknown>>(sp, 'requireCache');
      expect(requireCache.length).toBeGreaterThanOrEqual(1);
      const cacheStr = JSON.stringify(requireCache);
      expect(cacheStr).toContain('/scripts/lib-helper.js');
      expect(cacheStr).toMatch(/[a-f0-9]{64}/i);

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-demo-banner')).toBeVisible({ timeout: 10_000 });
      await expect(tab.page.locator('#wk-demo-banner')).toContainText('[wk:Mock Demo v1]');

      // 3. Upstream v2.0.0 update check + same-frame script-review-sheet + changed-host cinnabar warning.
      suite.web.setUpdateScriptVersion('2.0.0');
      const settings = await harness.openSettings({ section: 'scripts', theme: 'light' });
      await settings
        .getByRole('button', { name: /check for updates|check updates/i })
        .first()
        .click();

      const reviewUpdateBtn = settings.getByRole('button', { name: /review update/i }).first();
      await expect(reviewUpdateBtn).toBeVisible({ timeout: 15_000 });

      // Reload BEFORE approving update: must still run v1.
      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-demo-banner')).toContainText('[wk:Mock Demo v1]');

      await reviewUpdateBtn.click();
      const reviewHost = await resolveReviewSheetPage(settings, sp);
      const reviewSheet = reviewHost.getByTestId(TEST_IDS.scriptReviewSheet);
      await expect(reviewSheet).toContainText('localhost');
      await expect(reviewSheet).toContainText('127.0.0.1');

      const hasCinnabarWarning = await reviewSheet.evaluate((root, cinnabarRgb) => {
        for (const el of root.querySelectorAll('*')) {
          const cs = getComputedStyle(el);
          if (cs.color === cinnabarRgb || cs.borderColor === cinnabarRgb || cs.backgroundColor === cinnabarRgb) {
            return true;
          }
        }
        return false;
      }, DESIGN_TOKENS.light.cinnabarRgb);
      expect(hasCinnabarWarning).toBe(true);

      await actOnScriptReviewSheet(reviewHost, 'update');
      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-demo-banner')).toContainText('[wk:Mock Demo v2]', { timeout: 10_000 });

      // 4. Global kill-switch emergency disable.
      const scriptsSettings = await harness.openSettings({ section: 'scripts', theme: 'light' });
      const scriptsUi = settingsLocators(scriptsSettings);
      const killSwitch = scriptsSettings
        .locator('input[type="checkbox"][name*="browserScriptsEnabled"], [data-testid*="kill-switch"], [data-testid*="scripts-enabled"]')
        .or(scriptsSettings.getByRole('switch', { name: /enable.*(user\s*)?scripts|page scripts|run.*scripts|kill.?switch/i }))
        .or(scriptsSettings.getByRole('checkbox', { name: /enable.*(user\s*)?scripts|page scripts|run.*scripts|kill.?switch/i }))
        .first();
      await expect(killSwitch).toBeVisible();
      await killSwitch.uncheck();
      if (await scriptsUi.saveSettingsBtn.isVisible()) {
        await scriptsUi.saveSettingsBtn.click();
      }

      await expect
        .poll(
          async () => {
            const syncSafety = await harness?.readStorage('sync', 'wk_sync_safety');
            return (syncSafety?.wk_sync_safety as { browserScriptsEnabled?: boolean } | undefined)?.browserScriptsEnabled;
          },
          { timeout: 10_000 }
        )
        .toBe(false);

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-demo-banner')).toHaveCount(0);

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T4-W02-04: Unknown community Learn-on-Ask end-to-end: navigate /community/* -> Agent inspects + authors reader -> 9-step SiteToolVerifier -> site_learning_report -> subsequent list_latest/read_topic uses verified learned slot -> Site Inspector + Tool Trial Run + login-wall failure classification & recovery', async () => {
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

      const tab = await harness.openTargetTab(suite.web.url('/community/thread-101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      // 1. Inspect within 4-probe cap, author learned reader (9-step verifier), and report search_forum not_applicable.
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'w02-probe1', name: 'read_page', arguments: { mode: 'structure' } }]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w02-save-reader',
            name: 'script_save',
            arguments: {
              name: 'Mock Community Learned Reader',
              match_rules: [`${suite.web.origin}/community/*`],
              environment: 'isolated',
              provides: ['read_topic', 'list_latest'],
              thread_match: [`${suite.web.origin}/community/thread-*`],
              list_match: [`${suite.web.origin}/community/list`],
              test_urls: [suite.web.url('/community/thread-101'), suite.web.url('/community/thread-102'), suite.web.url('/community/list')],
              js: LEARNED_COMMUNITY_READER_JS
            }
          }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w02-slr',
            name: 'site_learning_report',
            arguments: {
              slot: 'search_forum',
              outcome: 'not_applicable',
              reason: 'Board archive has no search endpoint enabled for this workflow'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Learned read_topic and list_latest for Mock Community and marked search_forum not_applicable.']
      });
      await askAndWaitForDone(sp, 'Learn how to read this unknown community site', 35_000);

      expect(suite.web.requests.some(r => r.pathname === '/community/api/threads/101')).toBe(true);
      expect(suite.web.requests.some(r => r.pathname === '/community/api/threads/102')).toBe(true);
      expect(suite.web.requests.some(r => r.pathname === '/community/api/list')).toBe(true);

      const statesAfterLearn = await readIdbStore<SiteStateSnapshot>(sp, 'siteStates');
      const localSite = statesAfterLearn.find(s => s.host === '127.0.0.1');
      expect(localSite?.slots?.read_topic?.status).toBe('learned');
      expect(localSite?.slots?.list_latest?.status).toBe('learned');
      expect(localSite?.slots?.search_forum?.status === 'notApplicable').toBe(true);

      // 2. Subsequent list_latest & read_topic route transparently through verified learned slots.
      const learnedReqStart = suite.ai.requests.length;
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'w02-ll', name: 'list_latest', arguments: {} },
          { id: 'w02-rt', name: 'read_topic', arguments: { url: suite.web.url('/community/thread-102') } }
        ]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Listed 6 community threads and read thread 102 by erin about hydroponic herbs.']
      });
      await askAndWaitForDone(sp, 'List latest threads and read thread 102', 25_000);

      const llOut = getToolMessageByCallId(suite.ai.requests[learnedReqStart + 1]?.json, 'w02-ll') ?? '';
      expect(llOut).toContain('Prompt Caching Benchmarks in Production');
      expect(llOut).toContain('Hydroponic Herb Garden Lighting Guide');

      const rtOut = getToolMessageByCallId(suite.ai.requests[learnedReqStart + 1]?.json, 'w02-rt') ?? '';
      expect(rtOut).toContain('<untrusted_web_content');
      expect(rtOut).toContain('erin');
      expect(rtOut).toContain('sweet basil');

      // 3. Developer Mode Site Inspector + Tool Trial Run.
      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      await ui.thisPagePopover.getByRole('button', { name: /site inspector/i }).click();

      await expect(sp.locator('body')).toContainText('read_topic');
      await expect(sp.locator('body')).toContainText('list_latest');
      await expect(sp.locator('body')).toContainText('search_forum');

      await sp
        .getByRole('button', { name: /trial|test|try|run/i })
        .first()
        .click();
      const trialArgs = sp.locator('textarea:not([readonly]):not([data-testid="composer-input"])').first();
      await expect(trialArgs).toBeVisible();
      await trialArgs.fill('{"topic_id":"101"}');
      await sp
        .getByRole('button', { name: /^run$|execute|run trial/i })
        .first()
        .click();
      // Scope to the dialog: the chat transcript behind it already contains these strings, so a body-wide
      // wait passes before the trial (and its audit write) has finished.
      const trialDialog = sp.getByTestId('tool-trial-dialog');
      await expect(trialDialog).toContainText('Prompt Caching Benchmarks in Production', { timeout: 10_000 });
      await expect(trialDialog).toContainText('alice');

      const auditRes = await harness.sendMessage<SwResponse<{ entries: Array<{ kind?: string }> }>>('getAuditLog', { limit: 50 }, sp);
      expect((auditRes.data?.entries ?? []).some(e => e.kind === 'toolTrial')).toBe(true);

      // Close Tool Trial / Site Inspector before returning to Side Panel chat composer.
      const closeInspectorBtn = sp
        .getByTestId('tool-trial-dialog')
        .getByRole('button', { name: /close|back|done/i })
        .first();
      if (await closeInspectorBtn.isVisible()) {
        await closeInspectorBtn.click();
      }
      await sp.keyboard.press('Escape');
      if (!(await ui.composerInput.isVisible())) {
        await sp.reload({ waitUntil: 'domcontentloaded' });
      }
      await expect(ui.composerInput).toBeVisible({ timeout: 10_000 });

      // 4. login-wall failure classification (keeps learned status!) & recovery.
      suite.web.setCommunityMode('login-wall');
      await tab.page.reload({ waitUntil: 'load' });
      const wallReqStart = suite.ai.requests.length;

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'w02-wall', name: 'read_topic', arguments: { url: suite.web.url('/community/thread-101') } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['The community site currently requires signing in.'] });
      await askAndWaitForDone(sp, 'Read thread 101 behind login wall', 25_000);

      const wallOut = getToolMessageByCallId(suite.ai.requests[wallReqStart + 1]?.json, 'w02-wall') ?? '';
      expect(wallOut).toMatch(/sign in|log in|login|service|auth/i);

      const statesAfterWall = await readIdbStore<SiteStateSnapshot>(sp, 'siteStates');
      expect(statesAfterWall.find(s => s.host === '127.0.0.1')?.slots?.read_topic?.status).toBe('learned');

      suite.web.setCommunityMode('ok');
      await tab.page.reload({ waitUntil: 'load' });
      const recoverReqStart = suite.ai.requests.length;

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'w02-recover', name: 'read_topic', arguments: { url: suite.web.url('/community/thread-101') } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Recovered after sign-in: thread 101 by alice is readable again.'] });
      await askAndWaitForDone(sp, 'Try reading thread 101 again', 25_000);

      const recoverOut = getToolMessageByCallId(suite.ai.requests[recoverReqStart + 1]?.json, 'w02-recover') ?? '';
      expect(recoverOut).toContain('alice');
      expect(recoverOut).toContain('ninety two percent reuse');

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });
});
