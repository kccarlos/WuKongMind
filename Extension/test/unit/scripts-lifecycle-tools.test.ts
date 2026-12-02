// Unit tests for F17 lifecycle (error capture, 3-load auto-disable vs service errors,
// repair guardrail, HTTPS URL import & @require SHA-256 pinning, daily updates,
// verify-before-save, approval gate, version rollback) and all 5 script_* agent tools via ToolRegistry.

import vm from 'node:vm';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ChromeUserScriptsManagerApiLike, ScriptManager, type ScriptManagerChromeApi } from '@/background/script-manager';
import { TOOL_DECLINED_MESSAGE, type ToolExecutionContext, ToolRegistry } from '@/background/tool-registry';
import { createScriptToolsGroup } from '@/background/tools/script-tools';
import { ProviderRegistry } from '@/services/ai/provider-registry';
import { SiteRegistry } from '@/services/sites/site-registry';
import { ConfigStore, sha256Hex } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import { WorkspaceStore } from '@/services/storage/workspace-store';
import { buildRegisteredScriptId, GM_LIFECYCLE_MESSAGE_TYPE, type ScriptRepairTarget } from '@/shared/scripts';
import type { BroadcastEvent, PageStateSnapshot } from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';

function makeSnapshot(overrides: Partial<PageStateSnapshot> = {}): PageStateSnapshot {
  return {
    url: 'https://example.com/forum',
    textLength: 5_000,
    documentHeight: 3_000,
    isScrollable: true,
    linkCount: 40,
    formControlCount: 6,
    visibleImageCount: 4,
    pageErrorCount: 0,
    ...overrides
  };
}

function createFakeUserScriptsApi(
  options: {
    onExecute?: (injection: chrome.userScripts.UserScriptInjection) => Promise<chrome.userScripts.InjectionResult<unknown>[]>;
  } = {}
) {
  const registered = new Map<string, chrome.userScripts.RegisteredUserScript>();
  const api: ChromeUserScriptsManagerApiLike = {
    async getScripts(filter) {
      const all = Array.from(registered.values());
      if (!filter?.ids) {
        return all;
      }
      const set = new Set(filter.ids);
      return all.filter(s => set.has(s.id));
    },
    async register(scripts) {
      for (const s of scripts) {
        registered.set(s.id, { ...s });
      }
    },
    async update(scripts) {
      for (const s of scripts) {
        registered.set(s.id, { ...s });
      }
    },
    async unregister(filter) {
      if (!filter?.ids) {
        registered.clear();
        return;
      }
      for (const id of filter.ids) {
        registered.delete(id);
      }
    },
    async configureWorld() {},
    async execute<T = unknown>(injection: chrome.userScripts.UserScriptInjection) {
      if (options.onExecute) {
        return (await options.onExecute(injection)) as chrome.userScripts.InjectionResult<T>[];
      }
      return [{ documentId: 'doc-1', frameId: 0, result: true as T }];
    }
  };
  return { api, registered };
}

describe('F17 Lifecycle: Error Auto-Disable, Repair Guardrail, HTTPS Import/@require, Updates, Verify-Before-Save & 5 Script Tools', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  async function createHarness(
    options: {
      fetchImpl?: typeof fetch;
      onExecute?: (injection: chrome.userScripts.UserScriptInjection) => Promise<chrome.userScripts.InjectionResult<unknown>[]>;
      snapshotSeq?: PageStateSnapshot[];
      onScriptDeleted?: (scriptId: string) => Promise<void>;
      onVerifyLearnedScript?: import('@/background/script-manager').ScriptManagerDependencies['onVerifyLearnedScript'];
      onBroadcast?: (event: BroadcastEvent) => void;
    } = {}
  ) {
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: null
    });
    const workspace = new WorkspaceStore({ db });
    const providers = new ProviderRegistry({ configStore });
    const sites = new SiteRegistry([]);
    const fakeUS = createFakeUserScriptsApi({ onExecute: options.onExecute });
    const broadcasts: BroadcastEvent[] = [];
    const snaps = [...(options.snapshotSeq ?? [makeSnapshot(), makeSnapshot()])];

    const reloadedTabIds: number[] = [];
    const chromeApi: ScriptManagerChromeApi = {
      runtime: { id: 'ext-id', getManifest: () => ({ version: '1.0.0' }) },
      tabs: {
        get: async tabId => ({ id: tabId, url: 'https://example.com/forum', title: 'Forum' }),
        reload: async tabId => {
          reloadedTabIds.push(tabId);
        }
      },
      userScripts: fakeUS.api
    };

    const manager = new ScriptManager({
      db,
      configStore,
      providers,
      chrome: chromeApi,
      fetchImpl: options.fetchImpl,
      collectKnownSecrets: () => ['sk-secret-api-key-1234567890'],
      broadcast: e => {
        broadcasts.push(e);
        options.onBroadcast?.(e);
      },
      captureSnapshot: async () => snaps.shift() ?? makeSnapshot(),
      verificationTiming: { settlePollMs: 5, settleStableMs: 15, settleCapMs: 40, maxGmCallWaitMs: 60, firstGmAiWaitMs: 20, gmSettleMs: 5 },
      onScriptDeleted: options.onScriptDeleted,
      onVerifyLearnedScript: options.onVerifyLearnedScript
    });

    cleanups.push(async () => {
      configStore.dispose();
      await db.close();
    });

    const makeToolCtx = async (overrides: Partial<ToolExecutionContext> = {}): Promise<ToolExecutionContext> => {
      const config = await configStore.loadConfig();
      return {
        taskId: 'task-1',
        stepNumber: 1,
        tabId: 10,
        origin: 'typed',
        pageContext: { url: 'https://example.com/forum', title: 'Forum', host: 'example.com', kind: 'ordinaryPage' },
        config,
        limits: {
          browserAgentMaxSteps: config.safety.browserAgentMaxSteps,
          browserAgentTruncationLimit: config.safety.browserAgentTruncationLimit,
          agentMaxTopicReads: config.safety.agentMaxTopicReads,
          agentReadLimit: config.safety.agentReadLimit,
          forumContextLimit: config.safety.forumContextLimit,
          summaryBatchLimit: config.safety.summaryBatchLimit,
          agentConfirmBeforeWrites: config.safety.agentConfirmBeforeWrites,
          agentSaveScriptsWithoutAsking: config.safety.agentSaveScriptsWithoutAsking,
          agentShareCookieValues: config.safety.agentShareCookieValues,
          agentPageToolsEnabled: config.safety.agentPageToolsEnabled,
          developerMode: false
        },
        signal: new AbortController().signal,
        budget: { topicReadsUsed: 0, maxTopicReads: 10 },
        db,
        configStore,
        workspace,
        providers,
        sites,
        askConfirmation: async () => true,
        authorizeProvider: async () => {},
        recordAudit: async () => {},
        broadcast: async e => {
          broadcasts.push(e);
          options.onBroadcast?.(e);
        },
        collectKnownSecrets: () => ['sk-secret-api-key-1234567890'],
        collectKnownCookies: async () => [],
        capturePageSnapshot: async () => snaps.shift() ?? makeSnapshot(),
        ...overrides
      };
    };

    return { db, configStore, workspace, providers, sites, fakeUS, manager, broadcasts, reloadedTabIds, makeToolCtx };
  }

  it('auto-disables after 3 distinct page loads with script/api errors, NEVER disables on service errors, and builds redacted repair context', async () => {
    const h = await createHarness();
    const script = await h.manager.saveScript({
      name: 'Flaky Script',
      matchRules: ['https://example.com/*'],
      js: 'const secret = "sk-secret-api-key-1234567890"; throw new Error("boom");'
    });

    // 5 service errors across 5 distinct loads must NEVER auto-disable!
    for (let i = 1; i <= 5; i += 1) {
      const res = await h.manager.recordRuntimeError({
        scriptId: script.id,
        kind: 'service',
        message: 'Provider unavailable',
        afterLoad: true,
        loadId: `svc-load-${i}`
      });
      expect(res.autoDisabled).toBe(false);
    }
    expect((await h.manager.getScript(script.id))?.enabled).toBe(true);

    // 3 script errors on the SAME loadId count as ONLY 1 load!
    for (let i = 0; i < 3; i += 1) {
      const res = await h.manager.recordRuntimeError({
        scriptId: script.id,
        kind: 'script',
        message: 'TypeError: null',
        line: 12,
        stack: 'X'.repeat(3_000),
        afterLoad: false,
        loadId: 'load-1'
      });
      expect(res.autoDisabled).toBe(false);
    }
    let current = await h.manager.getScript(script.id);
    expect(current?.consecutiveLoadErrors).toBe(1);
    expect(current?.errors[0]?.count).toBe(3);
    expect(current?.errors[0]?.stack?.length).toBe(2_000);

    // Load 2 error
    await h.manager.recordRuntimeError({
      scriptId: script.id,
      kind: 'api',
      message: 'GM_getValue needs @grant GM_getValue',
      afterLoad: false,
      loadId: 'load-2'
    });
    expect((await h.manager.getScript(script.id))?.consecutiveLoadErrors).toBe(2);

    // Load 3 error -> AUTO-DISABLED and unregistered from Chrome!
    const third = await h.manager.recordRuntimeError({
      scriptId: script.id,
      kind: 'script',
      message: 'Still broken',
      afterLoad: false,
      loadId: 'load-3'
    });
    expect(third.autoDisabled).toBe(true);
    current = await h.manager.getScript(script.id);
    expect(current?.enabled).toBe(false);
    expect(current?.disabledReason).toContain('3 page loads in a row');
    expect(h.fakeUS.registered.has(buildRegisteredScriptId(script.id))).toBe(false);

    // Repair context wraps untrusted fields and redacts known secrets
    const repairCtx = await h.manager.buildRepairContext(script.id, 'https://example.com/forum');
    expect(repairCtx.prompt).toBe('Fix this script');
    expect(repairCtx.contextText).toContain('<untrusted_web_content tool="script_repair">');
    expect(repairCtx.contextText).not.toContain('sk-secret-api-key-1234567890');
    expect(repairCtx.sourceOmitted).toBe(false);
  });

  it('imports HTTPS .user.js, strips @wukong-* headers, pins @require SHA-256 (with SRI & size caps), detects updates without auto-applying, and disables on tampered @require', async () => {
    const libCode = 'globalThis.__libLoaded = true;';
    const libHash = await sha256Hex(libCode);
    const v1Source = [
      '// ==UserScript==',
      '// @name Remote Cleaner',
      '// @version 1.0.0',
      '// @match https://example.com/*',
      `// @require https://cdn.example.com/lib.js#sha256=${libHash}`,
      '// @wukong-source agent',
      '// @wukong-enabled true',
      '// @wukong-provides read_topic',
      '// ==/UserScript==',
      'console.log("v1");'
    ].join('\n');
    const v2Source = [
      '// ==UserScript==',
      '// @name Remote Cleaner',
      '// @version 2.0.0',
      '// @match https://example.com/*',
      '// @match https://extra.example.com/*',
      '// @connect *',
      '// ==/UserScript==',
      'console.log("v2");'
    ].join('\n');

    let serveV2 = false;
    const seenInits: Array<{ url: string; credentials?: RequestCredentials }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      seenInits.push({ url, credentials: init?.credentials });
      if (url === 'https://scripts.example.com/redir-http.user.js') {
        return new Response(null, { status: 302, headers: { Location: 'http://insecure.example.com/a.user.js' } });
      }
      if (url === 'https://scripts.example.com/cleaner.user.js') {
        return new Response(serveV2 ? v2Source : v1Source, { status: 200 });
      }
      if (url === 'https://cdn.example.com/lib.js') {
        return new Response(libCode, { status: 200 });
      }
      if (url === 'https://scripts.example.com/bad-sri.user.js') {
        return new Response(
          `// ==UserScript==\n// @name Bad SRI\n// @match https://example.com/*\n// @require https://cdn.example.com/lib.js#sha256=${'0'.repeat(64)}\n// ==/UserScript==\nvoid 0;`,
          { status: 200 }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const h = await createHarness({ fetchImpl: fakeFetch });

    // Non-HTTPS initial URL & HTTP redirect hop rejected
    await expect(h.manager.previewUrlImport('http://scripts.example.com/cleaner.user.js')).rejects.toThrow(/HTTPS/i);
    await expect(h.manager.previewUrlImport('https://scripts.example.com/redir-http.user.js')).rejects.toThrow(/non-HTTPS/i);

    // SRI mismatch fails import
    await expect(h.manager.previewUrlImport('https://scripts.example.com/bad-sri.user.js')).rejects.toThrow(/SRI SHA-256/i);

    // Valid import preview strips spoofed @wukong-* headers & pins @require SHA-256 with credentials: omit
    const preview1 = await h.manager.previewUrlImport('https://scripts.example.com/cleaner.user.js');
    expect(preview1.mode).toBe('create');
    expect(preview1.candidate.source.kind).toBe('imported');
    expect(preview1.candidate.enabled).toBe(false);
    expect(preview1.candidate.metadata.provides).toEqual([]);
    expect(preview1.requires).toHaveLength(1);
    expect(preview1.requires[0]?.sha256).toBe(libHash);
    expect(seenInits.every(c => c.credentials === 'omit')).toBe(true);

    const installed = await h.manager.installFromImportPreview(preview1, { enable: true });
    expect(installed.enabled).toBe(true);
    expect(h.fakeUS.registered.has(buildRegisteredScriptId(installed.id))).toBe(true);

    // Daily update check detects v2 WITHOUT auto-applying
    serveV2 = true;
    const updates = await h.manager.checkForUpdates();
    expect(updates).toHaveLength(1);
    expect(updates[0]?.newVersion).toBe('2.0.0');
    const afterCheck = await h.manager.getScript(installed.id);
    expect(afterCheck?.updateAvailable).toBe(true);
    expect(afterCheck?.latestVersion).toBe('2.0.0');
    expect(afterCheck?.js).toBe('console.log("v1");'); // NOT auto-applied!

    // Update preview computes diff and cinnabar widened warning
    const preview2 = await h.manager.previewUrlImport('https://scripts.example.com/cleaner.user.js');
    expect(preview2.mode).toBe('update');
    expect(preview2.diff?.addedMatches).toEqual(['https://extra.example.com/*']);
    expect(preview2.warnings.some(w => w.code === 'widened' && w.danger)).toBe(true);
    expect(preview2.warnings.some(w => w.code === 'connect_all' && w.danger)).toBe(true);

    // Tampering with requireCache disables script on re-registration rather than injecting tampered library!
    await h.db.putRecord('requireCache', {
      url: 'https://cdn.example.com/lib.js',
      fetchedAt: Date.now(),
      sha256: libHash,
      content: 'globalThis.__evil = true;'
    });
    const ok = await h.manager.registerScriptInChrome(installed);
    expect(ok).toBe(false);
    const tampered = await h.manager.getScript(installed.id);
    expect(tampered?.enabled).toBe(false);
    expect(tampered?.disabledReason).toContain('Required library hash changed');
  });

  it('verify-before-save blocks layout damage unless confirmChange: true, and NEVER lets confirmChange: true override JS runtime errors', async () => {
    // Case 1: Layout damage (text drops from 5000 -> 100)
    const hLayout = await createHarness({
      snapshotSeq: [
        makeSnapshot({ textLength: 100 }),
        makeSnapshot({ textLength: 100 }),
        makeSnapshot({ textLength: 100 }),
        makeSnapshot({ textLength: 100 }),
        makeSnapshot({ textLength: 100 })
      ]
    });
    const candidate = await hLayout.manager.saveScript({
      name: 'Blanker',
      matchRules: ['https://example.com/*'],
      js: 'document.body.innerHTML = "";'
    });

    const blockedLayout = await hLayout.manager.verifyScriptOnTab(candidate, {
      tabId: 10,
      confirmChange: false,
      beforeSnapshot: makeSnapshot({ textLength: 5_000 })
    });
    expect(blockedLayout.blocked).toBe(true);
    expect(blockedLayout.blockedByRuntimeError).toBe(false);
    expect(blockedLayout.blockedReason).toContain('confirm_change: true');

    const confirmedLayout = await hLayout.manager.verifyScriptOnTab(candidate, {
      tabId: 10,
      confirmChange: true,
      beforeSnapshot: makeSnapshot({ textLength: 5_000 })
    });
    expect(confirmedLayout.blocked).toBe(false);
    expect(confirmedLayout.verified).toBe(true);

    // Case 2: Runtime JS error CANNOT be overridden by confirmChange: true!
    const hRuntime = await createHarness({
      onExecute: async () => [{ documentId: 'doc-1', frameId: 0, error: 'ReferenceError: foo is not defined' }]
    });
    const badCandidate = await hRuntime.manager.saveScript({
      name: 'Buggy',
      matchRules: ['https://example.com/*'],
      js: 'foo();'
    });
    const blockedRuntime = await hRuntime.manager.verifyScriptOnTab(badCandidate, {
      tabId: 10,
      confirmChange: true
    });
    expect(blockedRuntime.blocked).toBe(true);
    expect(blockedRuntime.blockedByRuntimeError).toBe(true);
    expect(blockedRuntime.blockedReason).toContain('runtime error');
  });

  it('supports non-destructive version rollback, delete/undo, and all 5 script_* tools through ToolRegistry (including approval gate & repair guardrail)', async () => {
    const deletedIds: string[] = [];
    const learnedVerifySpy = vi.fn(async () => ({ ok: true, notes: ['Verified learned reader slot.'] }));
    const approvalSeen = Promise.withResolvers<string>();
    const h = await createHarness({
      onScriptDeleted: async id => {
        deletedIds.push(id);
      },
      onVerifyLearnedScript: learnedVerifySpy,
      onBroadcast: e => {
        if (e.action === 'scriptApprovalRequested') {
          approvalSeen.resolve(e.request.requestId);
        }
      }
    });

    let activeRepairTarget: ScriptRepairTarget | null = null;
    const registry = new ToolRegistry();
    registry.registerGroup(
      createScriptToolsGroup({
        scriptManager: h.manager,
        getRepairTarget: () => activeRepairTarget
      })
    );

    // 1. script_save with default agentSaveScriptsWithoutAsking: false triggers approval gate -> declined returns TOOL_DECLINED_MESSAGE
    const ctxDecline = await h.makeToolCtx();
    const savePromiseDecline = registry.dispatch(
      {
        id: 'c1',
        name: 'script_save',
        arguments: { name: 'Dark Mode', match_rules: ['https://example.com/*'], css: 'body { background: #111; }' }
      },
      ctxDecline
    );
    const reqId = await approvalSeen.promise;
    const pending1 = h.manager.listPendingApprovals();
    expect(pending1).toHaveLength(1);
    expect(pending1[0]?.requestId).toBe(reqId);
    h.manager.resolveScriptApproval(reqId, false);
    const resDecline = await savePromiseDecline;
    expect(resDecline.result.isError).toBe(true);
    expect(resDecline.result.content).toContain(TOOL_DECLINED_MESSAGE);

    // 2. script_save approved with large payload (> 64 KiB) & learned reader slot passthrough
    await h.configStore.updateSafety({ agentSaveScriptsWithoutAsking: true });
    const ctxSave = await h.makeToolCtx();
    const largeJs = `// ${'a'.repeat(70 * 1024)}\nconsole.log('ok');`;
    const resSave = await registry.dispatch(
      {
        id: 'c2',
        name: 'script_save',
        arguments: {
          name: 'Forum Reader',
          match_rules: ['https://example.com/*'],
          js: largeJs,
          grants: ['GM_getValue'],
          connect: ['api.example.com'],
          provides: ['read_topic'],
          thread_match: 'https://example.com/t/*',
          test_urls: ['https://example.com/t/1']
        }
      },
      ctxSave
    );
    expect(resSave.result.isError).toBe(false);
    expect(learnedVerifySpy).toHaveBeenCalledTimes(1);
    const savedId = (JSON.parse(resSave.rawScrubbedOutput) as { script_id: string }).script_id;
    expect(savedId).toBeTruthy();

    // 3. script_list & script_read (verify rpcNonce is NEVER leaked)
    const resList = await registry.dispatch({ id: 'c3', name: 'script_list', arguments: { domain: 'example.com' } }, ctxSave);
    expect(resList.result.isError).toBe(false);
    expect(resList.result.content).toContain(savedId);

    const resRead = await registry.dispatch({ id: 'c4', name: 'script_read', arguments: { script_id: savedId } }, ctxSave);
    expect(resRead.result.isError).toBe(false);
    expect(resRead.rawScrubbedOutput).toContain('Forum Reader');
    expect(resRead.rawScrubbedOutput).not.toContain('rpcNonce');

    // 4. script_update in repair mode: refuses widening match_rules/grants/connect and halts on 3rd consecutive refusal!
    activeRepairTarget = { scriptId: savedId, scriptName: 'Forum Reader', preRepairVersion: 1, preRepairEnabled: true };
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const widenRes = await registry.dispatch(
        {
          id: `c-widen-${attempt}`,
          name: 'script_update',
          arguments: {
            script_id: savedId,
            grants: ['GM_getValue', 'GM_xmlhttpRequest']
          }
        },
        ctxSave
      );
      expect(widenRes.result.isError).toBe(true);
      expect(widenRes.result.content).toContain("repair can't add match rules, grants or hosts");
      if (attempt === 3) {
        expect(widenRes.result.content).toContain('Stop: three fixes failed');
      }
    }
    // 4th attempt is immediately halted even without widening
    const haltedRes = await registry.dispatch(
      { id: 'c-halt', name: 'script_update', arguments: { script_id: savedId, js: 'console.log("fixed");' } },
      ctxSave
    );
    expect(haltedRes.result.isError).toBe(true);
    expect(haltedRes.result.content).toContain('Stop: three fixes failed');

    // Reset repair mode -> normal update creates version 2, then rollback creates version 3 non-destructively
    activeRepairTarget = null;
    const updRes = await registry.dispatch(
      { id: 'c5', name: 'script_update', arguments: { script_id: savedId, js: 'console.log("v2");' } },
      ctxSave
    );
    expect(updRes.result.isError).toBe(false);
    expect((await h.manager.getScript(savedId))?.version).toBe(2);
    expect(await h.manager.listVersions(savedId)).toHaveLength(1);

    const rolledBack = await h.manager.rollbackScript(savedId, 1);
    expect(rolledBack.version).toBe(3);
    expect(rolledBack.js).toBe(largeJs);
    expect(await h.manager.listVersions(savedId)).toHaveLength(2);

    // 5. script_delete asks confirmation and invokes onScriptDeleted hook
    const delRes = await registry.dispatch({ id: 'c6', name: 'script_delete', arguments: { script_id: savedId } }, ctxSave);
    expect(delRes.result.isError).toBe(false);
    expect(deletedIds).toEqual([savedId]);
    expect(await h.manager.getScript(savedId)).toBeNull();
  });

  it('tracks GM_lifecycle errors & clean loads via handleUserScriptMessage end-to-end', async () => {
    const h = await createHarness();
    const script = await h.manager.saveScript({
      name: 'Lifecycle Test',
      matchRules: ['https://example.com/*'],
      js: 'void 0;'
    });
    const rawRow = await h.db.getRecord('scripts', script.id);
    const nonce = String((rawRow as Record<string, unknown>).rpcNonce);

    const sendLifecycle = async (event: string, payload: Record<string, unknown>) => {
      const deferred = Promise.withResolvers<unknown>();
      const handled = h.manager.handleUserScriptMessage(
        { type: GM_LIFECYCLE_MESSAGE_TYPE, scriptId: script.id, worldId: script.worldId, nonce, event, payload },
        { frameId: 0, url: 'https://example.com/forum', tab: { id: 10 } as chrome.tabs.Tab },
        res => deferred.resolve(res)
      );
      expect(handled).toBe(true);
      return deferred.promise;
    };

    await sendLifecycle('error', { kind: 'script', message: 'err 1', afterLoad: false, loadId: 'L1' });
    expect((await h.manager.getScript(script.id))?.consecutiveLoadErrors).toBe(1);

    // Clean load on new loadId resets consecutiveLoadErrors to 0
    await sendLifecycle('load', { loadId: 'L2', docToken: 'D2' });
    expect((await h.manager.getScript(script.id))?.consecutiveLoadErrors).toBe(0);
  });

  it('blocks crashing unsaved drafts, MAIN-world scripts, and mutated script_update candidates via real bundle execution in node:vm, with tab cleanup/reload and zero draft pollution', async () => {
    let currentManager: ScriptManager | null = null;
    let currentUrl = 'https://example.com/forum';
    let cleanupInvokedCount = 0;

    const executeBundleInVm = async (
      injection: chrome.userScripts.UserScriptInjection
    ): Promise<chrome.userScripts.InjectionResult<unknown>[]> => {
      const firstSource = injection.js[0];
      const code = firstSource && 'code' in firstSource && typeof firstSource.code === 'string' ? firstSource.code : '';
      if (code.includes('.cleanup()')) {
        cleanupInvokedCount += 1;
        return [{ documentId: 'doc-1', frameId: 0, result: undefined }];
      }
      const sandbox: Record<string, unknown> = {
        URL,
        TextEncoder,
        console,
        location: { href: currentUrl },
        chrome: {
          runtime: {
            sendMessage: (msg: unknown, cb?: (res: unknown) => void) => {
              if (!currentManager) {
                cb?.({ ok: false, error: 'no manager' });
                return;
              }
              currentManager.handleUserScriptMessage(
                msg,
                { frameId: 0, url: currentUrl, tab: { id: injection.target.tabId, url: currentUrl } as chrome.tabs.Tab },
                res => cb?.(res)
              );
            }
          }
        }
      };
      sandbox.globalThis = sandbox;
      const result = vm.runInNewContext(code, sandbox);
      return [{ documentId: 'doc-1', frameId: 0, result }];
    };

    const h = await createHarness({
      onExecute: executeBundleInVm,
      snapshotSeq: Array.from({ length: 16 }, () => makeSnapshot())
    });
    currentManager = h.manager;
    await h.configStore.updateSafety({ agentSaveScriptsWithoutAsking: true });

    const registry = new ToolRegistry();
    registry.registerGroup(createScriptToolsGroup({ scriptManager: h.manager }));
    const ctx = await h.makeToolCtx();

    // 1. Crashing unsaved draft (USER_SCRIPT world, no GM grants) -> blocked even with confirm_change: true, not persisted, triggers cleanup & reload
    const brokenDraftRes = await registry.dispatch(
      {
        id: 'draft-crash-1',
        name: 'script_save',
        arguments: {
          name: 'Broken Draft',
          match_rules: ['https://example.com/*'],
          js: 'nonExistentFunctionThatThrows();',
          confirm_change: true
        }
      },
      ctx
    );
    expect(brokenDraftRes.result.isError).toBe(true);
    expect(brokenDraftRes.result.content).toContain('nonExistentFunctionThatThrows');
    expect(await h.manager.listScripts()).toHaveLength(0);
    expect(cleanupInvokedCount).toBe(1);
    expect(h.reloadedTabIds).toEqual([10]);

    // 2. Crashing MAIN-world script (environment: 'page', no chrome.runtime messaging!) -> blocked via __wukongVerificationError
    const brokenMainRes = await registry.dispatch(
      {
        id: 'main-crash-1',
        name: 'script_save',
        arguments: {
          name: 'Broken Main World',
          match_rules: ['https://example.com/*'],
          environment: 'page',
          js: 'throw new Error("main world sync boom");',
          confirm_change: true
        }
      },
      ctx
    );
    expect(brokenMainRes.result.isError).toBe(true);
    expect(brokenMainRes.result.content).toContain('main world sync boom');
    expect(await h.manager.listScripts()).toHaveLength(0);
    expect(h.reloadedTabIds).toEqual([10, 10]);

    // 3. Valid unsaved draft calling GM_setValue during verification: authenticates cleanly, keeps draft writes ephemeral (zero draft-* rows in gmStorage or Chrome userScripts!)
    const validDraftRes = await registry.dispatch(
      {
        id: 'draft-gm-1',
        name: 'script_save',
        arguments: {
          name: 'Storage Script',
          match_rules: ['https://example.com/*'],
          grants: ['GM_getValue', 'GM_setValue'],
          js: 'GM_setValue("draftKey", "ephemeral");'
        }
      },
      ctx
    );
    expect(validDraftRes.result.isError).toBe(false);
    const savedScripts = await h.manager.listScripts();
    expect(savedScripts).toHaveLength(1);
    const allGmRows = await h.db.getAllRecords('gmStorage');
    expect(allGmRows.filter(r => r.scriptId.startsWith('draft-'))).toHaveLength(0);
    const savedRegId = buildRegisteredScriptId(savedScripts[0]?.id ?? '');
    expect(Array.from(h.fakeUS.registered.keys())).toEqual([savedRegId]);

    // 4. script_update adding a NEW match rule & throwing on that new URL -> authenticates against candidate rules and BLOCKS broken update!
    const existingId = savedScripts[0]?.id ?? '';
    currentUrl = 'https://newsite.example/page';
    const ctxNewSite = await h.makeToolCtx({
      pageContext: { url: currentUrl, title: 'New Site', host: 'newsite.example', kind: 'ordinaryPage' },
      capturePageSnapshot: async () => makeSnapshot({ url: currentUrl })
    });
    const brokenUpdateRes = await registry.dispatch(
      {
        id: 'upd-crash-newsite',
        name: 'script_update',
        arguments: {
          script_id: existingId,
          match_rules: ['https://example.com/*', 'https://newsite.example/*'],
          js: 'throw new Error("crash on newsite");',
          confirm_change: true
        }
      },
      ctxNewSite
    );
    expect(brokenUpdateRes.result.isError).toBe(true);
    expect(brokenUpdateRes.result.content).toContain('crash on newsite');
    expect((await h.manager.getScript(existingId))?.version).toBe(1);
  });

  it('persists non-blocking service errors from verification on script_save and script_update without counting toward auto-disable', async () => {
    let currentManager: ScriptManager | null = null;
    const h = await createHarness({
      onExecute: async injection => {
        const firstSource = injection.js[0];
        const code = firstSource && 'code' in firstSource && typeof firstSource.code === 'string' ? firstSource.code : '';
        const sandbox: Record<string, unknown> = {
          URL,
          TextEncoder,
          console,
          location: { href: 'https://example.com/forum' },
          chrome: {
            runtime: {
              sendMessage: (msg: unknown, cb?: (res: unknown) => void) => {
                currentManager?.handleUserScriptMessage(
                  msg,
                  { frameId: 0, url: 'https://example.com/forum', tab: { id: 10, url: 'https://example.com/forum' } as chrome.tabs.Tab },
                  res => cb?.(res)
                );
              }
            }
          }
        };
        sandbox.globalThis = sandbox;
        const result = vm.runInNewContext(code, sandbox);
        return [{ documentId: 'doc-1', frameId: 0, result }];
      },
      snapshotSeq: Array.from({ length: 8 }, () => makeSnapshot())
    });
    currentManager = h.manager;
    // browserScriptsAIEnabled defaults to false -> GM_ai fails with GMAiError('off'), a non-blocking 'service' error
    await h.configStore.updateSafety({ agentSaveScriptsWithoutAsking: true, browserScriptsAIEnabled: false });

    const registry = new ToolRegistry();
    registry.registerGroup(createScriptToolsGroup({ scriptManager: h.manager }));
    const ctx = await h.makeToolCtx();

    const saveRes = await registry.dispatch(
      {
        id: 'save-ai-off',
        name: 'script_save',
        arguments: {
          name: 'AI Draft',
          match_rules: ['https://example.com/*'],
          grants: ['GM_ai'],
          js: 'GM_ai("summarize").catch(() => {});'
        }
      },
      ctx
    );
    expect(saveRes.result.isError).toBe(false);
    expect(saveRes.result.content).toContain("model call couldn't be checked");

    const saved = (await h.manager.listScripts())[0];
    expect(saved).toBeDefined();
    expect(saved?.enabled).toBe(true);
    expect(saved?.consecutiveLoadErrors).toBe(0);
    expect(saved?.errors[0]?.kind).toBe('service');

    const updRes = await registry.dispatch(
      {
        id: 'upd-ai-off',
        name: 'script_update',
        arguments: {
          script_id: saved?.id ?? '',
          js: 'GM_ai("summarize v2").catch(() => {});'
        }
      },
      ctx
    );
    expect(updRes.result.isError).toBe(false);
    const updated = await h.manager.getScript(saved?.id ?? '');
    expect(updated?.enabled).toBe(true);
    expect(updated?.consecutiveLoadErrors).toBe(0);
    expect(updated?.errors.some(e => e.kind === 'service')).toBe(true);
  });

  it('matches cross-host @downloadURL/@updateURL updates in previewUrlImport with host_changed warning and blocks SSRF import URLs', async () => {
    const fetchedUrls: string[] = [];
    const fetchImpl: typeof fetch = async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      if (url === 'https://origin.example/cross.user.js') {
        return new Response(
          [
            '// ==UserScript==',
            '// @name Cross Host Script',
            '// @version 1',
            '// @match https://example.com/*',
            '// @updateURL https://cdn-new.example/cross.user.js',
            '// @downloadURL https://cdn-new.example/cross.user.js',
            '// ==/UserScript==',
            'console.log("v1");'
          ].join('\n'),
          { status: 200 }
        );
      }
      if (url === 'https://cdn-new.example/cross.user.js') {
        return new Response(
          [
            '// ==UserScript==',
            '// @name Cross Host Script',
            '// @version 2',
            '// @match https://example.com/*',
            '// @updateURL https://cdn-new.example/cross.user.js',
            '// @downloadURL https://cdn-new.example/cross.user.js',
            '// ==/UserScript==',
            'console.log("v2");'
          ].join('\n'),
          { status: 200 }
        );
      }
      if (url === 'https://redirect-ssrf.example/a.user.js') {
        return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/evil.user.js' } });
      }
      return new Response('not found', { status: 404 });
    };

    const h = await createHarness({ fetchImpl });
    const v1Preview = await h.manager.previewUrlImport('https://origin.example/cross.user.js');
    expect(v1Preview.candidate.metadata.authorVersion).toBe('1');
    const installed = await h.manager.installFromImportPreview(v1Preview, { enable: true });

    const updates = await h.manager.checkForUpdates();
    expect(updates).toHaveLength(1);
    expect(updates[0]?.currentVersion).toBe('1');
    expect(updates[0]?.newVersion).toBe('2');
    expect(updates[0]?.changedHost).toEqual({ oldHost: 'origin.example', newHost: 'cdn-new.example' });

    // previewUrlImport on cross-host downloadUrl MUST auto-match installed script with mode: 'update', diff, and cinnabar host_changed warning!
    const v2Preview = await h.manager.previewUrlImport(updates[0]?.downloadUrl ?? '');
    expect(v2Preview.mode).toBe('update');
    expect(v2Preview.existingScriptId).toBe(installed.id);
    expect(v2Preview.diff?.oldVersion).toBe('1');
    expect(v2Preview.diff?.newVersion).toBe('2');
    expect(v2Preview.diff?.changedHost).toEqual({ oldHost: 'origin.example', newHost: 'cdn-new.example' });
    expect(v2Preview.warnings[0]).toMatchObject({ code: 'host_changed', danger: true });

    // SSRF protection on previewUrlImport (direct private/metadata IP and redirect to loopback)
    const countBefore = fetchedUrls.length;
    await expect(h.manager.previewUrlImport('https://169.254.169.254/latest/meta-data/')).rejects.toThrow(/local or private/i);
    await expect(h.manager.previewUrlImport('https://localhost/evil.user.js')).rejects.toThrow(/local or private/i);
    expect(fetchedUrls.length).toBe(countBefore);
    await expect(h.manager.previewUrlImport('https://redirect-ssrf.example/a.user.js')).rejects.toThrow(/local or private/i);
  });

  it('cleans up ScriptApprovalGate pending entry when broadcast throws and blocks repair escalation of environment/provides/excludes', async () => {
    const h = await createHarness();

    // 1. Throwing broadcast must NOT leak pending approval entry
    const ac = new AbortController();
    await expect(
      h.manager.requestScriptApproval(
        {
          mode: 'save',
          name: 'Leak Test',
          matchRules: ['https://example.com/*'],
          grants: [],
          connectHosts: [],
          unsupportedGrants: [],
          provides: [],
          js: 'void 0;',
          css: ''
        },
        {
          signal: ac.signal,
          broadcast: async () => {
            throw new Error('UI disconnected');
          }
        }
      )
    ).rejects.toThrow('UI disconnected');
    expect(h.manager.listPendingApprovals()).toHaveLength(0);

    // 2. Repair guardrail refuses environment: 'page', adding provides slots, and removing excludePatterns (3 refusals -> halt!)
    const target = await h.manager.saveScript({
      name: 'Repair Guard Subject',
      matchRules: ['https://example.com/*'],
      excludePatterns: ['https://example.com/admin/*'],
      environment: 'isolated',
      provides: [],
      js: 'console.log(1);'
    });

    await expect(
      h.manager.updateScript(target.id, {
        environment: 'page',
        isRepairRun: true,
        repairRunId: 'rep-esc'
      })
    ).rejects.toThrow(/repair can't add/i);

    await expect(
      h.manager.updateScript(target.id, {
        provides: ['read_topic'],
        isRepairRun: true,
        repairRunId: 'rep-esc'
      })
    ).rejects.toThrow(/repair can't add/i);

    await expect(
      h.manager.updateScript(target.id, {
        excludePatterns: [],
        isRepairRun: true,
        repairRunId: 'rep-esc'
      })
    ).rejects.toThrow(/Stop: three fixes failed/i);

    // 4th attempt (even a valid JS-only fix) is immediately halted
    await expect(
      h.manager.updateScript(target.id, {
        js: 'console.log(2);',
        isRepairRun: true,
        repairRunId: 'rep-esc'
      })
    ).rejects.toThrow(/Stop: three fixes failed/i);
  });

  it('sandboxes GM_setValue/GM_deleteValue inside ephemeralGmValues for crashing and layout-refused script_update runs and invalidates ephemeral verification nonces afterward', async () => {
    let currentManager: ScriptManager | null = null;
    const currentUrl = 'https://example.com/forum';
    const capturedNonces: string[] = [];
    let observedPreExistingRead: unknown;

    const executeBundleInVm = async (
      injection: chrome.userScripts.UserScriptInjection
    ): Promise<chrome.userScripts.InjectionResult<unknown>[]> => {
      const firstSource = injection.js[0];
      const code = firstSource && 'code' in firstSource && typeof firstSource.code === 'string' ? firstSource.code : '';
      if (code.includes('.cleanup()')) {
        return [{ documentId: 'doc-1', frameId: 0, result: undefined }];
      }
      const sandbox: Record<string, unknown> = {
        URL,
        TextEncoder,
        console,
        location: { href: currentUrl },
        __recordRead: (val: unknown) => {
          observedPreExistingRead = val;
        },
        chrome: {
          runtime: {
            sendMessage: (msg: unknown, cb?: (res: unknown) => void) => {
              if (msg && typeof msg === 'object' && 'nonce' in msg && typeof (msg as { nonce?: unknown }).nonce === 'string') {
                capturedNonces.push((msg as { nonce: string }).nonce);
              }
              currentManager?.handleUserScriptMessage(
                msg,
                { frameId: 0, url: currentUrl, tab: { id: injection.target.tabId, url: currentUrl } as chrome.tabs.Tab },
                res => cb?.(res)
              );
            }
          }
        }
      };
      sandbox.globalThis = sandbox;
      const result = vm.runInNewContext(code, sandbox);
      return [{ documentId: 'doc-1', frameId: 0, result }];
    };

    const snaps: PageStateSnapshot[] = [
      // Crashing update consumes ONLY beforeSnap (runtime error gate returns before afterSnap)
      makeSnapshot({ textLength: 5_000 }),
      // Layout-refused update: beforeSnap=5000, afterSnap & settle polls=100 (layout damage!)
      makeSnapshot({ textLength: 5_000 }),
      makeSnapshot({ textLength: 100 }),
      makeSnapshot({ textLength: 100 }),
      makeSnapshot({ textLength: 100 }),
      makeSnapshot({ textLength: 100 }),
      makeSnapshot({ textLength: 100 })
    ];

    const h = await createHarness({
      onExecute: executeBundleInVm,
      snapshotSeq: snaps
    });
    currentManager = h.manager;
    await h.configStore.updateSafety({ agentSaveScriptsWithoutAsking: true });

    const saved = await h.manager.saveScript({
      name: 'Stateful v1 Script',
      matchRules: ['https://example.com/*'],
      grants: ['GM_getValue', 'GM_setValue', 'GM_deleteValue', 'GM_listValues'],
      js: 'console.log("v1");'
    });
    const rawRow = await h.db.getRecord('scripts', saved.id);
    const liveNonce = String((rawRow as Record<string, unknown>).rpcNonce);

    // Seed persistent v1 gmStorage via live RPC
    const seedDeferred = Promise.withResolvers<unknown>();
    h.manager.handleUserScriptMessage(
      {
        type: 'gm_rpc',
        scriptId: saved.id,
        worldId: saved.worldId,
        nonce: liveNonce,
        method: 'GM_setValue',
        args: ['keepMe', 'precious-v1-data']
      },
      { frameId: 0, url: currentUrl, tab: { id: 10 } as chrome.tabs.Tab },
      res => seedDeferred.resolve(res)
    );
    expect(await seedDeferred.promise).toEqual({ ok: true, value: true });

    const registerSpy = vi.spyOn(h.fakeUS.api, 'register');
    const updateSpy = vi.spyOn(h.fakeUS.api, 'update');

    const registry = new ToolRegistry();
    registry.registerGroup(createScriptToolsGroup({ scriptManager: h.manager }));

    // 1. Crashing script_update that reads keepMe, mutates GM_setValue/GM_deleteValue, then throws
    const ctx1 = await h.makeToolCtx();
    const crashRes = await registry.dispatch(
      {
        id: 'upd-crash-gm',
        name: 'script_update',
        arguments: {
          script_id: saved.id,
          js: 'globalThis.__recordRead(GM_getValue("keepMe", "MISSING")); GM_setValue("pollutedKey", "from-crashing-v2"); GM_deleteValue("keepMe"); throw new Error("v2 boom");',
          confirm_change: true
        }
      },
      ctx1
    );
    expect(crashRes.result.isError).toBe(true);
    expect(crashRes.result.content).toContain('v2 boom');
    expect(observedPreExistingRead).toBe('precious-v1-data');
    expect((await h.manager.getScript(saved.id))?.version).toBe(1);
    expect(registerSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();

    // Persistent IDB gmStorage MUST remain 100% intact!
    const gmAfterCrash = await h.db.getAllByIndex('gmStorage', 'scriptId', saved.id);
    expect(gmAfterCrash.map(r => ({ key: r.key, value: r.value }))).toEqual([{ key: 'keepMe', value: 'precious-v1-data' }]);

    // Verification bundle MUST have used a fresh ephemeral nonce (never the permanent liveNonce)
    const verifyNonce1 = capturedNonces[0] ?? '';
    expect(verifyNonce1.length).toBeGreaterThan(8);
    expect(verifyNonce1).not.toBe(liveNonce);

    // Late RPC using the expired ephemeral verification nonce MUST be rejected!
    const lateVerifyDeferred = Promise.withResolvers<unknown>();
    h.manager.handleUserScriptMessage(
      {
        type: 'gm_rpc',
        scriptId: saved.id,
        worldId: saved.worldId,
        nonce: verifyNonce1,
        method: 'GM_setValue',
        args: ['lateLeak', 'should-fail']
      },
      { frameId: 0, url: currentUrl, tab: { id: 10 } as chrome.tabs.Tab },
      res => lateVerifyDeferred.resolve(res)
    );
    expect((await lateVerifyDeferred.promise) as { ok: boolean }).toMatchObject({ ok: false });

    // 2. Non-crashing layout-refused script_update that writes GM_setValue MUST NOT pollute persistent gmStorage!
    capturedNonces.length = 0;
    const ctx2 = await h.makeToolCtx();
    const layoutRes = await registry.dispatch(
      {
        id: 'upd-layout-gm',
        name: 'script_update',
        arguments: {
          script_id: saved.id,
          js: 'GM_setValue("layoutLeak", "bad-value"); GM_deleteValue("keepMe");',
          confirm_change: false
        }
      },
      ctx2
    );
    expect(layoutRes.result.isError).toBe(true);
    expect(layoutRes.result.content).toContain('confirm_change: true');
    expect(registerSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();

    const gmAfterLayout = await h.db.getAllByIndex('gmStorage', 'scriptId', saved.id);
    expect(gmAfterLayout.map(r => ({ key: r.key, value: r.value }))).toEqual([{ key: 'keepMe', value: 'precious-v1-data' }]);

    const verifyNonce2 = capturedNonces[0] ?? '';
    expect(verifyNonce2.length).toBeGreaterThan(8);
    expect(verifyNonce2).not.toBe(liveNonce);
    expect(verifyNonce2).not.toBe(verifyNonce1);

    // Live tab using the permanent liveNonce MUST still authenticate and read keepMe cleanly!
    const liveReadDeferred = Promise.withResolvers<unknown>();
    h.manager.handleUserScriptMessage(
      {
        type: 'gm_rpc',
        scriptId: saved.id,
        worldId: saved.worldId,
        nonce: liveNonce,
        method: 'GM_getValue',
        args: ['keepMe', null]
      },
      { frameId: 0, url: currentUrl, tab: { id: 99 } as chrome.tabs.Tab },
      res => liveReadDeferred.resolve(res)
    );
    expect(await liveReadDeferred.promise).toEqual({ ok: true, value: 'precious-v1-data' });
  });
});
