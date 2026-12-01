import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Page, expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../helpers/extension-harness';
import {
  type SwResponse,
  approveConfirmationCard,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  findInvalidGeminiSchemaViolations,
  getToolMessageByCallId,
  readDownloadUtf8,
  readIdbStore,
  requireUserScriptsEnabled,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import {
  DESIGN_MOTION,
  DESIGN_RADII,
  DESIGN_TOKENS,
  EXPECTED_LOCALIZED_COPY,
  STATIC_ASSET_PATHS,
  TEST_IDS,
  goldRingLocator,
  micPermissionLocators,
  settingsLocators,
  sidepanelLocators
} from '../helpers/selectors';

const RAW_KEY_PATTERN = /__MSG_|\[missing:|\b(?:sidepanel|settings|onboarding|report|ring)\.[a-z]+\.[a-z]+/;

async function clearIdbStores(page: Page, storeNames: readonly string[]): Promise<void> {
  await page.evaluate(
    async ({ dbName, stores }) => {
      if (typeof indexedDB.databases === 'function') {
        const dbs = await indexedDB.databases();
        if (!dbs.some(d => d.name === dbName)) {
          return;
        }
      }
      await new Promise<void>((resolveDb, rejectDb) => {
        let settled = false;
        let abortedUpgrade = false;
        let dbRef: IDBDatabase | null = null;
        const finishResolve = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          dbRef?.close();
          resolveDb();
        };
        const finishReject = (err: unknown): void => {
          if (settled) {
            return;
          }
          settled = true;
          dbRef?.close();
          rejectDb(err);
        };

        const req = indexedDB.open(dbName);
        req.onupgradeneeded = () => {
          abortedUpgrade = true;
          req.transaction?.abort();
        };
        req.onerror = () => {
          if (abortedUpgrade) {
            finishResolve();
            return;
          }
          finishReject(req.error ?? new Error(`Failed to open ${dbName}`));
        };
        req.onsuccess = () => {
          const db = req.result;
          dbRef = db;
          try {
            const existing = stores.filter(store => db.objectStoreNames.contains(store));
            if (existing.length === 0) {
              finishResolve();
              return;
            }
            const tx = db.transaction(existing, 'readwrite');
            tx.onerror = () => finishReject(tx.error ?? new Error('Transaction failed clearing IDB stores'));
            tx.onabort = () => finishReject(tx.error ?? new Error('Transaction aborted clearing IDB stores'));
            tx.oncomplete = () => finishResolve();
            for (const store of existing) {
              tx.objectStore(store).clear();
            }
          } catch (err) {
            finishReject(err);
          }
        };
      });
    },
    { dbName: 'wukongmind_db', stores: [...storeNames] }
  );
}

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

test.describe('Tier 4 — Real-World Workloads (Part 3: Voice, WebMCP, Backup, Developer Mode & Design System)', () => {
  test('T4-W03-01: Gemini Live bidirectional voice journey: mic-permission.html bootstrapper -> RFC 6455 BidiGenerateContent WS -> audio & barge-in -> hand_off_to_agent (WHEN_IDLE) -> multi-step forum/page tools -> spoken summary + ListenRow playback -> goAway clean WS teardown', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({
        dismissOnboarding: true,
        fakeMediaStream: true
      });

      const liveGeminiKey = 'mock-live-w03-key';
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: true,
        secrets: {
          gemini: { apiKey: liveGeminiKey, baseUrl: `${suite.ai.origin}/v1beta` }
        },
        consentedProviders: ['openai', 'gemini'],
        voiceConsent: { aistudio: '2026-06-01T00:00:00.000Z' },
        safety: { agentConfirmBeforeWrites: false },
        voice: { voiceName: 'Sulafat', ttsEngine: 'google', ttsVoice: 'Kore' },
        flags: { voiceEnabled: true }
      });

      // Keep defaultVoiceResponse benign (no goAwaySeconds) so WS stays open during hand_off_to_agent.
      suite.ai.setDefaultVoiceResponse({
        inputTranscription: 'Listening...',
        outputTranscription: 'Ready.'
      });

      // 1. Microphone permission bootstrapper.
      const micPage = await harness.openMicPermission();
      await expect(micPermissionLocators(micPage).root).toBeVisible();
      await expect(micPage.locator('#mic-status')).toHaveText(EXPECTED_LOCALIZED_COPY.en.micStatusIdle);
      await micPage
        .getByRole('button', { name: /allow|enable|grant|microphone/i })
        .first()
        .click();
      await expect(micPage.locator('#mic-status')).toContainText(/granted|ready|allowed|enabled/i, { timeout: 10_000 });
      await micPage.close();

      // 2. Connect RFC 6455 BidiGenerateContent WS + barge-in + hand_off_to_agent.
      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueVoiceResponse({
        inputTranscription: 'Wait, skip the intro',
        outputTranscription: 'Starting overview...',
        interrupted: true,
        resumptionHandle: 'w03-resume-1'
      });
      suite.ai.enqueueVoiceResponse({
        inputTranscription: 'Read this Discourse topic and play a spoken summary',
        outputTranscription: 'Handing that off to the agent now.',
        toolCalls: [
          {
            id: 'vc-w03-handoff',
            name: 'hand_off_to_agent',
            args: { request: 'Read Discourse topic 101 and read aloud a short summary' }
          }
        ]
      });

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-w03-rt', name: 'read_topic', arguments: { topic_id: 101 } }]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-w03-tts',
            name: 'read_aloud',
            arguments: { text: 'Topic 101 recommends keeping system prompts byte-identical [#2].' }
          }
        ]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Read topic 101 and started playing the spoken summary in ListenRow.']
      });

      await ui.composerMic.click();
      await expect(ui.voiceOverlay).toBeVisible({ timeout: 15_000 });

      await expect
        .poll(() => suite.ai.wsConnections.length === 1 && Boolean(suite.ai.wsConnections[0]?.setupMessage), {
          timeout: 15_000
        })
        .toBe(true);

      const conn = suite.ai.wsConnections[0];
      expect(conn?.queryKey === liveGeminiKey || conn?.headerKey === liveGeminiKey).toBe(true);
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

      // 3. Verify bidirectional PCM audio, barge-in, hand_off_to_agent (WHEN_IDLE), Discourse read_topic & ListenRow.
      await expect
        .poll(() => suite.ai.wsFrames.filter(f => f.direction === 'in' && f.raw.includes('audio/pcm;rate=16000')).length, {
          timeout: 15_000
        })
        .toBeGreaterThanOrEqual(5);

      await expect
        .poll(() => suite.ai.wsFrames.some(f => f.direction === 'out' && f.raw.includes('"interrupted":true')), {
          timeout: 15_000
        })
        .toBe(true);

      await expect
        .poll(() => suite.ai.wsFrames.some(f => f.direction === 'in' && f.raw.includes('vc-w03-handoff') && f.raw.includes('WHEN_IDLE')), {
          timeout: 20_000
        })
        .toBe(true);

      await expect.poll(() => suite.forum.requests.some(r => r.pathname === '/t/101.json'), { timeout: 20_000 }).toBe(true);

      await expect
        .poll(
          () =>
            suite.ai.requests.some(r => {
              if (r.providerHint !== 'gemini-tts') {
                return false;
              }
              const payload = JSON.stringify(r.json ?? {});
              return payload.includes('keeping system prompts byte-identical') && !payload.includes('[#2]');
            }),
          { timeout: 20_000 }
        )
        .toBe(true);

      await expect(ui.listenRow).toBeVisible({ timeout: 15_000 });
      await expect(ui.conversationList).toContainText('Read topic 101 and started playing the spoken summary in ListenRow.');

      await ui.listenRow
        .getByRole('button', { name: /stop|close/i })
        .first()
        .click();
      await expect(ui.listenRow).toBeHidden({ timeout: 10_000 });

      // 4. Dynamic goAway clean WS teardown AFTER hand_off_to_agent & ListenRow completed.
      suite.ai.enqueueVoiceResponse({
        outputTranscription: 'Ending voice session cleanly.',
        goAwaySeconds: 1
      });

      await expect
        .poll(() => suite.ai.wsFrames.some(f => f.direction === 'out' && f.raw.includes('goAway')), { timeout: 15_000 })
        .toBe(true);

      if (await ui.voiceOverlay.isVisible()) {
        await ui.voiceOverlay
          .getByRole('button', { name: /stop|end|close|hang up/i })
          .first()
          .click();
      }
      await expect(ui.voiceOverlay).toBeHidden({ timeout: 10_000 });

      await expect.poll(() => suite.ai.wsConnections[0]?.closeCode, { timeout: 10_000 }).toBeDefined();
      expect(suite.ai.wsConnections[0]?.closeCode).not.toBe(1007);

      const auditJson = JSON.stringify(await readIdbStore(sp, 'auditLog'));
      const tasksJson = JSON.stringify(await readIdbStore(sp, 'tasks'));
      expect(auditJson).not.toContain(liveGeminiKey);
      expect(tasksJson).not.toContain(liveGeminiKey);

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T4-W03-02: WebMCP-enabled site journey: /webmcp registers tools -> page_tools_list -> Agent calls site.* tool -> mandatory user confirmation -> structured result -> URL-change guard check -> Site Inspector verification', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await requireUserScriptsEnabled(harness);

      await seedConfiguredAgent(harness, suite, {
        general: { developerMode: true },
        safety: { agentConfirmBeforeWrites: false, agentPageToolsEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/webmcp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      // 1. Verify dual-world shim & tool registration.
      const shimInfo = await tab.page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        return {
          detected: w.__webmcpShimDetected === true,
          sameContext: w.__webmcpSameContext === true,
          registeredCount: Number(w.__webmcpRegisteredCount ?? 0)
        };
      });
      expect(shimInfo).toEqual({ detected: true, sameContext: true, registeredCount: 4 });

      // 2. Discover via page_tools_list + execute site.lookup_order with mandatory confirmation.
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'w03-wm-list', name: 'page_tools_list', arguments: {} }]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w03-wm-call',
            name: 'page_tool_call',
            arguments: { name: 'site.lookup_order', arguments: { orderId: 'ORD-W03-55' } }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Order ORD-W03-55 is shipped via MockPost.'] });

      await askInSidePanel(sp, 'List page tools and look up order ORD-W03-55');
      await expect(ui.confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(ui.confirmationCard).toContainText('site.lookup_order');
      await expect(ui.confirmationCard).toContainText('ORD-W03-55');
      expect(await tab.page.evaluate(() => ((window as unknown as { __webmcpCalls?: unknown[] }).__webmcpCalls ?? []).length)).toBe(0);

      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const webmcpCalls = await tab.page.evaluate(
        () => (window as unknown as { __webmcpCalls?: Array<{ name: string; input: Record<string, unknown> }> }).__webmcpCalls ?? []
      );
      expect(webmcpCalls).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'lookup_order', input: { orderId: 'ORD-W03-55' } })])
      );

      expect(getToolMessageByCallId(suite.ai.requests[1]?.json, 'w03-wm-list')).toContain('site.lookup_order');
      const callOut = getToolMessageByCallId(suite.ai.requests[2]?.json, 'w03-wm-call') ?? '';
      expect(callOut).toContain('<untrusted_web_content');
      expect(callOut).toContain('shipped');
      expect(callOut).toContain('MockPost');

      // 3. URL-change guard check while confirmation card is open.
      const refundReqStart = suite.ai.requests.length;
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w03-wm-refund',
            name: 'page_tool_call',
            arguments: { name: 'site.submit_refund', arguments: { orderId: 'ORD-W03-55', amount: 25 } }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Stopped refund because the page URL changed before confirmation completed.'] });

      await askInSidePanel(sp, 'Submit a $25 refund for ORD-W03-55');
      await expect(ui.confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(ui.confirmationCard).toContainText('site.submit_refund');

      await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const refundOut = getToolMessageByCallId(suite.ai.requests[refundReqStart + 1]?.json, 'w03-wm-refund') ?? '';
      expect(refundOut).toMatch(/navigated|url.*chang|page.*chang|refused|aborted/i);

      // 4. Site Inspector & Tool Trial Run back on /webmcp.
      await tab.page.goto(suite.web.url('/webmcp'), { waitUntil: 'load' });
      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      await ui.thisPagePopover.getByRole('button', { name: /site inspector/i }).click();

      await expect(sp.locator('body')).toContainText('site.lookup_order');
      await expect(sp.locator('body')).toContainText('site.submit_refund');
      await expect(sp.locator('body')).toContainText('site.filter_items');
      await expect(sp.locator('body')).toContainText('site.slow_lookup');

      const lookupRowBtn = sp
        .locator('li, tr, [role="listitem"], article, section')
        .filter({ hasText: /lookup_order/i })
        .getByRole('button', { name: /trial|test|try|run/i })
        .first();
      const trialBtn = (await lookupRowBtn.count()) > 0 ? lookupRowBtn : sp.getByRole('button', { name: /trial|test|try|run/i }).first();
      await expect(trialBtn).toBeVisible();
      await trialBtn.click();
      const trialArgs = sp.locator('textarea:not([readonly]):not([data-testid="composer-input"])').first();
      await expect(trialArgs).toBeVisible();
      await trialArgs.fill('{"orderId":"INSP-01"}');
      await sp
        .getByRole('button', { name: /^run$|execute|run trial/i })
        .first()
        .click();
      await expect(sp.locator('body')).toContainText('MockPost', { timeout: 10_000 });

      const auditRes = await harness.sendMessage<SwResponse<{ entries: Array<{ kind?: string }> }>>('getAuditLog', { limit: 50 }, sp);
      expect((auditRes.data?.entries ?? []).some(e => e.kind === 'toolTrial')).toBe(true);

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T4-W03-03: Portability, safety & Developer Mode troubleshooting journey: configure preferences + local secrets + workspace + scripts -> JSON backup export -> wipe storage -> JSON backup import (secrets stay local, storage.sync restored) -> enable Developer Mode -> raw wire viewer -> redacted replayable Task JSON export confirmation -> Report Issue 7-reason redacted draft', async () => {
    let harness: ExtensionHarness | null = null;
    let tempDir: string | null = null;
    try {
      tempDir = mkdtempSync(join(tmpdir(), 'wk-e2e-w0303-'));
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await requireUserScriptsEnabled(harness);

      const secretKey = 'sk-w03-portability-secret-777';
      await seedConfiguredAgent(harness, suite, {
        secrets: {
          openai: { apiKey: secretKey, baseUrl: `${suite.ai.origin}/v1` }
        },
        general: { developerMode: false, theme: 'light', locale: 'en', termsVersionAccepted: 1 },
        safety: {
          agentConfirmBeforeWrites: false,
          agentSaveScriptsWithoutAsking: true,
          browserScriptsEnabled: true
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/cookies/set'), { waitUntil: 'load' });
      await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const spUi = sidepanelLocators(sp);

      // 1. Create workspace file & userscript via Agent.
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w03-fw',
            name: 'file_write',
            arguments: {
              path: 'notes/backup-check.md',
              content: 'Workspace artifact for backup roundtrip.',
              mode: 'overwrite'
            }
          },
          {
            id: 'w03-ss',
            name: 'script_save',
            arguments: {
              name: 'Portability Marker',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              js: "document.documentElement.dataset.wkPortable = 'v1';"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Created workspace file and Portability Marker script.'] });
      await askAndWaitForDone(sp, 'Create a workspace note and Portability Marker script', 25_000);

      // 2. JSON Backup Export -> Wipe Storage -> JSON Backup Import (secrets stay local!).
      const settings = await harness.openSettings();
      const sUi = settingsLocators(settings);
      const backupDownloadPromise = settings.waitForEvent('download');
      await sUi.exportJsonBtn.click();
      const backupDownload = await backupDownloadPromise;
      const exported = await readDownloadUtf8(backupDownload);

      expect(exported.text).not.toContain(secretKey);
      expect(exported.text).toContain('Portability Marker');
      expect(exported.text).toContain('notes/backup-check.md');
      const parsedExport = JSON.parse(exported.text) as {
        sync?: { wk_sync_safety?: { agentConfirmBeforeWrites?: boolean } };
      };
      expect(parsedExport.sync?.wk_sync_safety?.agentConfirmBeforeWrites).toBe(false);

      const backupPath = join(tempDir, 'w03-backup.json');
      writeFileSync(backupPath, exported.text, 'utf8');

      await harness.clearStorage(['local', 'sync']);
      await clearIdbStores(settings, ['scripts', 'workspaceFiles']);
      expect(await readIdbStore(settings, 'scripts')).toHaveLength(0);
      expect(await readIdbStore(settings, 'workspaceFiles')).toHaveLength(0);
      await sUi.importJsonInput.setInputFiles(backupPath);

      await expect
        .poll(
          async () => {
            const syncSafety = await harness?.readStorage('sync', 'wk_sync_safety');
            return (syncSafety?.wk_sync_safety as { agentConfirmBeforeWrites?: boolean } | undefined)?.agentConfirmBeforeWrites;
          },
          { timeout: 10_000 }
        )
        .toBe(false);

      const localAfterImport = await harness.readStorage('local', 'wk_local_secrets');
      expect(JSON.stringify(localAfterImport)).not.toContain(secretKey);
      expect(JSON.stringify(await harness.readStorage('sync'))).not.toContain(secretKey);

      const restoredScripts = await readIdbStore<{ name?: string }>(settings, 'scripts');
      expect(restoredScripts.some(s => s.name === 'Portability Marker')).toBe(true);
      const restoredWorkspace = await readIdbStore<{ path?: string }>(settings, 'workspaceFiles');
      expect(restoredWorkspace.some(f => f.path === 'notes/backup-check.md')).toBe(true);

      // Re-enter local secret & consent in Settings so Step 3 runs live.
      await sUi.providerSelect.selectOption('openai');
      await sUi.apiKeyInput.fill(secretKey);
      const baseUrlInput = settings.getByLabel(/base url|endpoint/i).first();
      if (await baseUrlInput.isVisible()) {
        await baseUrlInput.fill(`${suite.ai.origin}/v1`);
      }
      await sUi.toggleDeveloperMode.check();
      await sUi.saveSettingsBtn.click();

      await harness.seedStorage({
        local: {
          wk_local_consent: {
            providers: { openai: { status: 'allowed', timestamp: '2026-06-01T00:00:00.000Z' } },
            voice: {}
          }
        }
      });

      await expect
        .poll(
          async () => {
            const syncGen = await harness?.readStorage('sync', 'wk_sync_general');
            return (syncGen?.wk_sync_general as { developerMode?: boolean } | undefined)?.developerMode;
          },
          { timeout: 10_000 }
        )
        .toBe(true);

      // 3. Developer Mode -> ToolRow metadata -> Raw Wire Viewer -> Redacted Replayable Task JSON Export Confirmation.
      await sp.reload({ waitUntil: 'domcontentloaded' });
      await expect(spUi.root).toBeVisible();

      suite.ai.enqueueTurn({
        usage: { inputTokens: 160, outputTokens: 24 },
        toolCalls: [{ id: 'w03-dev-rp', name: 'read_page', arguments: { mode: 'structure' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Developer Mode diagnostic summary of the engineering article.'] });
      await askAndWaitForDone(sp, 'Inspect article structure for diagnostics', 25_000);

      const latestRowText = (await spUi.toolRows.last().textContent()) ?? '';
      expect(latestRowText).toContain('read_page');
      expect(latestRowText).toMatch(/\d+\s*ms/);

      await sp
        .getByRole('button', { name: /wire|raw request|inspect request/i })
        .first()
        .click();
      const wireDialog = sp.locator('dialog[open], [role="dialog"]').first();
      await expect(wireDialog).toBeVisible();
      const wireText = (await wireDialog.textContent()) ?? '';
      expect(wireText).toContain('/v1/chat/completions');
      expect(wireText).not.toContain(secretKey);
      await wireDialog
        .getByRole('button', { name: /close|dismiss|done/i })
        .first()
        .click();

      const taskDownloadPromise = sp.waitForEvent('download');
      await sp
        .getByRole('button', { name: /export task/i })
        .first()
        .click();
      const exportDialog = sp.locator('dialog[open], [role="dialog"]').first();
      await expect(exportDialog).toBeVisible();
      await exportDialog
        .getByRole('button', { name: /export|confirm|continue|download/i })
        .first()
        .click();
      const taskDownload = await taskDownloadPromise;
      const exportedTask = await readDownloadUtf8(taskDownload);

      expect(exportedTask.text).not.toContain(secretKey);
      expect(exportedTask.text).not.toContain('mock_secret_session_987654321');
      const parsedTask = JSON.parse(exportedTask.text) as { steps?: unknown[]; wireExchanges?: unknown[] };
      expect(JSON.stringify(parsedTask.steps ?? [])).toContain('read_page');
      expect((parsedTask.wireExchanges ?? []).length).toBeGreaterThanOrEqual(2);

      // 4. Report Issue 7-reason redacted draft (<textarea readonly> .value extraction).
      await sp
        .getByRole('button', { name: /report this answer|report/i })
        .first()
        .click();
      const reportDialog = sp.locator('dialog[open], [role="dialog"]').first();
      await expect(reportDialog).toBeVisible();
      await expect(reportDialog.locator('input[type="radio"], option[value]:not([value=""])')).toHaveCount(7);

      const firstRadio = reportDialog.locator('input[type="radio"]').first();
      if (await firstRadio.isVisible()) {
        await firstRadio.check();
      } else {
        await reportDialog.locator('select').first().selectOption({ index: 1 });
      }
      const noteInput = reportDialog.locator('textarea:not([readonly]), input[type="text"]:not([readonly])').first();
      await expect(noteInput).toBeVisible();
      await noteInput.fill('Diagnostic report test');

      const draftText = await reportDialog.evaluate(root => {
        const area = root.querySelector('textarea[readonly], [data-report-draft], pre');
        if (area instanceof HTMLTextAreaElement || area instanceof HTMLInputElement) {
          return area.value;
        }
        return area?.textContent ?? '';
      });
      expect(draftText.trim().length).toBeGreaterThan(20);
      expect(draftText.length).toBeLessThanOrEqual(5_500);
      expect(draftText).not.toContain(secretKey);
      expect(draftText).not.toContain('mock_secret_session_987654321');

      assertNoHarnessErrors(harness);
    } finally {
      try {
        if (tempDir) {
          rmSync(tempDir, { recursive: true, force: true });
        }
      } finally {
        if (harness) {
          await harness.close();
        }
      }
    }
  });

  // Full Design System + Trilingual + Motion + Embedded Settings + Accessibility audit across all 3 locales.
  // Core tokens, zero-gradient, Reduce Motion, ?embedded=1, trilingual zero-leak, assets, and landmarks pass on M1;
  // full 9-section Settings navigation and This page popover verification complete on M6.
  test('T4-W03-04: Complete WukongMind Design System + Trilingual (en -> zh-CN -> zh-TW) + Light/Dark + Reduce Motion + Embedded Settings (?embedded=1) visual, token, zero-gradient, zero-Simplified-leak, and accessibility audit journey', async () => {
    const localeRuns = [
      { browserLocale: 'en-US', expectedLang: 'en', copy: EXPECTED_LOCALIZED_COPY.en },
      { browserLocale: 'zh-CN', expectedLang: 'zh-CN', copy: EXPECTED_LOCALIZED_COPY['zh-CN'] },
      { browserLocale: 'zh-TW', expectedLang: 'zh-TW', copy: EXPECTED_LOCALIZED_COPY['zh-TW'] }
    ] as const;

    for (const run of localeRuns) {
      let harness: ExtensionHarness | null = null;
      try {
        harness = await launchExtensionContext({
          locale: run.browserLocale,
          dismissOnboarding: false
        });

        const onboarding = await harness.openOnboarding({ reuseAutoOpened: true });
        const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
        const spLight = await harness.openSidePanel(tab.tabId, { theme: 'light' });
        const spDark = await harness.openSidePanel(tab.tabId, { theme: 'dark' });
        const settingsLight = await harness.openSettings({ theme: 'light' });
        const settingsEmbeddedDark = await harness.openSettings({
          embedded: true,
          theme: 'dark',
          viewport: { width: 440, height: 760 }
        });
        const mic = await harness.openMicPermission();

        // 1. Static PNG icons & Brand/Mascot SVGs (HTTP 200 + valid signatures) on en pass.
        if (run.expectedLang === 'en') {
          const assetChecks = await onboarding.evaluate(
            async ({ icons, brand }) => {
              const out: Array<{ path: string; status: number; valid: boolean }> = [];
              for (const rel of icons) {
                const res = await fetch(chrome.runtime.getURL(rel));
                const bytes = new Uint8Array(await res.arrayBuffer());
                const isPng = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
                out.push({ path: rel, status: res.status, valid: isPng });
              }
              for (const rel of brand) {
                const res = await fetch(chrome.runtime.getURL(rel));
                const text = await res.text();
                out.push({ path: rel, status: res.status, valid: text.includes('<svg') });
              }
              return out;
            },
            { icons: [...STATIC_ASSET_PATHS.icons], brand: [...STATIC_ASSET_PATHS.brand] }
          );
          expect(assetChecks.length).toBe(STATIC_ASSET_PATHS.icons.length + STATIC_ASSET_PATHS.brand.length);
          for (const asset of assetChecks) {
            expect(asset.status, `${asset.path} HTTP status`).toBe(200);
            expect(asset.valid, `${asset.path} PNG/SVG header`).toBe(true);
          }
        }

        // 2. Verify headings, nav labels, and embedded dataset.
        await expect(onboarding.locator('h1')).toHaveText(run.copy.onboardingHeading);
        await expect(settingsLight.locator('h1')).toHaveText(run.copy.settingsHeading);
        await expect(settingsLocators(settingsLight).nav).toHaveAttribute('aria-label', run.copy.settingsNavLabel);
        await expect(mic.locator('h1')).toHaveText(run.copy.micHeading);
        expect(await settingsEmbeddedDark.evaluate(() => document.documentElement.dataset.embedded)).toBe('true');

        // Verify all 9 Settings sections once M6 lands.
        const navButtons = settingsLocators(settingsLight).nav.locator('button, a, [role="tab"]');
        const navCount = await navButtons.count();
        expect(navCount).toBeGreaterThanOrEqual(9);
        const settingsCorpusParts: string[] = [];
        for (let i = 0; i < navCount; i += 1) {
          await navButtons.nth(i).click();
          settingsCorpusParts.push((await settingsLight.locator('body').textContent()) ?? '');
        }

        // Open This page popover on Side Panel and include in locale corpus.
        const spLightUi = sidepanelLocators(spLight);
        await spLightUi.thisPageBtn.click();
        await expect(spLightUi.thisPagePopover).toBeVisible();
        const thisPageCorpus = (await spLightUi.thisPagePopover.textContent()) ?? '';
        await spLightUi.thisPageBtn.click();

        // 3. Light & Dark Design Tokens, Radii, Zero Gradients, Zero pico.min.css, Zero sparkle emoji, Cinnabar confinement, Accessibility landmarks.
        const themedSurfaces = [
          { name: 'onboarding', page: onboarding, mode: 'light' as const },
          { name: 'spLight', page: spLight, mode: 'light' as const },
          { name: 'spDark', page: spDark, mode: 'dark' as const },
          { name: 'settingsLight', page: settingsLight, mode: 'light' as const },
          { name: 'settingsEmbeddedDark', page: settingsEmbeddedDark, mode: 'dark' as const },
          { name: 'mic', page: mic, mode: 'light' as const }
        ];

        const localeCorpusParts: string[] = [...settingsCorpusParts, thisPageCorpus];

        for (const surface of themedSurfaces) {
          const palette = DESIGN_TOKENS[surface.mode];
          const audit = await surface.page.evaluate(
            ({ cinnabarRgb }) => {
              const rootStyles = getComputedStyle(document.documentElement);
              const bodyStyles = getComputedStyle(document.body);
              const gradientElements: string[] = [];
              const badCinnabar: string[] = [];

              for (const el of document.querySelectorAll('*')) {
                const cs = getComputedStyle(el);
                if (cs.backgroundImage && /(?:linear|radial|conic)-gradient/i.test(cs.backgroundImage)) {
                  gradientElements.push(`${el.tagName}:${cs.backgroundImage}`);
                }
                const usesCinnabar = cs.color === cinnabarRgb || cs.backgroundColor === cinnabarRgb;
                if (usesCinnabar) {
                  const label =
                    `${el.tagName} ${el.className} ${el.getAttribute('data-variant') ?? ''} ${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`.toLowerCase();
                  const isDanger = /stop|delete|remove|error|fail|danger|cinnabar|warn|cancel|disable|revoke/.test(label);
                  if (!isDanger && el.matches('button, [role="button"], .wk-seal')) {
                    badCinnabar.push(label.slice(0, 60));
                  }
                }
              }

              let cssGradientRules = 0;
              let hasPicoCss = false;
              for (const sheet of document.styleSheets) {
                if ((sheet.href ?? '').toLowerCase().includes('pico')) {
                  hasPicoCss = true;
                }
                try {
                  for (const rule of sheet.cssRules) {
                    if (/(?:linear|radial|conic)-gradient/i.test(rule.cssText)) {
                      cssGradientRules += 1;
                    }
                  }
                } catch {
                  // Ignore non-readable stylesheets.
                }
              }

              const externalResources = Array.from(document.querySelectorAll('script[src], link[rel="stylesheet"][href]')).filter(el =>
                /^https?:\/\//i.test(el.getAttribute('src') ?? el.getAttribute('href') ?? '')
              ).length;
              const inlineHandlers = document.querySelectorAll('[onclick], [data-i18n-html]').length;
              const hasMainLandmark = Boolean(document.querySelector('main, [role="main"]'));
              const unnamedControls = Array.from(document.querySelectorAll<HTMLElement>('button, input, select, textarea')).filter(el => {
                if (el.getAttribute('type') === 'hidden' || el.hidden) {
                  return false;
                }
                const text = (el.textContent ?? '').trim();
                const aria = (el.getAttribute('aria-label') ?? el.getAttribute('aria-labelledby') ?? '').trim();
                const title = (el.getAttribute('title') ?? '').trim();
                const placeholder = (el.getAttribute('placeholder') ?? '').trim();
                const id = el.getAttribute('id');
                const hasForLabel = Boolean(id && document.querySelector(`label[for="${CSS.escape(id)}"]`));
                const wrappedInLabel = Boolean(el.closest('label'));
                return !text && !aria && !title && !placeholder && !hasForLabel && !wrappedInLabel;
              }).length;

              const attrTexts = Array.from(document.querySelectorAll('[aria-label], [title], [placeholder]'))
                .map(
                  el => `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('title') ?? ''} ${el.getAttribute('placeholder') ?? ''}`
                )
                .join('\n');

              return {
                lang: document.documentElement.lang,
                bodyBg: bodyStyles.backgroundColor,
                ground: rootStyles.getPropertyValue('--ground').trim().toLowerCase(),
                surface: rootStyles.getPropertyValue('--surface').trim().toLowerCase(),
                surfaceRaised: rootStyles.getPropertyValue('--surface-raised').trim().toLowerCase(),
                ink: rootStyles.getPropertyValue('--ink').trim().toLowerCase(),
                gold: rootStyles.getPropertyValue('--gold').trim().toLowerCase(),
                onGold: rootStyles.getPropertyValue('--on-gold').trim().toLowerCase(),
                goldInk: rootStyles.getPropertyValue('--gold-ink').trim().toLowerCase(),
                jade: rootStyles.getPropertyValue('--jade').trim().toLowerCase(),
                cinnabar: rootStyles.getPropertyValue('--cinnabar').trim().toLowerCase(),
                radiusSm: rootStyles.getPropertyValue('--radius-sm').trim(),
                radiusMd: rootStyles.getPropertyValue('--radius-md').trim(),
                radiusLg: rootStyles.getPropertyValue('--radius-lg').trim(),
                motionQuick: rootStyles.getPropertyValue('--motion-quick').trim(),
                motionSmooth: rootStyles.getPropertyValue('--motion-smooth').trim(),
                gradientElements,
                cssGradientRules,
                hasPicoCss,
                externalResources,
                inlineHandlers,
                hasMainLandmark,
                unnamedControls,
                badCinnabar,
                textCorpus: `${document.body.textContent ?? ''}\n${attrTexts}`
              };
            },
            { cinnabarRgb: palette.cinnabarRgb }
          );

          expect(audit.lang, `${run.expectedLang}/${surface.name} lang`).toBe(run.expectedLang);
          expect(audit.bodyBg, `${run.expectedLang}/${surface.name} bg`).toBe(palette.groundRgb);
          expect(audit.ground).toBe(palette.groundHex);
          expect(audit.surface).toBe(palette.surfaceHex);
          expect(audit.surfaceRaised).toBe(palette.surfaceRaisedHex);
          expect(audit.ink).toBe(palette.inkHex);
          expect(audit.gold).toBe(palette.goldHex);
          expect(audit.onGold).toBe(palette.onGoldHex);
          expect(audit.goldInk).toBe(palette.goldInkHex);
          expect(audit.jade).toBe(palette.jadeHex);
          expect(audit.cinnabar).toBe(palette.cinnabarHex);
          expect(audit.radiusSm).toBe(DESIGN_RADII.sm);
          expect(audit.radiusMd).toBe(DESIGN_RADII.md);
          expect(audit.radiusLg).toBe(DESIGN_RADII.lg);
          expect(audit.motionQuick).toBe(DESIGN_MOTION.quick);
          expect(audit.motionSmooth).toBe(DESIGN_MOTION.smooth);
          expect(audit.gradientElements).toEqual([]);
          expect(audit.cssGradientRules).toBe(0);
          expect(audit.hasPicoCss).toBe(false);
          expect(audit.externalResources).toBe(0);
          expect(audit.inlineHandlers).toBe(0);
          expect(audit.hasMainLandmark).toBe(true);
          expect(audit.unnamedControls).toBe(0);
          expect(audit.badCinnabar).toEqual([]);
          expect(audit.textCorpus).not.toContain('✨');

          localeCorpusParts.push(audit.textCorpus);
        }

        // 4. Motion & prefers-reduced-motion: reduce + prefers-color-scheme: dark check.
        await settingsLight.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
        await spLight.emulateMedia({ reducedMotion: 'reduce' });
        await onboarding.emulateMedia({ reducedMotion: 'reduce' });

        for (const page of [onboarding, spLight, settingsLight]) {
          const reduced = await page.evaluate(() => {
            const rs = getComputedStyle(document.documentElement);
            return {
              quick: rs.getPropertyValue('--motion-quick').trim(),
              smooth: rs.getPropertyValue('--motion-smooth').trim()
            };
          });
          expect(reduced).toEqual({ quick: DESIGN_MOTION.fadeReduced, smooth: DESIGN_MOTION.fadeReduced });
        }

        const ringReducedAnim = await spLight.evaluate(ringTestId => {
          const ring = document.querySelector<HTMLElement>(`[data-testid="${ringTestId}"]`);
          if (ring) {
            ring.dataset.state = 'working';
            ring.dataset.motion = 'turning';
          }
          return ring ? getComputedStyle(ring).animationName : '';
        }, TEST_IDS.goldRing);
        expect(ringReducedAnim).toBe('none');

        // 5. Trilingual Zero Raw Keys + Zero Simplified Leaks on zh-TW.
        const combinedLocaleCorpus = localeCorpusParts.join('\n');
        expect(combinedLocaleCorpus.trim().length).toBeGreaterThan(20);
        expect(RAW_KEY_PATTERN.test(combinedLocaleCorpus)).toBe(false);
        if (run.expectedLang === 'zh-TW') {
          for (const simplified of SIMPLIFIED_LEAK_TERMS) {
            expect(combinedLocaleCorpus, `Simplified Chinese leak "${simplified}" in zh-TW`).not.toContain(simplified);
          }
        }

        assertNoHarnessErrors(harness);
      } finally {
        if (harness) {
          await harness.close();
        }
      }
    }
  });
});
