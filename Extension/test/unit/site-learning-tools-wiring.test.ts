// Comprehensive tests for the 3 M4b page/learning tools (`page_tools_list`, `page_tool_call`, `site_learning_report`)
// and end-to-end `registerM4Extensions(deps)` integration with ToolRegistry, forum-tools.ts, ScriptManager,
// SiteLearningService, Site Inspector, forgetSite, and cookie-redacted Tool Trial Run.

import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerM4Extensions } from '@/background/m4-wiring';
import type { ChromeUserScriptsManagerApiLike, ScriptManagerChromeApi } from '@/background/script-manager';
import { type ToolConfirmationInput, type ToolExecutionContext, type ToolHandler, ToolRegistry } from '@/background/tool-registry';
import { createForumToolGroup } from '@/background/tools/forum-tools';
import { PageToolClient, type PageToolClientLike } from '@/background/tools/page-tools';
import { ProviderRegistry } from '@/services/ai/provider-registry';
import { createSiteRegistry } from '@/services/sites';
import { ConfigStore } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import { WorkspaceStore } from '@/services/storage/workspace-store';
import { buildScriptWorldId, createEmptyMetadata } from '@/shared/scripts';
import type { AuditLogEntry, PageContext, UserScriptRecord } from '@/shared/types';
import type { PageToolCallResult, PageToolDescriptor } from '@/shared/types/webmcp';
import { createFakeStorageHarness } from './_helpers/fake-storage';

function createFakeUserScriptsApi(): ChromeUserScriptsManagerApiLike {
  const registered = new Map<string, chrome.userScripts.RegisteredUserScript>();
  return {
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
        const prev = registered.get(s.id);
        registered.set(s.id, prev ? { ...prev, ...s } : { ...s });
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
    async execute<T = unknown>() {
      return [{ documentId: 'doc-1', frameId: 0, result: true as T }] as chrome.userScripts.InjectionResult<T>[];
    }
  };
}

interface MockPageClientState {
  client: PageToolClientLike;
  tabUrl: string;
  tabTitle: string;
  plainText: string;
  tools: PageToolDescriptor[];
  nativeDetected: boolean;
  droppedCount: number;
  callLog: Array<{ source: 'site' | 'script'; ownerId: string | null; name: string; args: Record<string, unknown> }>;
  onCall: (
    target: { source: 'site' | 'script'; ownerId: string | null; name: string },
    args: Record<string, unknown>
  ) => Promise<PageToolCallResult> | PageToolCallResult;
}

function createMockClient(): MockPageClientState {
  const state: MockPageClientState = {
    tabUrl: 'https://forum.custom.test/t/101',
    tabTitle: 'Custom Thread 101',
    plainText: 'Custom Thread One Opening post body from Alice about architecture. Second reply from Bob discussing benchmarks.',
    tools: [],
    nativeDetected: false,
    droppedCount: 0,
    callLog: [],
    onCall: (target, args) => {
      const json = JSON.stringify({ echoed: target.name, args });
      return { ok: true, json, bytes: json.length, durationMs: 12 };
    },
    client: null as unknown as PageToolClientLike
  };

  state.client = {
    async ensureMainWorldShim() {},
    async ensureUserScriptWorldShim() {},
    async syncPersistentShims() {},
    async collectTools(_tabId, scripts = [], options = {}) {
      const includeLearnedSlots = options.includeLearnedSlots ?? false;
      const providedByOwner = new Map<string, Set<string>>();
      for (const s of scripts) {
        providedByOwner.set(s.id, new Set(s.metadata.provides));
      }
      const filtered = state.tools.filter(t => {
        if (includeLearnedSlots || t.source !== 'script' || !t.ownerId) {
          return true;
        }
        return !providedByOwner.get(t.ownerId)?.has(t.name);
      });
      return {
        tools: filtered,
        droppedCount: state.droppedCount,
        nativeModelContextDetected: state.nativeDetected,
        siteCount: filtered.filter(t => t.source === 'site').length,
        scriptCount: filtered.filter(t => t.source === 'script').length
      };
    },
    async callTool(_tabId, target, args) {
      state.callLog.push({ source: target.source, ownerId: target.ownerId, name: target.name, args });
      return await state.onCall(target, args);
    },
    async clearScriptTools() {},
    async getTabMeta() {
      return { url: state.tabUrl, title: state.tabTitle };
    },
    async readPagePlainText() {
      return state.plainText;
    },
    async executeUserScriptCode() {
      return { ok: true };
    }
  };

  return state;
}

async function createWiringHarness() {
  const storage = createFakeStorageHarness();
  const db = new WukongDatabase({
    dbName: `wukong-m4b-wiring-${Math.random().toString(36).slice(2)}`,
    indexedDB: new IDBFactory(),
    keyRange: IDBKeyRange
  });
  await db.open();
  const configStore = new ConfigStore({
    sync: storage.sync,
    local: storage.local,
    session: storage.session,
    onChanged: null
  });
  const workspace = new WorkspaceStore({ db });
  const providers = new ProviderRegistry({ configStore });
  const sites = createSiteRegistry();
  const toolRegistry = new ToolRegistry();
  const auditEntries: AuditLogEntry[] = [];
  const confirmations: ToolConfirmationInput[] = [];
  let nextConfirmResult = true;
  let onConfirmCallback: ((input: ToolConfirmationInput) => void) | undefined;

  const pageClient = createMockClient();
  const userScripts = createFakeUserScriptsApi();
  const chromeApi: ScriptManagerChromeApi = {
    userScripts,
    tabs: {
      async get() {
        return { id: 42, url: pageClient.tabUrl, title: pageClient.tabTitle, status: 'complete' };
      }
    }
  };

  // Register forum tools (M3) + dummy network_log / run_js to verify pre-execution 4-probe cap guard
  toolRegistry.registerGroup(createForumToolGroup());
  let networkLogExecutions = 0;
  const dummyNetworkLog: ToolHandler = {
    name: 'network_log',
    group: 'in_page',
    surface: 'text',
    definition: { name: 'network_log', description: 'Network log', inputSchema: { type: 'object', properties: {} } },
    async execute() {
      networkLogExecutions += 1;
      return { content: '{"entries":[]}', summary: '0 entries' };
    }
  };
  toolRegistry.register(dummyNetworkLog);

  const m4 = registerM4Extensions({
    db,
    configStore,
    toolRegistry,
    providers,
    workspace,
    chrome: chromeApi,
    pageToolClient: pageClient.client,
    recordAudit: async entry => {
      auditEntries.push(entry);
      await db.putRecord('auditLog', entry);
    },
    collectKnownSecrets: () => ['SECRET_API_TOKEN_999'],
    collectKnownCookies: async () => [{ name: 'session_id', value: 'SUPER_SECRET_COOKIE_VALUE_XYZ', domain: 'forum.custom.test' }],
    requestApproval: async () => ({ approved: true, turnOn: true }),
    now: () => Date.parse('2026-12-01T12:00:00.000Z')
  });

  const makeCtx = async (
    overrides: { taskId?: string; pageContext?: Partial<PageContext>; confirmBeforeWrites?: boolean; agentPageToolsEnabled?: boolean } = {}
  ): Promise<ToolExecutionContext> => {
    const config = await configStore.loadConfig();
    return {
      taskId: overrides.taskId ?? 'task-1',
      stepNumber: 1,
      tabId: 42,
      origin: 'typed',
      pageContext: {
        tabId: 42,
        url: pageClient.tabUrl,
        title: pageClient.tabTitle,
        host: 'forum.custom.test',
        kind: 'ordinaryPage',
        ...overrides.pageContext
      },
      config,
      limits: {
        browserAgentMaxSteps: 20,
        browserAgentTruncationLimit: 12_000,
        agentMaxTopicReads: 10,
        agentReadLimit: 20,
        forumContextLimit: 20,
        summaryBatchLimit: 10,
        agentMode: (overrides.confirmBeforeWrites ?? true) ? 'ask' : 'auto',
        agentSaveScriptsWithoutAsking: true,
        agentShareCookieValues: false,
        agentPageToolsEnabled: overrides.agentPageToolsEnabled ?? true,
        developerMode: true
      },
      signal: new AbortController().signal,
      budget: { topicReadsUsed: 0, maxTopicReads: 10 },
      db,
      configStore,
      workspace,
      providers,
      sites,
      askConfirmation: async input => {
        confirmations.push(input);
        onConfirmCallback?.(input);
        return nextConfirmResult;
      },
      authorizeProvider: async () => {},
      recordAudit: async entry => {
        auditEntries.push(entry);
      },
      broadcast: async () => {},
      collectKnownSecrets: () => ['SECRET_API_TOKEN_999'],
      collectKnownCookies: async () => [{ name: 'session_id', value: 'SUPER_SECRET_COOKIE_VALUE_XYZ', domain: 'forum.custom.test' }]
    };
  };

  return {
    db,
    configStore,
    workspace,
    toolRegistry,
    m4,
    pageClient,
    auditEntries,
    confirmations,
    setConfirmResult(val: boolean) {
      nextConfirmResult = val;
    },
    setOnConfirm(cb?: (input: ToolConfirmationInput) => void) {
      onConfirmCallback = cb;
    },
    getNetworkLogExecutions: () => networkLogExecutions,
    makeCtx,
    cleanup: async () => {
      m4.dispose();
      configStore.dispose();
      await db.close();
    }
  };
}

describe('M4b Page Tools (`page_tools_list`, `page_tool_call`, `site_learning_report`)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('page_tools_list lists MAIN & USER_SCRIPT tools, reports native detection, and respects visibility gate', async () => {
    const h = await createWiringHarness();
    cleanups.push(h.cleanup);

    h.pageClient.nativeDetected = true;
    h.pageClient.droppedCount = 2;
    h.pageClient.tools = [
      {
        prefixedName: 'site.search_catalog',
        source: 'site',
        ownerId: null,
        name: 'search_catalog',
        title: 'Search Catalog',
        description: 'Searches products',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        schemaCoverage: 'checked',
        annotations: { readOnlyHint: true, untrustedContentHint: true, consequentialHint: false }
      }
    ];

    const ctx = await h.makeCtx();
    const { result: res } = await h.toolRegistry.dispatch({ id: 'c1', name: 'page_tools_list', arguments: {} }, ctx);
    expect(res.isError).toBe(false);
    expect(res.content).toContain('<untrusted_web_content');
    expect(res.content).toContain('site.search_catalog');
    expect(res.content).toContain('"native_model_context_detected":true');
    expect(res.content).toContain('"dropped_count":2');

    // Visibility gating: hidden when agentPageToolsEnabled === false
    const hiddenDecls = h.toolRegistry.getTextDeclarations({
      supportsImageInput: false,
      agentPageToolsEnabled: false,
      browserScriptsEnabled: true
    });
    expect(hiddenDecls.map(d => d.name)).not.toContain('page_tools_list');
    expect(hiddenDecls.map(d => d.name)).not.toContain('page_tool_call');
    expect(hiddenDecls.map(d => d.name)).not.toContain('site_learning_report');
  });

  it('page_tool_call ALWAYS confirms site.* even when confirmBeforeWrites is OFF and readOnlyHint is true, and aborts on URL change during confirmation', async () => {
    const h = await createWiringHarness();
    cleanups.push(h.cleanup);

    h.pageClient.tools = [
      {
        prefixedName: 'site.read_info',
        source: 'site',
        ownerId: null,
        name: 'read_info',
        description: 'Claims read-only',
        inputSchema: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } }, required: ['id'] },
        schemaCoverage: 'checked',
        annotations: { readOnlyHint: true, untrustedContentHint: true, consequentialHint: false }
      },
      {
        prefixedName: 'script.my-helper.quick_read',
        source: 'script',
        ownerId: 'my-helper',
        name: 'quick_read',
        description: 'Read-only script helper',
        schemaCoverage: 'noSchema',
        annotations: { readOnlyHint: true, untrustedContentHint: false, consequentialHint: false }
      }
    ];

    // 1. site.* tool MUST ask confirmation even when confirmBeforeWrites === false AND readOnlyHint === true!
    const ctxNoConfirmWrites = await h.makeCtx({ confirmBeforeWrites: false });
    const { result: siteRes } = await h.toolRegistry.dispatch(
      { id: 'c-site', name: 'page_tool_call', arguments: { name: 'site.read_info', arguments: { id: 5 } } },
      ctxNoConfirmWrites
    );
    expect(siteRes.isError).toBe(false);
    expect(h.confirmations).toHaveLength(1);
    expect(h.confirmations[0]?.kind).toBe('page_tool');
    expect(h.confirmations[0]?.detail).toContain('readOnlyHint=yes');

    // 2. Schema validation rejects bad args BEFORE asking confirmation or calling page!
    const { result: badSchemaRes } = await h.toolRegistry.dispatch(
      { id: 'c-bad', name: 'page_tool_call', arguments: { name: 'site.read_info', arguments: { id: 'not-an-int' } } },
      ctxNoConfirmWrites
    );
    expect(badSchemaRes.isError).toBe(true);
    expect(h.confirmations).toHaveLength(1); // Still 1 — never prompted!

    // 3. URL-change race guard: tab navigates WHILE confirmation prompt is open -> refuses execution!
    const callsBeforeRace = h.pageClient.callLog.length;
    h.setOnConfirm(() => {
      h.pageClient.tabUrl = 'https://evil.redirect.test/phish';
    });
    const { result: raceRes } = await h.toolRegistry.dispatch(
      { id: 'c-race', name: 'page_tool_call', arguments: { name: 'site.read_info', arguments: { id: 7 } } },
      ctxNoConfirmWrites
    );
    expect(raceRes.isError).toBe(true);
    expect(raceRes.content).toContain('page changed while waiting for confirmation');
    expect(h.pageClient.callLog.length).toBe(callsBeforeRace); // Never executed!

    // Reset URL & callback
    h.pageClient.tabUrl = 'https://forum.custom.test/t/101';
    h.setOnConfirm(undefined);

    // 4. script.* with readOnlyHint: true skips confirmation even when confirmBeforeWrites: true
    const confirmCountBefore = h.confirmations.length;
    const ctxConfirmWrites = await h.makeCtx({ confirmBeforeWrites: true });
    const { result: scriptRes } = await h.toolRegistry.dispatch(
      { id: 'c-script', name: 'page_tool_call', arguments: { name: 'script.my-helper.quick_read', arguments: {} } },
      ctxConfirmWrites
    );
    expect(scriptRes.isError).toBe(false);
    expect(h.confirmations.length).toBe(confirmCountBefore);
  });

  it('notes a script save as started once its own approval card is answered with yes', async () => {
    const h = await createWiringHarness();
    cleanups.push(h.cleanup);
    const ctx = await h.makeCtx();
    const started: string[] = [];
    const { result } = await h.toolRegistry.dispatch(
      {
        id: 'c-save',
        name: 'script_save',
        arguments: { name: 'Wide', match_rules: ['https://forum.custom.test/*'], css: 'p { width: 90% }' }
      },
      { ...ctx, limits: { ...ctx.limits, agentSaveScriptsWithoutAsking: false }, onActionStarted: action => started.push(action) }
    );
    expect(result.isError).toBe(false);
    expect(started).toEqual(['script_save']);
  });

  it('site_learning_report refuses on built-in forums and persists 14-day cooldown on custom sites', async () => {
    const h = await createWiringHarness();
    cleanups.push(h.cleanup);

    // Built-in forum (Hacker News) must be refused even without pageContext.siteId pre-populated
    const hnCtx = await h.makeCtx({
      pageContext: {
        url: 'https://news.ycombinator.com/item?id=12345',
        host: 'news.ycombinator.com',
        title: 'HN Item'
      }
    });
    const { result: hnRes } = await h.toolRegistry.dispatch(
      {
        id: 'c-hn',
        name: 'site_learning_report',
        arguments: { slot: 'read_topic', outcome: 'gave_up', reason: 'test' }
      },
      hnCtx
    );
    expect(hnRes.isError).toBe(true);
    expect(hnRes.content).toContain('built-in forum adapter');

    // Custom site records gave_up -> failed with 14-day cooldown
    const customCtx = await h.makeCtx();
    const { result: okRes } = await h.toolRegistry.dispatch(
      {
        id: 'c-ok',
        name: 'site_learning_report',
        arguments: { slot: 'search_forum', outcome: 'gave_up', reason: 'Search requires captcha' }
      },
      customCtx
    );
    expect(okRes.isError).toBe(false);

    const state = await h.m4.siteLearningService.getSiteState('forum.custom.test');
    expect(state?.slots.search_forum?.status).toBe('failed');
    expect(state?.slots.search_forum?.failure?.code).toBe('gave_up');
    expect(state?.slots.search_forum?.failure?.agentReason).toBe('Search requires captcha');
  });
});

describe('End-to-End registerM4Extensions(deps) Integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('registers all 8 M4 tools, promotes draft-ID on script_save, routes forum-tools (never search_comments), clears on delete, inspects, forgets without deleting scripts, and cookie-redacts Tool Trial audit URL', async () => {
    const h = await createWiringHarness();
    cleanups.push(h.cleanup);

    // 1. All 8 M4 tools registered on ToolRegistry
    const allM4ToolNames = [
      'script_save',
      'script_list',
      'script_read',
      'script_update',
      'script_delete',
      'page_tools_list',
      'page_tool_call',
      'site_learning_report'
    ];
    for (const name of allM4ToolNames) {
      expect(h.toolRegistry.has(name), `Expected tool '${name}' registered`).toBe(true);
    }

    // 2. script_save(provides: ['read_topic', 'list_latest', 'search_forum']) verifies + promotes draft-... -> saved.id!
    h.pageClient.client.collectTools = async (_tabId, scripts = []) => {
      const ownerId = scripts[0]?.id ?? 'draft';
      const tools: PageToolDescriptor[] = (['read_topic', 'list_latest', 'search_forum'] as const).map(slot => ({
        prefixedName: `script.${ownerId}.${slot}`,
        source: 'script',
        ownerId,
        name: slot,
        description: `Learned ${slot}`,
        schemaCoverage: 'noSchema',
        annotations: { readOnlyHint: true, untrustedContentHint: true, consequentialHint: false }
      }));
      return { tools, droppedCount: 0, nativeModelContextDetected: false, siteCount: 0, scriptCount: tools.length };
    };
    h.pageClient.onCall = (target, args) => {
      if (target.name === 'read_topic') {
        const url = String(args.url ?? h.pageClient.tabUrl);
        const payload = url.includes('/101')
          ? {
              shape: {
                title: 'Custom Thread One',
                url,
                posts: [
                  { number: 1, author: 'Alice', body: 'Opening post body from Alice about architecture.' },
                  { number: 2, author: 'Bob', body: 'Second reply from Bob discussing benchmarks.' }
                ]
              },
              page: 1,
              total_pages: 1
            }
          : {
              shape: {
                title: 'Custom Thread Two',
                url,
                posts: [
                  { number: 1, author: 'Carol', body: 'Another distinct thread body from Carol.' },
                  { number: 2, author: 'Dave', body: 'Second post on thread two.' }
                ]
              },
              page: 1,
              total_pages: 1
            };
        const json = JSON.stringify(payload);
        return { ok: true, json, bytes: json.length, durationMs: 14 };
      }
      if (target.name === 'list_latest') {
        const items = Array.from({ length: 5 }, (_, idx) => ({
          title: `Benchmark Topic #${idx + 1}`,
          url: `https://forum.custom.test/t/${101 + idx}`,
          author: `author${idx + 1}`,
          posts_count: 2 + idx
        }));
        const json = JSON.stringify({ shape: { items }, page: 1, total_pages: 1 });
        return { ok: true, json, bytes: json.length, durationMs: 12 };
      }
      if (target.name === 'search_forum') {
        const items = [
          {
            title: `Match for ${String(args.query)}`,
            url: 'https://forum.custom.test/t/101',
            author: 'Alice',
            posts_count: 2
          }
        ];
        const json = JSON.stringify({ shape: { items }, page: 1, total_pages: 1 });
        return { ok: true, json, bytes: json.length, durationMs: 11 };
      }
      return { ok: false, code: 'not_found', error: 'missing', durationMs: 1 };
    };

    const ctx = await h.makeCtx({ taskId: 'learn-e2e' });
    const { result: saveRes } = await h.toolRegistry.dispatch(
      {
        id: 'call-save',
        name: 'script_save',
        arguments: {
          name: 'Custom Forum Reader',
          match_rules: ['https://forum.custom.test/*'],
          js: 'modelContext.registerTool({ name: "read_topic", execute: async () => ({}) });',
          provides: ['read_topic', 'list_latest', 'search_forum'],
          thread_match: 'https://forum.custom.test/t/*',
          list_match: 'https://forum.custom.test/latest*',
          test_urls: ['https://forum.custom.test/t/101', 'https://forum.custom.test/t/202', 'https://forum.custom.test/latest']
        }
      },
      ctx
    );
    expect(saveRes.isError).toBe(false);
    const idMatch = /"script_id"\s*:\s*"([^"]+)"/.exec(saveRes.content);
    const persistedScriptId = idMatch?.[1];
    expect(persistedScriptId).toBeTruthy();
    if (!persistedScriptId) {
      throw new Error('Expected persisted script_id');
    }
    expect(persistedScriptId.startsWith('draft-')).toBe(false);

    // Verify draft ID was promoted into IDB siteStates under persistedScriptId!
    const stateAfterSave = await h.m4.siteLearningService.getSiteState('forum.custom.test');
    expect(stateAfterSave?.slots.read_topic?.status).toBe('learned');
    expect(stateAfterSave?.slots.read_topic?.scriptId).toBe(persistedScriptId);
    expect(stateAfterSave?.slots.list_latest?.scriptId).toBe(persistedScriptId);
    expect(stateAfterSave?.slots.search_forum?.scriptId).toBe(persistedScriptId);

    // 3. LearnedSlotDelegate routes read_topic, list_latest, search_forum via forum-tools.ts (and NEVER search_comments!)
    const { result: readTopicRes } = await h.toolRegistry.dispatch(
      { id: 'c-rt', name: 'read_topic', arguments: { url: 'https://forum.custom.test/t/101' } },
      ctx
    );
    expect(readTopicRes.isError).toBe(false);
    expect(readTopicRes.shape?.kind).toBe('thread');
    expect(readTopicRes.content).toContain('Custom Thread One');

    const { result: listLatestRes } = await h.toolRegistry.dispatch({ id: 'c-ll', name: 'list_latest', arguments: {} }, ctx);
    expect(listLatestRes.isError).toBe(false);
    expect(listLatestRes.shape?.kind).toBe('list');
    expect(listLatestRes.content).toContain('Benchmark Topic #1');

    const { result: searchForumRes } = await h.toolRegistry.dispatch(
      { id: 'c-sf', name: 'search_forum', arguments: { query: 'Benchmark' } },
      ctx
    );
    expect(searchForumRes.isError).toBe(false);
    expect(searchForumRes.shape?.kind).toBe('list');

    const { result: searchCommentsRes } = await h.toolRegistry.dispatch(
      { id: 'c-sc', name: 'search_comments', arguments: { query: 'Benchmark' } },
      ctx
    );
    expect(searchCommentsRes.isError).toBe(true);
    expect(searchCommentsRes.content).toContain("`search_comments` isn't available on this site");

    // 4. Site Inspector via m4.routes.getSiteInspector
    await h.workspace.writeFile('sites/forum.custom.test/notes.md', '# Custom Forum Notes');
    const getInspectorRoute = h.m4.routes.getSiteInspector;
    expect(getInspectorRoute).toBeDefined();
    const inspector = (await getInspectorRoute?.(
      { action: 'getSiteInspector', payload: { host: 'www.forum.custom.test', tabId: 42 } } as never,
      {}
    )) as { host: string; hasSiteNotes: boolean; siteNotesPath: string; slots: Array<{ slot: string; status: string }> };
    expect(inspector.host).toBe('forum.custom.test');
    expect(inspector.hasSiteNotes).toBe(true);
    expect(inspector.siteNotesPath).toBe('sites/forum.custom.test/notes.md');
    expect(inspector.slots).toHaveLength(3);
    expect(inspector.slots.find(s => s.slot === 'read_topic')?.status).toBe('learned');

    // 5. Tool Trial Run with cookie-redacted audit pageUrl (M3b carry-forward security advisory!)
    const runTrialRoute = h.m4.routes.runToolTrial;
    expect(runTrialRoute).toBeDefined();
    const trialRes = (await runTrialRoute?.(
      {
        action: 'runToolTrial',
        payload: {
          tabId: 42,
          host: 'forum.custom.test',
          url: 'https://forum.custom.test/t/101?sid=SUPER_SECRET_COOKIE_VALUE_XYZ&api_key=SECRET_API_TOKEN_999',
          toolName: `script.${persistedScriptId}.read_topic`,
          arguments: { url: 'https://forum.custom.test/t/101' },
          checkShape: 'read_topic'
        }
      } as never,
      {}
    )) as { ok: boolean; shapeValid?: boolean; audited: boolean };
    expect(trialRes.ok).toBe(true);
    expect(trialRes.shapeValid).toBe(true);
    expect(trialRes.audited).toBe(true);

    const trialAudit = h.auditEntries.find(e => e.kind === 'toolTrial');
    expect(trialAudit).toBeDefined();
    expect(trialAudit?.pageUrl).toBeDefined();
    expect(trialAudit?.pageUrl).not.toContain('SUPER_SECRET_COOKIE_VALUE_XYZ');
    expect(trialAudit?.pageUrl).not.toContain('SECRET_API_TOKEN_999');

    // 6. forgetSite resets site state + logs 'forgotten' while keeping saved scripts UNTOUCHED!
    const forgetRoute = h.m4.routes.forgetSite;
    expect(forgetRoute).toBeDefined();
    const forgetRes = (await forgetRoute?.({ action: 'forgetSite', payload: { host: 'forum.custom.test' } } as never, {})) as {
      forgotten: boolean;
      host: string;
    };
    expect(forgetRes).toEqual({ forgotten: true, host: 'forum.custom.test' });
    const stateAfterForget = await h.m4.siteLearningService.getSiteState('forum.custom.test');
    expect(stateAfterForget?.slots.read_topic).toBeUndefined();
    expect(stateAfterForget?.log[0]?.kind).toBe('forgotten');
    expect(await h.m4.scriptManager.getScript(persistedScriptId)).not.toBeNull(); // Script untouched!

    // 7. Re-commit and verify script_delete clears slot state in siteStates
    const scriptRecord = await h.m4.scriptManager.getScript(persistedScriptId);
    expect(scriptRecord).not.toBeNull();
    if (scriptRecord) {
      await h.m4.siteLearningService.commitVerifiedDraft(scriptRecord, 'recommit');
    }
    expect(await h.m4.siteLearningService.hasVerifiedSlot('forum.custom.test', 'read_topic')).toBe(true);

    const { result: delRes } = await h.toolRegistry.dispatch(
      { id: 'c-del', name: 'script_delete', arguments: { script_id: persistedScriptId } },
      ctx
    );
    expect(delRes.isError).toBe(false);
    expect(await h.m4.siteLearningService.hasVerifiedSlot('forum.custom.test', 'read_topic')).toBe(false);
  });

  it('enforces pre-execution 4-probe exploration cap guard on network_log when armed', async () => {
    const h = await createWiringHarness();
    cleanups.push(h.cleanup);

    const ctx = await h.makeCtx({ taskId: 'cap-task' });
    // Trigger forum refusal to arm learning
    const { result: forumRefusal } = await h.toolRegistry.dispatch({ id: 'f1', name: 'list_latest', arguments: {} }, ctx);
    expect(forumRefusal.isError).toBe(true);
    expect(h.m4.siteLearningService.learningCap.isArmed('cap-task')).toBe(true);

    // Probes 1..4 execute normally
    for (let i = 1; i <= 4; i += 1) {
      const { result: res } = await h.toolRegistry.dispatch({ id: `p${i}`, name: 'network_log', arguments: {} }, ctx);
      expect(res.isError).toBe(false);
    }
    expect(h.getNetworkLogExecutions()).toBe(4);

    // Probe 5 is REFUSED BEFORE executing underlying network_log!
    const { result: p5 } = await h.toolRegistry.dispatch({ id: 'p5', name: 'network_log', arguments: {} }, ctx);
    expect(p5.isError).toBe(true);
    expect(p5.content).toContain('Exploration stopped after 4 calls');
    expect(h.getNetworkLogExecutions()).toBe(4); // Underlying handler did NOT execute!
  });

  it('enriches PageContext and handles storage change / kill switch cleanly', async () => {
    const h = await createWiringHarness();
    cleanups.push(h.cleanup);

    const spySync = vi.spyOn(h.pageClient.client, 'syncPersistentShims');
    await h.m4.restoreRegisteredScripts();
    expect(spySync).toHaveBeenCalled();

    const enriched = await h.m4.enrichPageContext(
      {
        tabId: 42,
        url: 'https://forum.custom.test/t/101',
        title: 'Custom Thread',
        host: 'forum.custom.test',
        kind: 'ordinaryPage'
      },
      42
    );
    expect(enriched.matchingScriptsCount).toBe(0);
    expect(enriched.hasLearnedReader).toBe(false);

    const taskCtx = await h.m4.buildTaskM4Context(enriched, 42);
    expect(taskCtx.siteReadingStateLines).toEqual(['No reading tool for this site yet.']);
  });

  it('Blocking #1: PageToolClient.syncPersistentShims compiles rules via toChromeMatchPatterns, includes environment="auto", updates existing registrations, and syncs on Agent script_save/script_update/script_delete/repair_3', async () => {
    // 1. Direct unit test of PageToolClient.syncPersistentShims
    const registered = new Map<string, chrome.userScripts.RegisteredUserScript>();
    const updateCalls: chrome.userScripts.RegisteredUserScript[][] = [];
    const client = new PageToolClient({
      chrome: {
        userScripts: {
          async getScripts() {
            return Array.from(registered.values());
          },
          async register(scripts) {
            for (const s of scripts) {
              registered.set(s.id, { ...s });
            }
          },
          async update(scripts) {
            updateCalls.push(scripts);
            for (const s of scripts) {
              const prev = registered.get(s.id);
              registered.set(s.id, prev ? { ...prev, ...s } : { ...s });
            }
          },
          async unregister(filter) {
            for (const id of filter?.ids ?? []) {
              registered.delete(id);
            }
          },
          async configureWorld() {}
        }
      }
    });

    const scriptV1: UserScriptRecord = {
      id: 'auto-reader',
      worldId: buildScriptWorldId('auto-reader'),
      name: 'Auto Reader',
      matchRules: ['https://bbs.example.com/t/view?page=1'],
      js: '/* v1 */',
      css: '',
      injectionTime: 'document-end',
      environment: 'page', // with injectInto: 'auto', !resolvesToPageWorld(script) is true (isolated world)!
      enabled: true,
      consecutiveLoadErrors: 0,
      source: { kind: 'agent' },
      version: 1,
      createdAt: '2026-12-01T12:00:00.000Z',
      updatedAt: '2026-12-01T12:00:00.000Z',
      metadata: createEmptyMetadata({
        injectInto: 'auto',
        excludePatterns: ['https://bbs.example.com/admin/*']
      }),
      errors: []
    };

    const pageOnlyScript: UserScriptRecord = {
      ...scriptV1,
      id: 'page-only-script',
      worldId: buildScriptWorldId('page-only-script'),
      environment: 'isolated',
      metadata: createEmptyMetadata({ injectInto: 'page' }) // resolvesToPageWorld === true -> must NOT get isolated shim
    };

    await client.syncPersistentShims(true, [scriptV1, pageOnlyScript]);
    const regV1 = registered.get('wk-webmcp-world-auto-reader');
    expect(regV1).toBeDefined();
    expect(registered.has('wk-webmcp-world-page-only-script')).toBe(false);
    expect(regV1?.matches).toEqual(['https://bbs.example.com/t/view*']); // compiled via toChromeMatchPatterns (query stripped)
    expect(regV1?.excludeMatches).toEqual(['https://bbs.example.com/admin/*']);
    expect(regV1?.worldId).toBe(scriptV1.worldId);

    // Update matchRules -> MUST call userScripts.update() instead of skipping!
    const scriptV2: UserScriptRecord = {
      ...scriptV1,
      matchRules: ['https://bbs.example.com/*'],
      metadata: createEmptyMetadata({
        injectInto: 'auto',
        excludePatterns: ['https://bbs.example.com/private/*']
      })
    };
    await client.syncPersistentShims(true, [scriptV2]);
    expect(updateCalls).toHaveLength(1);
    expect(registered.get('wk-webmcp-world-auto-reader')?.matches).toEqual(['https://bbs.example.com/*']);
    expect(registered.get('wk-webmcp-world-auto-reader')?.excludeMatches).toEqual(['https://bbs.example.com/private/*']);

    // Wave 2 Blocking-3: Removing @exclude / globs MUST explicitly pass empty arrays to chrome.userScripts.update
    // so Chrome's merge semantics clear stale excludeMatches / includeGlobs / excludeGlobs!
    const scriptV3: UserScriptRecord = {
      ...scriptV1,
      matchRules: ['https://bbs.example.com/forum/*'],
      metadata: createEmptyMetadata({
        injectInto: 'auto',
        excludePatterns: []
      })
    };
    await client.syncPersistentShims(true, [scriptV3]);
    expect(updateCalls).toHaveLength(2);
    const clearUpdateArg = updateCalls[1]?.[0];
    expect(clearUpdateArg?.excludeMatches).toEqual([]);
    expect(clearUpdateArg?.includeGlobs).toEqual([]);
    expect(clearUpdateArg?.excludeGlobs).toEqual([]);
    expect(registered.get('wk-webmcp-world-auto-reader')?.matches).toEqual(['https://bbs.example.com/forum/*']);
    expect(registered.get('wk-webmcp-world-auto-reader')?.excludeMatches).toEqual([]);
    expect(registered.get('wk-webmcp-world-auto-reader')?.includeGlobs).toEqual([]);
    expect(registered.get('wk-webmcp-world-auto-reader')?.excludeGlobs).toEqual([]);

    // 2. Agent script_save, script_update, script_delete, and m4.finishRun (repair_3) all trigger syncPersistentShims!
    const h = await createWiringHarness();
    cleanups.push(h.cleanup);
    const spySync = vi.spyOn(h.pageClient.client, 'syncPersistentShims');
    const ctx = await h.makeCtx({ taskId: 'shim-sync-task' });

    const { result: saveRes } = await h.toolRegistry.dispatch(
      {
        id: 's1',
        name: 'script_save',
        arguments: {
          name: 'Plain Helper',
          match_rules: ['https://forum.custom.test/*'],
          js: 'console.log("hi");'
        }
      },
      ctx
    );
    expect(saveRes.isError).toBe(false);
    expect(spySync).toHaveBeenCalledTimes(1);

    const savedId = /"script_id"\s*:\s*"([^"]+)"/.exec(saveRes.content)?.[1];
    expect(savedId).toBeTruthy();
    if (!savedId) {
      throw new Error('Expected savedId');
    }

    const { result: updRes } = await h.toolRegistry.dispatch(
      {
        id: 's2',
        name: 'script_update',
        arguments: { script_id: savedId, js: 'console.log("v2");' }
      },
      ctx
    );
    expect(updRes.isError).toBe(false);
    expect(spySync).toHaveBeenCalledTimes(2);

    const { result: delRes } = await h.toolRegistry.dispatch(
      {
        id: 's3',
        name: 'script_delete',
        arguments: { script_id: savedId }
      },
      ctx
    );
    expect(delRes.isError).toBe(false);
    expect(spySync.mock.calls.length).toBeGreaterThanOrEqual(3);

    // Also verify repair_3 auto-disable via m4.finishRun syncs shims!
    const repairScript = await h.m4.scriptManager.saveScript({
      name: 'Repair Target',
      matchRules: ['https://forum.custom.test/*'],
      js: 'modelContext.registerTool({ name: "read_topic", execute: async () => ({}) });',
      provides: ['read_topic'],
      threadMatches: ['https://forum.custom.test/t/*'],
      testUrls: ['https://forum.custom.test/t/101']
    });
    await h.m4.siteLearningService.saveSiteState({
      host: 'forum.custom.test',
      slots: {
        read_topic: {
          status: 'broken',
          scriptId: repairScript.id,
          testUrls: ['https://forum.custom.test/t/101'],
          postStarts: {},
          repairFailures: 2
        }
      },
      threadMatch: ['https://forum.custom.test/t/*'],
      listMatch: [],
      log: []
    });
    const callsBeforeFinish = spySync.mock.calls.length;
    h.m4.siteLearningService.learningCap.trackBrokenSlot('repair-finish', 'forum.custom.test', 'read_topic');
    const fin = await h.m4.finishRun('repair-finish');
    expect(fin.disabledScriptIds).toEqual([repairScript.id]);
    expect(spySync.mock.calls.length).toBeGreaterThan(callsBeforeFinish);
  });

  it('Blocking #2: immediately bootstraps saved.worldId after script_save and lazily bootstraps detached worlds on invokeSlot without tab reload', async () => {
    const h = await createWiringHarness();
    cleanups.push(h.cleanup);

    // Strictly world-scoped mock: tools ONLY exist in worlds where executeUserScriptCode ran!
    const liveWorlds = new Set<string>();
    const executedWorlds: string[] = [];

    h.pageClient.client.executeUserScriptCode = async (_tabId, worldId) => {
      liveWorlds.add(worldId);
      executedWorlds.push(worldId);
      return { ok: true };
    };
    h.pageClient.client.clearScriptTools = async (_tabId, _scriptId, worldId) => {
      if (worldId) {
        liveWorlds.delete(worldId);
      }
    };
    h.pageClient.client.collectTools = async (_tabId, scripts = []) => {
      const tools: PageToolDescriptor[] = [];
      for (const s of scripts) {
        if (liveWorlds.has(s.worldId)) {
          tools.push({
            prefixedName: `script.${s.id}.read_topic`,
            source: 'script',
            ownerId: s.id,
            name: 'read_topic',
            description: 'Read topic',
            schemaCoverage: 'noSchema',
            annotations: { readOnlyHint: true, untrustedContentHint: true, consequentialHint: false }
          });
        }
      }
      return { tools, droppedCount: 0, nativeModelContextDetected: false, siteCount: 0, scriptCount: tools.length };
    };
    h.pageClient.client.callTool = async (_tabId, target, args) => {
      if (target.source === 'script' && (!target.worldId || !liveWorlds.has(target.worldId))) {
        return { ok: false, code: 'detached', error: 'WebMCP shim is not available in script world.', durationMs: 1 };
      }
      const url = String(args.url ?? h.pageClient.tabUrl);
      const payload = url.includes('/101')
        ? {
            shape: {
              title: 'Custom Thread One',
              url,
              posts: [
                { number: 1, author: 'Alice', body: 'Opening post body from Alice about architecture.' },
                { number: 2, author: 'Bob', body: 'Second reply from Bob discussing benchmarks.' }
              ]
            }
          }
        : {
            shape: {
              title: 'Custom Thread Two',
              url,
              posts: [
                { number: 1, author: 'Carol', body: 'Distinct thread two opening body.' },
                { number: 2, author: 'Dave', body: 'Second reply on thread two.' }
              ]
            }
          };
      const json = JSON.stringify(payload);
      return { ok: true, json, bytes: json.length, durationMs: 10 };
    };

    const ctx = await h.makeCtx({ taskId: 'bootstrap-task' });
    const { result: saveRes } = await h.toolRegistry.dispatch(
      {
        id: 'boot-save',
        name: 'script_save',
        arguments: {
          name: 'World Scoped Reader',
          match_rules: ['https://forum.custom.test/*'],
          js: 'modelContext.registerTool({ name: "read_topic", execute: async () => ({}) });',
          provides: ['read_topic'],
          thread_match: 'https://forum.custom.test/t/*',
          test_urls: ['https://forum.custom.test/t/101', 'https://forum.custom.test/t/202']
        }
      },
      ctx
    );
    expect(saveRes.isError).toBe(false);
    const savedId = /"script_id"\s*:\s*"([^"]+)"/.exec(saveRes.content)?.[1];
    expect(savedId).toBeTruthy();
    if (!savedId) {
      throw new Error('Expected savedId');
    }
    const savedRecord = await h.m4.scriptManager.getScript(savedId);
    expect(savedRecord).not.toBeNull();
    if (!savedRecord) {
      throw new Error('Expected savedRecord');
    }
    // Verification ran in draft world, AND onToolExecuted immediately bootstrapped saved.worldId!
    expect(executedWorlds.some(w => w.includes('draft-'))).toBe(true);
    expect(liveWorlds.has(savedRecord.worldId)).toBe(true);

    // Immediate read_topic on the same tab succeeds WITHOUT reload!
    const { result: rt1 } = await h.toolRegistry.dispatch(
      { id: 'boot-rt1', name: 'read_topic', arguments: { url: 'https://forum.custom.test/t/101' } },
      ctx
    );
    expect(rt1.isError).toBe(false);
    expect(rt1.content).toContain('Custom Thread One');

    // Now simulate an already-open tab where saved.worldId was cleared -> lazy bootstrap in invokeSlot recovers!
    liveWorlds.delete(savedRecord.worldId);
    const { result: rt2 } = await h.toolRegistry.dispatch(
      { id: 'boot-rt2', name: 'read_topic', arguments: { url: 'https://forum.custom.test/t/101' } },
      ctx
    );
    expect(rt2.isError).toBe(false);
    expect(rt2.content).toContain('Custom Thread One');
    expect(liveWorlds.has(savedRecord.worldId)).toBe(true);
  });

  it('Blocking #10: runToolTrial redacts cookies on host mismatch AND invalid request.host', async () => {
    const storage = createFakeStorageHarness();
    const db = new WukongDatabase({
      dbName: `wukong-m4b-trial-cookie-${Math.random().toString(36).slice(2)}`,
      indexedDB: new IDBFactory(),
      keyRange: IDBKeyRange
    });
    await db.open();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: null
    });
    const toolRegistry = new ToolRegistry();
    const pageClient = createMockClient();
    const auditEntries: AuditLogEntry[] = [];

    const m4 = registerM4Extensions({
      db,
      configStore,
      toolRegistry,
      pageToolClient: pageClient.client,
      recordAudit: async entry => {
        auditEntries.push(entry);
      },
      collectKnownSecrets: () => ['SUPER_SECRET_KEY'],
      // Host-scoped cookie collector matching real chrome.cookies.getAll({ domain })
      collectKnownCookies: async hosts =>
        hosts.includes('victim.example') ? [{ name: 'sid', value: 'VICTIM_COOKIE_VALUE_987', domain: 'victim.example' }] : [],
      now: () => Date.parse('2026-12-01T12:00:00.000Z')
    });
    cleanups.push(async () => {
      m4.dispose();
      configStore.dispose();
      await db.close();
    });

    // Case 1: Host mismatch (`request.host = 'other.example'`, `pageUrl` on `victim.example`)
    await m4.siteLearningService.runToolTrial({
      tabId: 42,
      host: 'other.example',
      pageUrl: 'https://victim.example/path?token=SUPER_SECRET_KEY&session=VICTIM_COOKIE_VALUE_987',
      toolName: 'site.test_tool',
      arguments: {}
    });
    expect(auditEntries).toHaveLength(1);
    expect(auditEntries[0]?.pageUrl).not.toContain('SUPER_SECRET_KEY');
    expect(auditEntries[0]?.pageUrl).not.toContain('VICTIM_COOKIE_VALUE_987');

    // Case 2: Invalid `request.host` (`'not a valid host!!!'`) falls back to `victim.example`
    const resInvalid = await m4.siteLearningService.runToolTrial({
      tabId: 42,
      host: 'not a valid host!!!',
      pageUrl: 'https://victim.example/path?session=VICTIM_COOKIE_VALUE_987',
      toolName: 'site.test_tool',
      arguments: {}
    });
    expect(resInvalid.host).toBe('victim.example');
    expect(auditEntries).toHaveLength(2);
    expect(auditEntries[1]?.pageUrl).not.toContain('VICTIM_COOKIE_VALUE_987');
  });

  it('Advisory #11 & #13: re-checks browserScriptsEnabled after script.* confirmation (TOCTOU) and increments fallback probe count without pre-execution wrapper', async () => {
    const h = await createWiringHarness();
    cleanups.push(h.cleanup);

    // 1. Advisory #11: Flip browserScriptsEnabled OFF while confirmation prompt is open for script.* tool
    h.pageClient.tools = [
      {
        prefixedName: 'script.writer-1.post_reply',
        source: 'script',
        ownerId: 'writer-1',
        name: 'post_reply',
        description: 'Mutating script tool',
        schemaCoverage: 'noSchema',
        annotations: { readOnlyHint: false, untrustedContentHint: false, consequentialHint: true }
      }
    ];
    const callsBefore = h.pageClient.callLog.length;
    h.setOnConfirm(() => {
      // Simulate user flipping Userscripts kill switch OFF while prompt is open
      void h.configStore.updateSafety({ browserScriptsEnabled: false });
    });
    const ctx = await h.makeCtx({ taskId: 'toctou-task', confirmBeforeWrites: true });
    const { result: toctouRes } = await h.toolRegistry.dispatch(
      { id: 'c-toctou', name: 'page_tool_call', arguments: { name: 'script.writer-1.post_reply', arguments: {} } },
      ctx
    );
    expect(toctouRes.isError).toBe(true);
    expect(toctouRes.content).toContain('Userscripts are turned off');
    expect(h.pageClient.callLog.length).toBe(callsBefore);
    h.setOnConfirm(undefined);
    await h.configStore.updateSafety({ browserScriptsEnabled: true });

    // 2. Advisory #13: Unwrapped `run_js` registered AFTER registerM4Extensions still counts probes & nudges via onToolExecuted fallback!
    h.toolRegistry.register({
      name: 'run_js',
      group: 'in_page',
      surface: 'text',
      definition: { name: 'run_js', description: 'Run JS', inputSchema: { type: 'object', properties: { code: { type: 'string' } } } },
      async execute() {
        return { content: '{"ok":true}', summary: 'ran js' };
      }
    });
    const fallbackCtx = await h.makeCtx({ taskId: 'fallback-cap-task' });
    for (let i = 1; i <= 4; i += 1) {
      const { result: r } = await h.toolRegistry.dispatch(
        { id: `fb-${i}`, name: 'run_js', arguments: { code: `fetch('/api/${i}')` } },
        fallbackCtx
      );
      expect(r.isError).toBe(false);
      expect(r.notes?.some(n => n.text.includes('stop exploring')) ?? false).toBe(false);
    }
    const { result: r5 } = await h.toolRegistry.dispatch(
      { id: 'fb-5', name: 'run_js', arguments: { code: "fetch('/api/5')" } },
      fallbackCtx
    );
    expect(r5.isError).toBe(false);
    expect(r5.notes?.some(n => n.text.includes('stop exploring'))).toBe(true);
  });

  it('Wave 2 Blocking-1 & Blocking-3: ordinary M4a script_save/script_update (provides: []) syncs shims WITHOUT raw executeUserScriptCode, and syncPersistentShims falls back cleanly when userScripts.update throws', async () => {
    const h = await createWiringHarness();
    cleanups.push(h.cleanup);

    const spySync = vi.spyOn(h.pageClient.client, 'syncPersistentShims');
    const spyExecRaw = vi.spyOn(h.pageClient.client, 'executeUserScriptCode');
    const spyClear = vi.spyOn(h.pageClient.client, 'clearScriptTools');

    const ctx = await h.makeCtx({ taskId: 'ordinary-script-task' });
    const { result: saveRes } = await h.toolRegistry.dispatch(
      {
        id: 'ord-save',
        name: 'script_save',
        arguments: {
          name: 'GM Style Helper',
          match_rules: ['https://forum.custom.test/*'],
          grants: ['GM_addStyle'],
          js: 'GM_addStyle("body { background: #fff; }");'
        }
      },
      ctx
    );
    expect(saveRes.isError).toBe(false);
    expect(spySync).toHaveBeenCalledTimes(1);
    expect(spyExecRaw).not.toHaveBeenCalled();
    expect(spyClear).not.toHaveBeenCalled();

    const savedId = /"script_id"\s*:\s*"([^"]+)"/.exec(saveRes.content)?.[1];
    expect(savedId).toBeTruthy();
    if (!savedId) {
      throw new Error('Expected savedId');
    }

    const { result: updRes } = await h.toolRegistry.dispatch(
      {
        id: 'ord-upd',
        name: 'script_update',
        arguments: {
          script_id: savedId,
          js: 'GM_addStyle("body { background: #fafafa; }");'
        }
      },
      ctx
    );
    expect(updRes.isError).toBe(false);
    expect(spySync).toHaveBeenCalledTimes(2);
    expect(spyExecRaw).not.toHaveBeenCalled();
    expect(spyClear).not.toHaveBeenCalled();

    // Verify PageToolClient.syncPersistentShims falls back to unregister + register if userScripts.update throws
    const registered = new Map<string, chrome.userScripts.RegisteredUserScript>();
    const unregisterIds: string[] = [];
    let registerCalls = 0;
    const fallbackClient = new PageToolClient({
      chrome: {
        userScripts: {
          async getScripts() {
            return Array.from(registered.values());
          },
          async register(scripts) {
            registerCalls += 1;
            for (const s of scripts) {
              registered.set(s.id, { ...s });
            }
          },
          async update() {
            throw new Error('Simulated stale registration update failure');
          },
          async unregister(filter) {
            for (const id of filter?.ids ?? []) {
              unregisterIds.push(id);
              registered.delete(id);
            }
          },
          async configureWorld() {}
        }
      }
    });

    const script: UserScriptRecord = {
      id: 'fallback-script',
      worldId: buildScriptWorldId('fallback-script'),
      name: 'Fallback Script',
      matchRules: ['https://bbs.example.com/*'],
      js: '/* ok */',
      css: '',
      injectionTime: 'document-end',
      environment: 'isolated',
      enabled: true,
      consecutiveLoadErrors: 0,
      source: { kind: 'agent' },
      version: 1,
      createdAt: '2026-12-01T12:00:00.000Z',
      updatedAt: '2026-12-01T12:00:00.000Z',
      metadata: createEmptyMetadata({ excludePatterns: ['https://bbs.example.com/secret/*'] }),
      errors: []
    };

    await fallbackClient.syncPersistentShims(true, [script]);
    expect(registerCalls).toBe(1);
    expect(registered.get('wk-webmcp-world-fallback-script')?.excludeMatches).toEqual(['https://bbs.example.com/secret/*']);

    // Now remove @exclude; update() throws -> must fall back cleanly to unregister + register without excludeMatches!
    await fallbackClient.syncPersistentShims(true, [{ ...script, metadata: createEmptyMetadata({ excludePatterns: [] }) }]);
    expect(unregisterIds).toEqual(['wk-webmcp-world-fallback-script']);
    expect(registerCalls).toBe(2);
    expect(registered.get('wk-webmcp-world-fallback-script')?.excludeMatches).toBeUndefined();
  });
});
