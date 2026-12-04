import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../helpers/extension-harness';
import {
  type SwResponse,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  getExtensionOnlyErrors,
  readDownloadUtf8,
  readIdbStore,
  requireUserScriptsEnabled,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import {
  DESIGN_TOKENS,
  goldRingLocator,
  onboardingLocators,
  chooseProvider,
  settingsLocators,
  sidepanelLocators
} from '../helpers/selectors';

interface ScriptListEntry {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly errors?: ReadonlyArray<{ readonly kind?: string; readonly message?: string }>;
}

let suite: MockSuite;

function assertNoExtensionErrors(harness: ExtensionHarness): void {
  const extErrors = getExtensionOnlyErrors(harness);
  expect(extErrors.pageErrors).toEqual([]);
  expect(extErrors.consoleErrors).toEqual([]);
}

test.beforeAll(async () => {
  suite = await startMockSuite();
});

test.beforeEach(() => {
  suite.resetAll();
});

test.afterAll(async () => {
  await suite.stop();
});

test.describe('F21 — Boundary & Corner Cases: Side Panel, SuggestionRow, This page, History & Stop', () => {
  test('T2-F21-01: Page card (<=2 actions) then SuggestionRow (<=4 chips) hide while GoldRing is working and have zero disabled buttons', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      await expect(goldRingLocator(sp, 'idle')).toBeVisible();
      // Before the first ask the page card carries the actions and the row stays hidden.
      await expect(ui.pageCard).toBeVisible();
      await expect(ui.suggestionRow).toBeHidden();

      const idleChips = ui.pageCard.getByTestId('page-card-action');
      const idleCount = await idleChips.count();
      expect(idleCount).toBeGreaterThanOrEqual(1);
      expect(idleCount).toBeLessThanOrEqual(2);

      let clickableIndex = 0;
      for (let i = 0; i < idleCount; i += 1) {
        const chip = idleChips.nth(i);
        expect(await chip.isDisabled()).toBe(false);
        expect(await chip.getAttribute('aria-disabled')).not.toBe('true');
        const label = (await chip.textContent()) ?? '';
        if (!label.includes('…') && !label.includes('...')) {
          clickableIndex = i;
        }
      }

      suite.ai.enqueueTurn({
        textChunks: ['Working ', 'through ', 'this ', 'forum ', 'thread.'],
        chunkDelayMs: 350
      });

      await idleChips.nth(clickableIndex).click();
      await expect(goldRingLocator(sp, 'working')).toBeVisible({ timeout: 10_000 });
      await expect(ui.suggestionRow).toBeHidden();
      await expect(ui.pageCard).toBeHidden();

      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await expect(ui.suggestionRow).toBeVisible();
      const doneCount = await ui.suggestionRow.locator('button').count();
      expect(doneCount).toBeLessThanOrEqual(4);
      for (let i = 0; i < doneCount; i += 1) {
        expect(await ui.suggestionRow.locator('button').nth(i).isDisabled()).toBe(false);
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F21-02: Short page-change replies, bare-URL replies, stopped runs, and failed runs are NOT saved to Saved Answers', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      // Turn 1: Short page-change reply
      suite.ai.enqueueTurn({ textChunks: ['Done, dark mode applied.'] });
      await askAndWaitForDone(sp, 'Apply dark mode');

      // Turn 2: Bare-URL reply (<200 chars, no Markdown link)
      suite.ai.enqueueTurn({ textChunks: ['Checked http://127.0.0.1/article — looks fine.'] });
      await askAndWaitForDone(sp, 'Check this link');

      // Turn 3: Stopped mid-stream run
      suite.ai.enqueueTurn({
        textChunks: Array.from({ length: 10 }, (_, idx) => `Long stopped paragraph segment ${idx} with lots of text. `),
        chunkDelayMs: 500
      });
      await askInSidePanel(sp, 'Write a long answer I will stop');
      await expect(goldRingLocator(sp, 'working')).toBeVisible({ timeout: 10_000 });
      await expect.poll(() => suite.ai.requests.length).toBeGreaterThanOrEqual(3);
      await expect(ui.composerStop).toBeVisible();
      await ui.composerStop.click();
      await expect(goldRingLocator(sp, 'working')).toBeHidden({ timeout: 10_000 });

      // Turn 4: Failed HTTP 500 run
      suite.ai.enqueueTurn({ status: 500, errorBody: { error: { message: 'Mock failure' } } });
      await askInSidePanel(sp, 'Trigger a 500 failure');
      await expect(goldRingLocator(sp, 'failed')).toBeVisible({ timeout: 15_000 });

      const savedAnswers = await readIdbStore(sp, 'savedAnswers');
      expect(savedAnswers).toHaveLength(0);

      if (await ui.historyBtn.isVisible().catch(() => false)) {
        await ui.historyBtn.click();
        // The drawer opens after its lists load; read the page once it shows.
        await expect(sp.locator('#history-drawer')).toBeVisible();
        const historyText = (await sp.locator('body').textContent()) ?? '';
        expect(historyText).not.toContain('Done, dark mode applied.');
        expect(historyText).not.toContain('Long stopped paragraph segment');
      }

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T2-F21-03: This page shows service errors in muted grey without disabling script and scopes strictly to active tab host', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      hostResolverRules: ['MAP site-a.test 127.0.0.1', 'MAP site-b.test 127.0.0.1'],
      extraHostPermissions: ['http://site-a.test/*', 'http://site-b.test/*']
    });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        general: { theme: 'light' },
        safety: { agentSaveScriptsWithoutAsking: true, browserScriptsEnabled: true, browserScriptsAIEnabled: true }
      });

      const port = suite.web.port;
      const tabA = await harness.openTargetTab(`http://site-a.test:${port}/article`, { waitUntil: 'load' });
      const tabB = await harness.openTargetTab(`http://site-b.test:${port}/article`, { waitUntil: 'load' });

      const spA = await harness.openSidePanel(tabA.tabId, { theme: 'light' });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f21-save-a',
            name: 'script_save',
            arguments: {
              name: 'Site A AI Script',
              match_rules: ['http://site-a.test:*/article*'],
              environment: 'isolated',
              grants: ['GM_ai'],
              js: "if (!location.search) return; void GM_ai('fail');"
            }
          },
          {
            id: 'tc-f21-save-b',
            name: 'script_save',
            arguments: {
              name: 'Site B Script',
              match_rules: ['http://site-b.test:*/article*'],
              environment: 'isolated',
              css: 'body { opacity: 1; }'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved scripts for Site A and Site B.'] });
      await askAndWaitForDone(spA, 'Save Site A and Site B scripts');

      // Trigger service error on Site A
      suite.ai.setDefaultTurn({ status: 500, errorBody: { error: { message: 'Upstream 500' } } });
      await tabA.page.goto(`http://site-a.test:${port}/article?trigger=service`, { waitUntil: 'load' });

      await expect
        .poll(async () => {
          const listRes = await harness.sendMessage<SwResponse<{ scripts: ScriptListEntry[] }>>('listScripts', undefined, spA);
          const scriptA = (listRes.data?.scripts ?? []).find(s => s.name === 'Site A AI Script');
          return (scriptA?.errors ?? []).some(e => e.kind === 'service');
        })
        .toBe(true);

      // Inspect This page on tabA
      const uiA = sidepanelLocators(spA);
      await uiA.thisPageBtn.click();
      await expect(uiA.thisPagePopover).toBeVisible();
      await expect(uiA.thisPagePopover).toContainText('Site A AI Script');
      await expect(uiA.thisPagePopover).not.toContainText('Site B Script');

      const scriptASwitch = uiA.thisPagePopover.locator('input[type="checkbox"], [role="switch"]').first();
      await expect(scriptASwitch).toBeChecked();

      const fixCount = await uiA.thisPagePopover.getByRole('button', { name: /let the agent fix it|fix it/i }).count();
      expect(fixCount).toBe(0);

      const serviceErrorAudit = await uiA.thisPagePopover.evaluate((el, cinnabarRgb) => {
        let hasServiceNotice = false;
        let hasCinnabarErrorText = false;
        for (const node of Array.from(el.querySelectorAll('*'))) {
          const text = (node.textContent ?? '').trim();
          if (/error|service|500|unavailable|failed|provider/i.test(text) && node.children.length === 0) {
            hasServiceNotice = true;
            if (getComputedStyle(node).color === cinnabarRgb) {
              hasCinnabarErrorText = true;
            }
          }
        }
        return { hasServiceNotice, hasCinnabarErrorText };
      }, DESIGN_TOKENS.light.cinnabarRgb);
      expect(serviceErrorAudit.hasServiceNotice).toBe(true);
      expect(serviceErrorAudit.hasCinnabarErrorText).toBe(false);

      // Inspect This page on tabB: strictly scoped to site-b.test
      const spB = await harness.openSidePanel(tabB.tabId, { theme: 'light' });
      const uiB = sidepanelLocators(spB);
      await uiB.thisPageBtn.click();
      await expect(uiB.thisPagePopover).toBeVisible();
      await expect(uiB.thisPagePopover).toContainText('Site B Script');
      await expect(uiB.thisPagePopover).not.toContainText('Site A AI Script');

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F21-04: 8-second UndoToast dismissal prevents undo after expiry and keeps script permanently deleted', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true, browserScriptsEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f21-ephemeral',
            name: 'script_save',
            arguments: {
              name: 'Ephemeral Script',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              css: '#theme-target { border-top: 4px solid rgb(176, 127, 12); }'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Ephemeral Script.'] });
      await askAndWaitForDone(sp, 'Save Ephemeral Script');

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      await expect(ui.thisPagePopover).toContainText('Ephemeral Script');

      const deleteBtn = ui.thisPagePopover.getByRole('button', { name: /delete|remove/i }).first();
      await expect(deleteBtn).toBeVisible();
      await deleteBtn.click();

      const undoBtn = sp.getByRole('button', { name: /undo/i }).first();
      await expect(undoBtn).toBeVisible({ timeout: 5_000 });
      await expect(undoBtn).toBeHidden({ timeout: 12_000 });

      const listRes = await harness.sendMessage<SwResponse<{ scripts: ScriptListEntry[] }>>('listScripts', undefined, sp);
      expect((listRes.data?.scripts ?? []).filter(s => s.name === 'Ephemeral Script')).toHaveLength(0);
      expect(await readIdbStore(sp, 'scripts')).toHaveLength(0);

      await tab.page.reload({ waitUntil: 'load' });
      const borderTop = await tab.page.evaluate(() => {
        const el = document.querySelector('#theme-target');
        return el ? getComputedStyle(el).borderTopColor : '';
      });
      expect(borderTop).not.toBe('rgb(176, 127, 12)');

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F21-05: Clicking composer-stop mid-stream aborts cleanly, re-enables composer, and prevents duplicate runs on rapid submit', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({
        textChunks: Array.from({ length: 15 }, (_, idx) => `Chunk-${idx + 1} `),
        chunkDelayMs: 300
      });
      suite.ai.enqueueTurn({
        textChunks: ['Clean recovery answer.'],
        chunkDelayMs: 150
      });

      await askInSidePanel(sp, 'Stream long answer');
      await expect(goldRingLocator(sp, 'working')).toBeVisible({ timeout: 10_000 });
      await expect(ui.composerStop).toBeVisible();
      await expect(ui.conversationList).toContainText('Chunk-1', { timeout: 10_000 });

      await ui.composerStop.click();
      await expect(goldRingLocator(sp, 'working')).toBeHidden({ timeout: 10_000 });
      await expect(ui.conversationList).not.toContainText('Chunk-15');
      await expect(ui.composerInput).toBeEnabled();
      await expect(ui.composerSend).toBeEnabled();

      // Rapid double-submit must NOT trigger duplicate concurrent AI requests
      await ui.composerInput.fill('Second question after stop');
      await Promise.all([ui.composerSend.click(), ui.composerSend.click().catch(() => {})]);

      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await expect(ui.conversationList).toContainText('Clean recovery answer.');

      const secondQuestionReqs = suite.ai.requests.filter(r => r.body.includes('Second question after stop'));
      expect(secondQuestionReqs).toHaveLength(1);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F22 — Boundary & Security: Developer Mode Gating, Embedded Settings, Validation, Terms Gate & Export Redaction', () => {
  test('T2-F22-01: Developer Mode OFF completely hides Wire Inspector, Site Inspector, Tool Trial Run, Task Export, and ToolRow code names/durations', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        general: { developerMode: false }
      });

      const tab = await harness.openTargetTab(suite.web.url('/webmcp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f22-dev-off', name: 'read_page', arguments: { mode: 'structure' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Finished reading page.'] });

      await askAndWaitForDone(sp, 'Inspect this page');

      const toolRowCount = await ui.toolRows.count();
      expect(toolRowCount).toBeGreaterThanOrEqual(1);
      for (let i = 0; i < toolRowCount; i += 1) {
        const text = (await ui.toolRows.nth(i).textContent()) ?? '';
        expect(text).not.toContain('read_page');
        expect(text).not.toMatch(/\b\d+\s*ms\b/);
      }

      expect(await sp.getByRole('button', { name: /wire|raw request|inspect request/i }).count()).toBe(0);
      expect(await sp.getByRole('button', { name: /export task|export json/i }).count()).toBe(0);

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      const popoverText = (await ui.thisPagePopover.textContent()) ?? '';
      expect(popoverText).not.toMatch(/site inspector/i);
      expect(popoverText).not.toMatch(/tool trial/i);
      expect(popoverText).not.toMatch(/developer console|network log/i);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F22-02: settings.html?embedded=1 suppresses outer chrome and loads zero external or inline scripts', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const settings = await harness.openSettings({
        embedded: true,
        theme: 'light',
        viewport: { width: 440, height: 760 }
      });

      const audit = await settings.evaluate(() => {
        const inlineScripts: string[] = [];
        const externalAssets: string[] = [];

        for (const script of Array.from(document.querySelectorAll('script'))) {
          const src = script.getAttribute('src');
          if (!src && (script.textContent ?? '').trim().length > 0) {
            inlineScripts.push((script.textContent ?? '').slice(0, 60));
          }
          if (src && /^https?:\/\//i.test(src)) {
            externalAssets.push(`script:${src}`);
          }
        }
        for (const link of Array.from(document.querySelectorAll('link[rel="stylesheet"]'))) {
          const href = link.getAttribute('href') ?? '';
          if (/^https?:\/\//i.test(href) || /pico/i.test(href)) {
            externalAssets.push(`link:${href}`);
          }
        }

        return {
          embedded: document.documentElement.dataset.embedded,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          inlineScripts,
          externalAssets
        };
      });

      expect(audit.embedded).toBe('true');
      expect(audit.scrollWidth).toBeLessThanOrEqual(audit.innerWidth);
      expect(audit.inlineScripts).toEqual([]);
      expect(audit.externalAssets).toEqual([]);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F22-03: Settings rejects invalid/malformed API base URL and empty required fields without writing secrets to chrome.storage.sync', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const settings = await harness.openSettings();
      const ui = settingsLocators(settings);
      const validBaseUrl = `${suite.ai.origin}/v1`;

      // 1. Save valid OpenAI key and base URL
      await chooseProvider(settings, 'openai');
      await ui.apiKeyInput.fill('sk-valid-secret-123');
      const baseUrlInput = settings.getByLabel(/base url|server url|endpoint/i).first();
      await expect(baseUrlInput).toBeVisible();
      await baseUrlInput.fill(validBaseUrl);
      await ui.saveSettingsBtn.click();

      await expect
        .poll(async () => {
          const local = await harness.readStorage<{ wk_local_secrets?: { openai?: { baseUrl?: string } } }>('local', 'wk_local_secrets');
          return local.wk_local_secrets?.openai?.baseUrl;
        })
        .toBe(validBaseUrl);

      // 2. Attempt saving malformed base URLs -> must NOT overwrite valid baseUrl
      for (const badUrl of ['not-a-url', 'javascript:alert(1)', 'ftp://bad.example/v1']) {
        await baseUrlInput.fill(badUrl);
        await ui.saveSettingsBtn.click();
        await settings.waitForTimeout(200);

        const isNativeInvalid = await baseUrlInput.evaluate(el => !(el as HTMLInputElement).checkValidity());
        const hasValidationText = /invalid|url|http|https|error/i.test((await ui.root.textContent()) ?? '');
        expect(isNativeInvalid || hasValidationText, `Expected validation feedback for "${badUrl}"`).toBe(true);

        const localAfter = await harness.readStorage<{ wk_local_secrets?: { openai?: { baseUrl?: string } } }>('local', 'wk_local_secrets');
        expect(localAfter.wk_local_secrets?.openai?.baseUrl).toBe(validBaseUrl);
      }

      const syncJson = JSON.stringify(await harness.readStorage('sync', null));
      expect(syncJson).not.toContain('sk-valid-secret-123');
      expect(syncJson).not.toContain('javascript:alert(1)');
      expect(syncJson).not.toContain('wk_local_secrets');

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F22-04: Onboarding cannot proceed to Side Panel without accepting Terms v1', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: false });
    try {
      const onboarding = await harness.openOnboarding({ reuseAutoOpened: true });
      const obUi = onboardingLocators(onboarding);
      await expect(obUi.root).toBeVisible();

      const beforeSync = await harness.readStorage<{ wk_sync_general?: { termsVersionAccepted?: number } }>('sync', 'wk_sync_general');
      expect(beforeSync.wk_sync_general?.termsVersionAccepted ?? 0).toBe(0);

      const canProceedBefore =
        (await obUi.openSidepanelBtn.isVisible().catch(() => false)) && (await obUi.openSidepanelBtn.isEnabled().catch(() => false));
      expect(canProceedBefore).toBe(false);

      // Gate persists across reload
      await onboarding.reload({ waitUntil: 'domcontentloaded' });
      const canProceedAfterReload =
        (await obUi.openSidepanelBtn.isVisible().catch(() => false)) && (await obUi.openSidepanelBtn.isEnabled().catch(() => false));
      expect(canProceedAfterReload).toBe(false);

      // Direct Side Panel navigation while termsVersionAccepted=0 blocks running tasks
      await harness.seedStorage({
        local: {
          wk_local_secrets: { openai: { apiKey: 'sk-terms-gate-test', baseUrl: `${suite.ai.origin}/v1` } },
          wk_local_consent: { providers: { openai: { status: 'allowed', timestamp: '2026-06-01T00:00:00.000Z' } }, voice: {} }
        }
      });
      const sp = await harness.openSidePanel();
      const spUi = sidepanelLocators(sp);
      if ((await spUi.composerInput.isVisible().catch(() => false)) && (await spUi.composerInput.isEnabled().catch(() => false))) {
        await spUi.composerInput.fill('Should be blocked by Terms v1');
        if (await spUi.composerSend.isEnabled().catch(() => false)) {
          await spUi.composerSend.click();
        }
      }
      await sp.waitForTimeout(300);
      expect(suite.ai.requests).toHaveLength(0);

      // Accept Terms v1 on Onboarding -> unlocks Side Panel CTA and persists flags
      await expect(obUi.termsAcceptBtn).toBeVisible();
      await obUi.termsAcceptBtn.click();

      await expect
        .poll(async () => {
          const [sync, local] = await Promise.all([
            harness.readStorage<{ wk_sync_general?: { termsVersionAccepted?: number } }>('sync', 'wk_sync_general'),
            harness.readStorage<{ wk_local_flags?: { onboardingCompleted?: boolean } }>('local', 'wk_local_flags')
          ]);
          return {
            terms: sync.wk_sync_general?.termsVersionAccepted,
            done: local.wk_local_flags?.onboardingCompleted
          };
        })
        .toEqual({ terms: 1, done: true });

      await expect(obUi.openSidepanelBtn).toBeVisible();
      await expect(obUi.openSidepanelBtn).toBeEnabled();

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F22-05: Developer Mode Task JSON Export strips API keys and cookie values and prompts confirmation once before exporting page content', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const secretKey = 'sk-export-redaction-secret-777';
      await seedConfiguredAgent(harness, suite, {
        general: { developerMode: true },
        includeOpenAi: false,
        secrets: {
          openai: { apiKey: secretKey, baseUrl: `${suite.ai.origin}/v1` }
        },
        consentedProviders: ['openai']
      });

      const tab = await harness.openTargetTab(suite.web.url('/cookies/set'), { waitUntil: 'load' });
      await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f22-export-read', name: 'read_page', arguments: { mode: 'text' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Export test answer.'] });
      await askAndWaitForDone(sp, 'Read article then export task');

      const exportBtn = sp.getByRole('button', { name: /export task|export json/i }).first();
      await expect(exportBtn).toBeVisible();

      // Step 1: Click Export -> confirmation dialog appears -> Cancel prevents download
      let downloadTriggered = false;
      const onDownload = (): void => {
        downloadTriggered = true;
      };
      sp.on('download', onDownload);

      await exportBtn.click();
      const confirmDialog = sp.locator('dialog[open], [role="dialog"], [data-testid="confirmation-card"]').last();
      await expect(confirmDialog).toBeVisible({ timeout: 10_000 });
      const cancelBtn = confirmDialog.getByRole('button', { name: /cancel|decline|close|no/i }).first();
      await cancelBtn.click();
      await sp.waitForTimeout(300);
      expect(downloadTriggered).toBe(false);
      sp.off('download', onDownload);

      // Step 2: Click Export again -> Approve -> captures sanitized JSON download
      const downloadPromise = sp.waitForEvent('download');
      await exportBtn.click();
      const approveDialog = sp.locator('dialog[open], [role="dialog"], [data-testid="confirmation-card"]').last();
      await expect(approveDialog).toBeVisible({ timeout: 10_000 });
      const approveBtn = approveDialog.getByRole('button', { name: /export|confirm|allow|continue|download|ok/i }).first();
      await approveBtn.click();

      const exported = await readDownloadUtf8(await downloadPromise);
      expect(exported.filename).toMatch(/\.json$/i);

      const parsed = JSON.parse(exported.text) as { summary?: unknown; steps?: unknown };
      expect(parsed.summary).toBeDefined();
      expect(parsed.steps).toBeDefined();

      expect(exported.text).not.toContain(secretKey);
      expect(exported.text).not.toContain('mock_secret_session_987654321');
      expect(exported.text).not.toContain('Set-Cookie');

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
