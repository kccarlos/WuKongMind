// Comprehensive unit regression suite for all 13 Milestone M7 Tier 2 product fixes.

import vm from 'node:vm';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initBackground, parseDocumentCookieHeader } from '@/background/background';
import {
  ALL_DNR_REDIRECT_RULE_IDS,
  buildGmXhrRedirectRules,
  buildHttpClientRedirectRules,
  clearDnrRedirectSessionRules,
  GM_XHR_CONFIRM_SAME_SITE_BLOCK_RULE_ID,
  GM_XHR_CONNECT_BLOCK_RULE_ID,
  GM_XHR_CONNECT_LOCAL_ALLOW_RULE_ID,
  GM_XHR_CONNECT_SSRF_IPV6_REGEX_RULE_ID,
  GM_XHR_CONNECT_SSRF_REGEX_RULE_ID,
  GM_XHR_STRIP_CROSS_SITE_RULE_ID,
  GM_XHR_STRIP_DOWNGRADE_RULE_ID,
  HTTP_CLIENT_SAME_SITE_BLOCK_RULE_ID,
  HTTP_CLIENT_STRIP_CROSS_SITE_RULE_ID,
  HTTP_CLIENT_STRIP_DOWNGRADE_RULE_ID,
  SSRF_LOCAL_IPV4_REGEX_FILTER,
  SSRF_LOCAL_IPV6_REGEX_FILTER,
  SSRF_LOCAL_REGEX_FILTER,
  SSRF_LOCAL_REQUEST_DOMAINS,
  toDnrDomain,
  withDnrSessionRules
} from '@/background/dnr-redirect-guard';
import { ScriptManager } from '@/background/script-manager';
import { type ToolExecutionContext, ToolRegistry } from '@/background/tool-registry';
import { createForumToolGroup } from '@/background/tools/forum-tools';
import { AgentHttpClient } from '@/background/tools/http-client';
import { createInPageToolGroup } from '@/background/tools/in-page-tools';
import { createScriptToolsGroup } from '@/background/tools/script-tools';
import { ProviderRegistry } from '@/services/ai/provider-registry';
import { buildTaskExport, parseTaskExport, TaskExportError } from '@/services/export/task-export';
import { ForumRequestGovernor } from '@/services/sites/governor';
import { createRedditAdapter } from '@/services/sites/reddit-api';
import { createSiteRegistry } from '@/services/sites/site-registry';
import { ConfigStore } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import type { WorkspaceStore } from '@/services/storage/workspace-store';
import { redactAuditText } from '@/shared/safety/audit';
import {
  buildUserScriptBundle,
  createEmptyMetadata,
  isMethodGranted,
  KNOWN_UNSUPPORTED_GM_GRANTS,
  UNSUPPORTED_GM_OBJECT_METHODS
} from '@/shared/scripts';
import { createEmptyPageFacts, ForumAdapterError } from '@/shared/sites/shapes';
import { redactSecrets, TOOL_NOTES } from '@/shared/tools/untrusted-content';
import type { ExtensionConfig, ScriptApprovalRequest, StoredTaskRecord, UserScriptRecord } from '@/shared/types';
import {
  DEFAULT_LOCAL_CONSENT_STATE,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG
} from '@/shared/types';
import { createComposer } from '@/sidepanel/components/Composer';
import { mountListenRow } from '@/sidepanel/components/ListenRow';

function makeDefaultConfig(): ExtensionConfig {
  return {
    general: structuredClone(DEFAULT_SYNC_GENERAL_CONFIG),
    roles: structuredClone(DEFAULT_SYNC_ROLES_CONFIG),
    safety: structuredClone(DEFAULT_SYNC_SAFETY_CONFIG),
    voice: structuredClone(DEFAULT_SYNC_VOICE_CONFIG),
    secrets: {},
    consent: structuredClone(DEFAULT_LOCAL_CONSENT_STATE),
    flags: structuredClone(DEFAULT_LOCAL_FLAGS_STATE)
  };
}

function makeTestLimits() {
  return {
    browserAgentMaxSteps: 30,
    browserAgentTruncationLimit: 20_000,
    agentMaxTopicReads: 10,
    agentReadLimit: 20_000,
    forumContextLimit: 20_000,
    summaryBatchLimit: 10,
    agentMode: 'auto' as const,
    agentSaveScriptsWithoutAsking: true,
    agentShareCookieValues: false,
    agentPageToolsEnabled: true,
    developerMode: false
  };
}

function makeMemoryWorkspace(): WorkspaceStore {
  const files = new Map<string, string>();
  return {
    writeFile: vi.fn(async (path: string, content: string) => {
      files.set(path, content);
      return {
        path,
        byteLength: new TextEncoder().encode(content).byteLength,
        charLength: content.length,
        updatedAt: Date.now()
      };
    }),
    readFile: vi.fn(async (path: string) => {
      const content = files.get(path) ?? '';
      return {
        path,
        content,
        offset: 0,
        length: content.length,
        totalLength: content.length,
        hasMore: false
      };
    }),
    listFiles: vi.fn(async () => []),
    deleteFile: vi.fn(async () => true),
    clear: vi.fn(async () => undefined)
  } as unknown as WorkspaceStore;
}

function makeMemoryConfigStore(initialConfirmBeforeWrites = false): ConfigStore {
  const syncData: Record<string, unknown> = {
    safety: { ...DEFAULT_SYNC_SAFETY_CONFIG, agentMode: initialConfirmBeforeWrites ? ('ask' as const) : ('auto' as const) }
  };
  const localData: Record<string, unknown> = {};
  const makeArea = (store: Record<string, unknown>) => ({
    get: async (keys?: string | string[] | Record<string, unknown> | null) => {
      if (!keys) return { ...store };
      if (typeof keys === 'string') return { [keys]: store[keys] };
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) out[k] = store[k];
        return out;
      }
      const out: Record<string, unknown> = {};
      for (const [k, def] of Object.entries(keys)) out[k] = store[k] ?? def;
      return out;
    },
    set: async (items: Record<string, unknown>) => {
      Object.assign(store, items);
    },
    remove: async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) delete store[k];
    }
  });
  return new ConfigStore({
    sync: makeArea(syncData),
    local: makeArea(localData)
  });
}

function makeToolExecutionContext(url: string, overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
  const configStore = makeMemoryConfigStore(false);
  const parsed = new URL(url);
  return {
    taskId: 't-default',
    stepNumber: 1,
    origin: 'typed',
    pageContext: {
      url,
      title: 'Test Page',
      host: parsed.hostname,
      kind: 'ordinaryPage',
      isFollowing: false
    },
    config: makeDefaultConfig(),
    limits: makeTestLimits(),
    signal: new AbortController().signal,
    budget: { topicReadsUsed: 0, maxTopicReads: 10 },
    supportsImageInput: false,
    db,
    configStore,
    workspace: makeMemoryWorkspace(),
    providers: new ProviderRegistry(),
    sites: createSiteRegistry(),
    askConfirmation: vi.fn(async () => true),
    authorizeProvider: vi.fn(async () => undefined),
    recordAudit: vi.fn(async () => undefined),
    broadcast: vi.fn(async () => undefined),
    collectKnownSecrets: () => [],
    collectKnownCookies: async () => [],
    registerKnownCookies: () => undefined,
    ...overrides
  };
}

function makeScriptRecord(overrides: Partial<UserScriptRecord> = {}): UserScriptRecord {
  const baseMeta = createEmptyMetadata();
  return {
    id: 'script-test-1',
    name: 'Test Script',
    matchRules: ['https://example.test/*'],
    js: 'void 0;',
    css: '',
    injectionTime: 'document-end',
    environment: 'isolated',
    enabled: true,
    consecutiveLoadErrors: 0,
    errors: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    source: { kind: 'agent' },
    version: 1,
    worldId: 'wk-world-script-test-1',
    metadata: {
      ...baseMeta,
      grants: [],
      connectHosts: []
    },
    ...overrides
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('M7 Tier 2 Product Fixes', () => {
  it('T2-F06-06: redacts JSON-quoted and double-escaped Cookie/Auth/API-key headers in linear time', () => {
    const rawJson = JSON.stringify({
      headers: {
        Authorization: 'Bearer secret-bearer-token-123',
        Cookie: 'a=1; session=multiCookieSecret99',
        'Set-Cookie': 'sid=setCookieSecret42; HttpOnly',
        'X-API-Key': 'api-key-secret-777'
      }
    });
    const scrubbed = redactAuditText(rawJson);
    expect(scrubbed).not.toContain('multiCookieSecret99');
    expect(scrubbed).not.toContain('setCookieSecret42');
    expect(scrubbed).not.toContain('secret-bearer-token-123');
    expect(scrubbed).not.toContain('api-key-secret-777');
    expect(scrubbed).toContain('[cookie]');
    expect(scrubbed).toContain('[REDACTED_API_KEY]');

    // Double-serialized JSON string (e.g. wire/audit payload)
    const doubleEscaped = JSON.stringify({ nested: rawJson });
    const scrubbedNested = redactSecrets(doubleEscaped, [], { scrubPatterns: true });
    expect(scrubbedNested).not.toContain('multiCookieSecret99');
    expect(scrubbedNested).not.toContain('setCookieSecret42');
    expect(scrubbedNested).not.toContain('secret-bearer-token-123');
    expect(scrubbedNested).not.toContain('api-key-secret-777');

    // [CHAL1-4] Double-escaped JSON values ending with trailing literal backslashes must still be redacted.
    const trailingBackslashCookie = JSON.stringify({ payload: JSON.stringify({ Cookie: 'sid=TRAIL_BS_COOKIE_SECRET_999\\' }) });
    const trailingBackslashApiKey = JSON.stringify({ payload: JSON.stringify({ 'X-API-Key': 'TRAIL_BS_APIKEY_SECRET_999\\' }) });
    const trailingBackslashAuth = JSON.stringify({ payload: JSON.stringify({ Authorization: 'Basic dXNlcjpTRUNSRVRfOTk5\\' }) });
    const quotedAndBackslash = JSON.stringify({ payload: JSON.stringify({ Cookie: 'sid="quoted"\\\\' }) });

    const scrubbedTrailCookie = redactSecrets(trailingBackslashCookie, [], { scrubPatterns: true });
    expect(scrubbedTrailCookie).not.toContain('TRAIL_BS_COOKIE_SECRET_999');
    expect(scrubbedTrailCookie).toBe('{"payload":"{\\"Cookie\\":\\"[cookie]\\"}"}');

    const scrubbedTrailKey = redactSecrets(trailingBackslashApiKey, [], { scrubPatterns: true });
    expect(scrubbedTrailKey).not.toContain('TRAIL_BS_APIKEY_SECRET_999');
    expect(scrubbedTrailKey).toBe('{"payload":"{\\"X-API-Key\\":\\"[REDACTED_API_KEY]\\"}"}');

    const scrubbedTrailAuth = redactSecrets(trailingBackslashAuth, [], { scrubPatterns: true });
    expect(scrubbedTrailAuth).not.toContain('dXNlcjpTRUNSRVRfOTk5');
    expect(scrubbedTrailAuth).toBe('{"payload":"{\\"Authorization\\":\\"Basic [REDACTED_API_KEY]\\"}"}');

    const scrubbedQuotedBs = redactSecrets(quotedAndBackslash, [], { scrubPatterns: true });
    expect(scrubbedQuotedBs).not.toContain('quoted');
    expect(scrubbedQuotedBs).toBe('{"payload":"{\\"Cookie\\":\\"[cookie]\\"}"}');

    // [CHAL1-5] Prefix-only marker smuggling in JSON and escaped-JSON headers must be redacted, while exact markers remain idempotent.
    expect(redactAuditText('{"Cookie":"[cookie] sid=SMUGGLED_COOKIE_SECRET_888"}')).toBe('{"Cookie":"[cookie]"}');
    expect(redactAuditText('{"X-API-Key":"[REDACTED]SMUGGLED_KEY_SECRET_888"}')).toBe('{"X-API-Key":"[REDACTED_API_KEY]"}');
    expect(redactAuditText('{"Authorization":"[REDACTED] SMUGGLED_AUTH_999"}')).toBe('{"Authorization":"[REDACTED_API_KEY]"}');
    expect(redactAuditText('{"Authorization":"Bearer [REDACTED_API_KEY]"}')).toBe('{"Authorization":"Bearer [REDACTED_API_KEY]"}');
    expect(redactAuditText('{"Cookie":"[cookie]"}')).toBe('{"Cookie":"[cookie]"}');

    const smuggledEscCookie = JSON.stringify({ nested: JSON.stringify({ Cookie: '[cookie] sid=SMUGGLED_ESC_COOKIE_777' }) });
    const smuggledEscAuth = JSON.stringify({ payload: JSON.stringify({ Authorization: '[REDACTED] SMUGGLED_ESC_AUTH_999' }) });
    const smuggledEscKey = JSON.stringify({ payload: JSON.stringify({ 'X-API-Key': '[REDACTED] SMUGGLED_ESC_KEY_999' }) });
    expect(redactAuditText(smuggledEscCookie)).not.toContain('SMUGGLED_ESC_COOKIE_777');
    expect(redactAuditText(smuggledEscAuth)).not.toContain('SMUGGLED_ESC_AUTH_999');
    expect(redactAuditText(smuggledEscKey)).not.toContain('SMUGGLED_ESC_KEY_999');

    // Linear-time ReDoS checks on 100KB adversarial payloads (each strictly < 50ms)
    const redosPayloads = [
      `\\"Cookie\\":\\"${'\\'.repeat(100_000)}`,
      `"Cookie":"${'\\'.repeat(100_000)}`,
      `\\"Cookie\\":\\"${'a\\'.repeat(50_000)}`,
      `\\"Authorization\\":\\"${'\\\\\\"'.repeat(25_000)}`
    ];
    for (const payload of redosPayloads) {
      const started = performance.now();
      redactSecrets(payload, [], { scrubPatterns: true });
      expect(performance.now() - started).toBeLessThan(50);
    }
  });

  it('T2-F08-03: wait_for returns structured JSON timeout payload when selector is not found', async () => {
    const registry = new ToolRegistry();
    registry.registerGroup(
      createInPageToolGroup({
        chrome: {
          permissions: { contains: vi.fn(async () => true) },
          tabs: {
            get: vi.fn(async () => ({ id: 7, url: 'https://example.test/page', title: 'Page' })),
            sendMessage: vi.fn(async (_tabId: number, rawMsg: unknown) => {
              const msg = rawMsg as { action: string };
              if (msg.action === 'pageBridge.ping') {
                return { success: true, data: { ready: true } };
              }
              return { success: true, data: { matched: false, timedOut: true, elapsedMs: 405 } };
            })
          }
        }
      })
    );

    const dispatched = await registry.dispatch(
      { id: 'tc-wait', name: 'wait_for', arguments: { selector: '#nonexistent-element-9999', ms: 400 } },
      makeToolExecutionContext('https://example.test/page', { taskId: 't-wait', tabId: 7 })
    );

    expect(dispatched.result.isError).toBe(true);
    const parsed = JSON.parse(dispatched.rawScrubbedOutput) as {
      elapsedMs: number;
      matched: boolean;
      message: string;
      selector: string;
      timedOut: boolean;
    };
    expect(parsed.timedOut).toBe(true);
    expect(parsed.matched).toBe(false);
    expect(parsed.selector).toBe('#nonexistent-element-9999');
    expect(parsed.elapsedMs).toBe(405);
    expect(parsed.message).toMatch(/timeout|not found/i);
  });

  it('T2-F09-04: Reddit 403 re-labels LOGIN_REQUIRED and formatForumAdapterError preserves [code]', async () => {
    const governor = new ForumRequestGovernor({
      fetchImpl: vi.fn(async () => new Response('Forbidden', { status: 403 })) as unknown as typeof fetch,
      sleepImpl: async () => undefined
    });
    const reddit = createRedditAdapter({ governor });
    const redditUrl = 'https://www.reddit.com/r/typescript/comments/abc123/test/';
    const site = reddit.recognize(new URL(redditUrl), createEmptyPageFacts(redditUrl));
    if (!site) {
      throw new Error('Expected Reddit site recognition');
    }

    await expect(reddit.readTopic(site, { topicId: 'abc123' })).rejects.toMatchObject({
      code: 'LOGIN_REQUIRED',
      message: 'Sign in to Reddit to access this content.'
    });

    const sites = createSiteRegistry({ governor });
    const registry = new ToolRegistry();
    registry.registerGroup(createForumToolGroup());
    const dispatched = await registry.dispatch(
      { id: 'tc-reddit', name: 'read_topic', arguments: { url: redditUrl } },
      makeToolExecutionContext(redditUrl, { taskId: 't-reddit', sites })
    );

    expect(dispatched.result.isError).toBe(true);
    expect(dispatched.rawScrubbedOutput).toContain('Error [LOGIN_REQUIRED]: Sign in to Reddit to access this content.');
  });

  it('T2-F09-05: ForumRequestGovernor defaults to 5 rate-limit retries (6 total attempts)', async () => {
    let attempts = 0;
    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      sleepImpl: async () => undefined,
      fetchImpl: vi.fn(async () => {
        attempts += 1;
        return new Response('Too many requests', {
          status: 429,
          headers: { 'Retry-After': '1' }
        });
      }) as unknown as typeof fetch
    });

    await expect(governor.fetchJson('https://forum.example.test/t/101.json', 'https://forum.example.test')).rejects.toBeInstanceOf(
      ForumAdapterError
    );
    expect(attempts).toBe(6);
  });

  it('T2-F10-02 & [REV2-4]: background.ts collectKnownCookies falls back to ISOLATED document.cookie when ungranted and fails closed when granted', async () => {
    expect(parseDocumentCookieHeader('wk_session=mock_secret_session_987654321; theme=dark; empty=; =noval')).toEqual([
      { name: 'wk_session', value: 'mock_secret_session_987654321' },
      { name: 'theme', value: 'dark' }
    ]);

    const makeStoredTaskForExport = (taskId: string): StoredTaskRecord => ({
      id: taskId,
      conversationId: `conv-${taskId}`,
      resourceKey: 'tab:2',
      status: 'completed',
      phase: 'done',
      statusText: 'Completed',
      limits: makeTestLimits(),
      summary: {
        id: taskId,
        taskId,
        prompt: 'Inspect local page',
        status: 'completed',
        origin: 'typed',
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:00:05.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: ['127.0.0.1'],
      createdAt: 1_764_583_200_000,
      updatedAt: 1_764_583_205_000,
      startedAt: 1_764_583_200_000,
      completedAt: 1_764_583_205_000,
      exportTrace: {
        taskId,
        prompt: 'Inspect page with mock_secret_session_987654321',
        provider: 'openai',
        model: 'gpt-4o-mini',
        startedAt: '2026-12-01T10:00:00.000Z',
        cookiesScrubbed: true,
        systems: { h1: 'System prompt' },
        toolSets: { t1: [] },
        startHistory: [],
        turns: []
      }
    });

    // 1. Ungranted cookies permission: background.ts's real collectKnownCookies queries tabs,
    // skips restricted & non-matching tabs, executes strictly in ISOLATED world, and redacts the cookie.
    const executeScriptUngranted = vi.fn(async () => [{ frameId: 0, result: 'wk_session=mock_secret_session_987654321; pref=1' }]);
    const tabsQuery = vi.fn(async () => [
      { id: 1, url: 'chrome://extensions' },
      { id: 2, url: 'http://127.0.0.1:4123/article' },
      { id: 3, url: 'https://other.example/page' },
      { id: 4, url: 'about:blank' },
      { id: 5, url: 'chrome-extension://abc123/sidepanel.html' }
    ]);
    const dbUngranted = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    await dbUngranted.putRecord('tasks', makeStoredTaskForExport('task-ck-ungranted'));

    const runtimeUngranted = initBackground({
      db: dbUngranted,
      configStore: makeMemoryConfigStore(false),
      chrome: {
        permissions: { contains: vi.fn(async () => false) },
        cookies: { getAll: vi.fn(async () => []) },
        tabs: { query: tabsQuery },
        scripting: { executeScript: executeScriptUngranted }
      }
    });

    const exportedUngranted = await runtimeUngranted.taskService.exportTask('task-ck-ungranted');
    expect(tabsQuery).toHaveBeenCalledWith({});
    expect(executeScriptUngranted).toHaveBeenCalledTimes(1);
    expect(executeScriptUngranted).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { tabId: 2 },
        world: 'ISOLATED',
        func: expect.any(Function)
      })
    );
    expect(exportedUngranted.json).not.toContain('mock_secret_session_987654321');
    expect(exportedUngranted.json).toContain('[cookie]');

    // 2. Granted cookies permission with rejecting cookies.getAll: background.ts's real collectKnownCookies
    // must NOT fall back to executeScript and TaskExport must fail closed with COOKIES_REMAIN.
    const executeScriptGranted = vi.fn(async () => [{ frameId: 0, result: 'wk_session=mock_secret_session_987654321' }]);
    const getAllThrow = vi.fn(async () => {
      throw new Error('cookies.getAll failure');
    });
    const dbGranted = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    await dbGranted.putRecord('tasks', makeStoredTaskForExport('task-ck-granted'));

    const runtimeGranted = initBackground({
      db: dbGranted,
      configStore: makeMemoryConfigStore(false),
      chrome: {
        permissions: { contains: vi.fn(async () => true) },
        cookies: { getAll: getAllThrow },
        tabs: { query: tabsQuery },
        scripting: { executeScript: executeScriptGranted }
      }
    });

    const grantedErr = await runtimeGranted.taskService.exportTask('task-ck-granted').catch((err: unknown) => err);
    expect(grantedErr).toBeInstanceOf(TaskExportError);
    expect((grantedErr as TaskExportError).code).toBe('COOKIES_REMAIN');
    expect(getAllThrow).toHaveBeenCalledWith({ domain: '127.0.0.1' });
    expect(executeScriptGranted).not.toHaveBeenCalled();
  });

  it('T2-F10-06: TOOL_NOTES.readSavedFile(path) includes concrete results/... path inside trusted ToolNote', async () => {
    const fallbackNote = TOOL_NOTES.readSavedFile();
    expect(fallbackNote.text).toContain('workspace file named in the result');

    const concreteNote = TOOL_NOTES.readSavedFile('results/task-1-step-1-read_page.txt');
    expect(concreteNote.text).toContain('results/task-1-step-1-read_page.txt');
    expect(concreteNote.text).toContain('file_read(path, offset)');

    const registry = new ToolRegistry();
    registry.registerGroup(
      createInPageToolGroup({
        chrome: {
          permissions: { contains: vi.fn(async () => true) },
          tabs: {
            get: vi.fn(async () => ({ id: 5, url: 'https://example.test/big', title: 'Big' })),
            sendMessage: vi.fn(async (_tabId: number, rawMsg: unknown) => {
              const msg = rawMsg as { action: string };
              if (msg.action === 'pageBridge.ping') {
                return { success: true, data: { ready: true } };
              }
              return {
                success: true,
                data: {
                  url: 'https://example.test/big',
                  title: 'Big',
                  lang: 'en',
                  mode: 'text',
                  content: 'A'.repeat(25_000),
                  truncated: false,
                  totalChars: 25_000,
                  linksCount: 0,
                  snapshot: {
                    url: 'https://example.test/big',
                    textLength: 25_000,
                    documentHeight: 1200,
                    isScrollable: true,
                    linkCount: 0,
                    formControlCount: 0,
                    visibleImageCount: 0,
                    pageErrorCount: 0
                  }
                }
              };
            })
          }
        }
      })
    );

    const dispatched = await registry.dispatch(
      { id: 'call-big', name: 'read_page', arguments: { mode: 'text' } },
      makeToolExecutionContext('https://example.test/big', {
        taskId: 'task-big',
        tabId: 5,
        limits: { ...makeTestLimits(), browserAgentTruncationLimit: 1_000 }
      })
    );

    const noteIdx = dispatched.result.content.indexOf('Tool note (from WukongMind, trusted):');
    const openIdx = dispatched.result.content.indexOf('<untrusted_web_content');
    expect(noteIdx).toBeGreaterThanOrEqual(0);
    expect(openIdx).toBeGreaterThan(noteIdx);
    expect(dispatched.result.content.slice(noteIdx, openIdx)).toContain('results/');
  });

  it('T2-F12-03 & T2-F16-03 & [REV2-1..3]/[CHAL1-1..3]: dnr-redirect-guard hardens SSRF, IPv6 fallback, stacked confirmBeforeWrites, and boot cleanup', async () => {
    expect(toDnrDomain('Site-A.Test.')).toBe('site-a.test');
    expect(toDnrDomain('127.0.0.1')).toBe('127.0.0.1');
    expect(toDnrDomain('::1')).toBeNull();
    expect(toDnrDomain('[::1]')).toBeNull();
    expect(toDnrDomain('bad host')).toBeNull();
    // [CHAL1-2] Reject invalid hyphen-adjacent-to-dot domain labels
    expect(toDnrDomain('a.-b.com')).toBeNull();
    expect(toDnrDomain('a-.b.com')).toBeNull();
    expect(toDnrDomain('-a.com')).toBeNull();
    expect(toDnrDomain('a.com-')).toBeNull();

    // [REV2-1]/[CHAL1-1] .internal TLD in SSRF_LOCAL_REQUEST_DOMAINS
    expect(SSRF_LOCAL_REQUEST_DOMAINS).toContain('internal');

    const httpBuilt = buildHttpClientRedirectRules({
      extensionId: 'ext123',
      startUrl: new URL('https://site-a.test/cookies/redirect'),
      startSiteDomain: 'site-a.test',
      stripCredentials: true,
      sameSiteOnlyDomain: 'site-a.test'
    });
    expect(httpBuilt.ok).toBe(true);
    if (httpBuilt.ok) {
      expect(httpBuilt.rules.map(r => r.id)).toEqual([
        HTTP_CLIENT_STRIP_CROSS_SITE_RULE_ID,
        HTTP_CLIENT_STRIP_DOWNGRADE_RULE_ID,
        HTTP_CLIENT_SAME_SITE_BLOCK_RULE_ID
      ]);
      expect(httpBuilt.rules[0]?.condition.excludedRequestDomains).toEqual(['site-a.test']);
      expect(httpBuilt.rules[1]?.condition.urlFilter).toBe('|http://');
      expect(httpBuilt.rules[2]?.action.type).toBe('block');
    }

    // [CHAL1-2] Reject raw IPv6 in buildHttpClientRedirectRules
    expect(
      buildHttpClientRedirectRules({
        extensionId: 'ext123',
        startUrl: new URL('http://[::1]:8080/api'),
        startSiteDomain: '00000000000000000000000000000001',
        stripCredentials: true
      }).ok
    ).toBe(false);
    expect(
      buildHttpClientRedirectRules({
        extensionId: 'ext123',
        startUrl: new URL('http://site-a.test/api'),
        startSiteDomain: 'site-a.test',
        stripCredentials: false,
        sameSiteOnlyDomain: '[::1]'
      }).ok
    ).toBe(false);

    // Case 2 explicit @connect allowlist
    const gmExplicit = buildGmXhrRedirectRules({
      extensionId: 'ext123',
      startUrl: new URL('http://public.test/cookies/redirect'),
      pageUrl: 'http://public.test/article',
      connectHosts: ['public.test'],
      confirmBeforeWrites: false,
      sendCookies: true,
      hasAuthorizationHeader: false
    });
    expect(gmExplicit.ok).toBe(true);
    if (gmExplicit.ok) {
      expect(gmExplicit.rules.map(r => r.id)).toEqual([GM_XHR_CONNECT_BLOCK_RULE_ID, GM_XHR_STRIP_CROSS_SITE_RULE_ID]);
      expect(gmExplicit.rules[0]?.condition.excludedRequestDomains).toEqual(['public.test']);
    }

    // [REV2-2]/[CHAL1-3] confirmBeforeWrites: true stacks BOTH @connect block (priority 20) AND same-site block (priority 26)
    const gmStacked = buildGmXhrRedirectRules({
      extensionId: 'ext123',
      startUrl: new URL('https://api.example.com/start'),
      pageUrl: 'https://app.example.com/page',
      connectHosts: ['api.example.com'],
      confirmBeforeWrites: true,
      sendCookies: true,
      hasAuthorizationHeader: false
    });
    expect(gmStacked.ok).toBe(true);
    if (gmStacked.ok) {
      expect(gmStacked.rules.map(r => r.id)).toEqual([
        GM_XHR_CONNECT_BLOCK_RULE_ID,
        GM_XHR_CONFIRM_SAME_SITE_BLOCK_RULE_ID,
        GM_XHR_STRIP_CROSS_SITE_RULE_ID,
        GM_XHR_STRIP_DOWNGRADE_RULE_ID
      ]);
      expect(gmStacked.rules[0]).toMatchObject({
        id: GM_XHR_CONNECT_BLOCK_RULE_ID,
        priority: 20,
        action: { type: 'block' },
        condition: { excludedRequestDomains: ['api.example.com'] }
      });
      expect(gmStacked.rules[1]).toMatchObject({
        id: GM_XHR_CONFIRM_SAME_SITE_BLOCK_RULE_ID,
        priority: 26,
        action: { type: 'block' },
        condition: { excludedRequestDomains: ['example.com'] }
      });
    }

    // [REV2-2] confirmBeforeWrites: true + @connect * + explicit local allow keeps priority 26 > 25 > 20 and < 30/31
    const gmWildcardConfirm = buildGmXhrRedirectRules({
      extensionId: 'ext123',
      startUrl: new URL('https://app.example.com/a'),
      pageUrl: 'https://app.example.com/page',
      connectHosts: ['*', '127.0.0.1'],
      confirmBeforeWrites: true,
      sendCookies: true,
      hasAuthorizationHeader: false
    });
    expect(gmWildcardConfirm.ok).toBe(true);
    if (gmWildcardConfirm.ok) {
      const confirmRule = gmWildcardConfirm.rules.find(r => r.id === GM_XHR_CONFIRM_SAME_SITE_BLOCK_RULE_ID);
      const localAllowRule = gmWildcardConfirm.rules.find(r => r.id === GM_XHR_CONNECT_LOCAL_ALLOW_RULE_ID);
      const stripRule = gmWildcardConfirm.rules.find(r => r.id === GM_XHR_STRIP_CROSS_SITE_RULE_ID);
      expect(confirmRule?.priority).toBe(26);
      expect(localAllowRule?.priority).toBe(25);
      expect(stripRule?.priority).toBe(30);
    }

    // [CHAL1-2] IPv6 literals in connectHosts, pageUrl, or startUrl must cleanly return ok: false (no 32-hex domain collapse)
    expect(
      buildGmXhrRedirectRules({
        extensionId: 'ext123',
        startUrl: new URL('http://public.test/a'),
        pageUrl: 'http://public.test/article',
        connectHosts: ['::1'],
        confirmBeforeWrites: false,
        sendCookies: false,
        hasAuthorizationHeader: false
      }).ok
    ).toBe(false);
    expect(
      buildGmXhrRedirectRules({
        extensionId: 'ext123',
        startUrl: new URL('http://[::1]:8080/api'),
        pageUrl: 'http://[::1]:8080/page',
        connectHosts: ['self'],
        confirmBeforeWrites: true,
        sendCookies: true,
        hasAuthorizationHeader: false
      }).ok
    ).toBe(false);
    expect(
      buildGmXhrRedirectRules({
        extensionId: 'ext123',
        startUrl: new URL('http://public.test/api'),
        pageUrl: 'http://[fe80::1]:8080/page',
        connectHosts: ['*', 'self'],
        confirmBeforeWrites: false,
        sendCookies: false,
        hasAuthorizationHeader: false
      }).ok
    ).toBe(false);

    // Case 3 @connect * with explicit local allow & split IPv4/IPv6 SSRF regex filters
    const gmWildcard = buildGmXhrRedirectRules({
      extensionId: 'ext123',
      startUrl: new URL('https://public.test/a'),
      pageUrl: 'https://public.test/article',
      connectHosts: ['*', '127.0.0.1'],
      confirmBeforeWrites: false,
      sendCookies: true,
      hasAuthorizationHeader: true
    });
    expect(gmWildcard.ok).toBe(true);
    if (gmWildcard.ok) {
      expect(gmWildcard.rules.map(r => r.id)).toEqual([
        GM_XHR_CONNECT_BLOCK_RULE_ID,
        GM_XHR_CONNECT_SSRF_REGEX_RULE_ID,
        GM_XHR_CONNECT_SSRF_IPV6_REGEX_RULE_ID,
        GM_XHR_CONNECT_LOCAL_ALLOW_RULE_ID,
        GM_XHR_STRIP_CROSS_SITE_RULE_ID,
        GM_XHR_STRIP_DOWNGRADE_RULE_ID
      ]);
      const ipv4Re = new RegExp(SSRF_LOCAL_IPV4_REGEX_FILTER, 'i');
      const ipv6Re = new RegExp(SSRF_LOCAL_IPV6_REGEX_FILTER, 'i');
      const combinedRe = new RegExp(SSRF_LOCAL_REGEX_FILTER, 'i');

      // Blocked IPv4 (including userinfo, shorthand 127.1, CGNAT, multicast/reserved)
      for (const blockedV4 of [
        'http://127.0.0.1:8080/x',
        'http://127.1/',
        'http://user@127.0.0.2/',
        'http://public.test@10.0.0.1/',
        'http://public.test@192.168.1.1/',
        'http://public.test@172.16.0.1/',
        'http://192.168.1.10/private',
        'http://169.254.169.254/latest/meta-data/',
        'http://100.64.0.1/x',
        'http://100.127.255.255/x',
        'http://224.0.0.1/',
        'http://240.0.0.1/',
        'http://255.255.255.255/'
      ]) {
        expect(ipv4Re.test(blockedV4), `expected IPv4 SSRF block for ${blockedV4}`).toBe(true);
        expect(combinedRe.test(blockedV4)).toBe(true);
      }

      // Blocked IPv6 (including userinfo, loopback, IPv4-compat, IPv4-mapped, NAT64, ULA, link/site-local, multicast)
      for (const blockedV6 of [
        'http://[::1]:8080/x',
        'http://user@[::1]/',
        'http://u@[::1]:8080/x',
        'http://[::]/',
        'http://[::7f00:1]/',
        'http://[::ffff:127.0.0.1]/x',
        'http://[0:0:0:0:0:ffff:7f00:1]/x',
        'http://[64:ff9b::7f00:1]/',
        'http://[fc00::1]/',
        'http://[fd12::1]/',
        'http://[fe80::1]/x',
        'http://[FE80::1]/x',
        'http://[fec0::1]/',
        'http://[ff02::1]/'
      ]) {
        expect(ipv6Re.test(blockedV6), `expected IPv6 SSRF block for ${blockedV6}`).toBe(true);
        expect(combinedRe.test(blockedV6)).toBe(true);
      }

      // Public domains & public IPs must NEVER be falsely blocked
      for (const allowedPublic of [
        'https://0.gravatar.com/avatar/abc',
        'https://10.example.com/',
        'https://127.example.com/',
        'https://192.168.example.com/',
        'https://172.16.example.com/',
        'http://172.15.0.1/',
        'http://172.32.0.1/',
        'http://100.63.0.1/',
        'http://100.128.0.1/',
        'http://223.255.255.255/',
        'https://public.test/api',
        'https://[2606:4700:4700::1111]/'
      ]) {
        expect(ipv4Re.test(allowedPublic), `unexpected IPv4 false positive for ${allowedPublic}`).toBe(false);
        expect(ipv6Re.test(allowedPublic), `unexpected IPv6 false positive for ${allowedPublic}`).toBe(false);
        expect(combinedRe.test(allowedPublic)).toBe(false);
      }
    }

    // [REV2-3] clearDnrRedirectSessionRules removes all redirect-guard session rule IDs and runs during initBackground boot
    expect(ALL_DNR_REDIRECT_RULE_IDS).toEqual(
      expect.arrayContaining([
        HTTP_CLIENT_STRIP_CROSS_SITE_RULE_ID,
        HTTP_CLIENT_STRIP_DOWNGRADE_RULE_ID,
        HTTP_CLIENT_SAME_SITE_BLOCK_RULE_ID,
        GM_XHR_CONNECT_BLOCK_RULE_ID,
        GM_XHR_CONNECT_SSRF_REGEX_RULE_ID,
        GM_XHR_CONNECT_LOCAL_ALLOW_RULE_ID,
        GM_XHR_STRIP_CROSS_SITE_RULE_ID,
        GM_XHR_STRIP_DOWNGRADE_RULE_ID,
        GM_XHR_CONFIRM_SAME_SITE_BLOCK_RULE_ID,
        GM_XHR_CONNECT_SSRF_IPV6_REGEX_RULE_ID
      ])
    );

    const bootUpdateSessionRules = vi.fn(async () => undefined);
    await clearDnrRedirectSessionRules({ dnr: { updateSessionRules: bootUpdateSessionRules }, extensionId: 'ext123' });
    expect(bootUpdateSessionRules).toHaveBeenCalledWith({ removeRuleIds: [...ALL_DNR_REDIRECT_RULE_IDS] });

    const swBootSessionRules = vi.fn(async () => undefined);
    initBackground({
      db: new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange }),
      configStore: makeMemoryConfigStore(false),
      chrome: {
        runtime: { id: 'ext-boot-test' },
        declarativeNetRequest: {
          updateDynamicRules: vi.fn(async () => undefined),
          updateSessionRules: swBootSessionRules
        }
      }
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(swBootSessionRules).toHaveBeenCalledWith({ removeRuleIds: [...ALL_DNR_REDIRECT_RULE_IDS] });

    // Verify serialization mutex and finally cleanup on error
    const events: string[] = [];
    const updateSessionRules = vi.fn(async (opts: chrome.declarativeNetRequest.UpdateRuleOptions) => {
      if (opts.addRules && opts.addRules.length > 0) {
        events.push(`add:${opts.addRules.map(r => r.id).join(',')}`);
      } else {
        events.push(`remove:${(opts.removeRuleIds ?? []).join(',')}`);
      }
    });
    const dnr = { updateSessionRules };

    const firstRule = httpBuilt.ok && httpBuilt.rules[0] ? [httpBuilt.rules[0]] : [];
    const p1 = withDnrSessionRules(
      firstRule,
      async () => {
        events.push('work1-start');
        await new Promise(resolve => setTimeout(resolve, 15));
        events.push('work1-end');
        throw new Error('boom');
      },
      { dnr, extensionId: 'ext123' }
    ).catch(err => (err as Error).message);

    const p2 = withDnrSessionRules(
      firstRule,
      async () => {
        events.push('work2');
        return 'ok';
      },
      { dnr, extensionId: 'ext123' }
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe('boom');
    expect(r2).toBe('ok');
    expect(events).toEqual([
      `add:${HTTP_CLIENT_STRIP_CROSS_SITE_RULE_ID}`,
      'work1-start',
      'work1-end',
      `remove:${HTTP_CLIENT_STRIP_CROSS_SITE_RULE_ID}`,
      `add:${HTTP_CLIENT_STRIP_CROSS_SITE_RULE_ID}`,
      'work2',
      `remove:${HTTP_CLIENT_STRIP_CROSS_SITE_RULE_ID}`
    ]);
  });

  it('T2-F12-03 & T2-F16-03: manual path fails closed on opaqueredirect and DNR path releases rules before reading body', async () => {
    const opaqueResponse = {
      type: 'opaqueredirect',
      status: 0,
      headers: new Headers()
    } as unknown as Response;

    const httpClient = new AgentHttpClient({
      fetchImpl: vi.fn(async () => opaqueResponse) as unknown as typeof fetch
    });
    await expect(httpClient.send({ url: 'http://site-a.test/redirect' })).rejects.toThrow(/Redirect could not be verified/i);

    // Native fetch + DNR session rules: verify rule removed BEFORE response body is read
    const order: string[] = [];
    const origFetch = globalThis.fetch;
    const origChrome = (globalThis as Record<string, unknown>).chrome;
    try {
      (globalThis as Record<string, unknown>).chrome = {
        runtime: { id: 'ext-native-test' },
        declarativeNetRequest: {
          updateSessionRules: vi.fn(async (opts: chrome.declarativeNetRequest.UpdateRuleOptions) => {
            order.push(opts.addRules && opts.addRules.length > 0 ? 'dnr-add' : 'dnr-remove');
          })
        }
      };
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        // Real fetch with redirect: 'error' rejects with a TypeError on a 3xx; the guard then retries under DNR rules.
        if (init?.redirect === 'error') {
          order.push('direct-attempt');
          throw new TypeError('Failed to fetch');
        }
        expect(init?.redirect).toBe('follow');
        order.push('fetch-headers');
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              order.push('body-read');
              controller.enqueue(new TextEncoder().encode('{"ok":true}'));
              controller.close();
            }
          },
          { highWaterMark: 0 }
        );
        const res = new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
        Object.defineProperty(res, 'url', { value: 'http://site-b.test/cookies/echo' });
        return res;
      }) as unknown as typeof fetch;

      const nativeClient = new AgentHttpClient();
      const res = await nativeClient.send({ url: 'http://site-a.test/cookies/redirect', sendCookies: true });
      expect(res.status).toBe(200);
      expect(res.url).toBe('http://site-b.test/cookies/echo');
      expect(order[0]).toBe('direct-attempt');
      expect(order.indexOf('dnr-add')).toBeGreaterThan(order.indexOf('direct-attempt'));
      expect(order.indexOf('dnr-remove')).toBeGreaterThan(order.indexOf('fetch-headers'));
      expect(order.indexOf('dnr-remove')).toBeLessThan(order.indexOf('body-read'));
    } finally {
      globalThis.fetch = origFetch;
      if (origChrome === undefined) {
        delete (globalThis as Record<string, unknown>).chrome;
      } else {
        (globalThis as Record<string, unknown>).chrome = origChrome;
      }
    }
  });

  it('T2-F13-05: read_topic rejects missing topic_id and url before site resolution with zero fetches', async () => {
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    const governor = new ForumRequestGovernor({ fetchImpl: fetchSpy as unknown as typeof fetch });
    const sites = createSiteRegistry({ governor });
    const registry = new ToolRegistry();
    registry.registerGroup(createForumToolGroup());

    const dispatched = await registry.dispatch(
      { id: 'tc-missing-read', name: 'read_topic', arguments: {} },
      makeToolExecutionContext('http://127.0.0.1:4123/t/mock-discourse-discussion-on-caching/101', {
        taskId: 't-read-missing',
        sites
      })
    );

    expect(dispatched.result.isError).toBe(true);
    expect(dispatched.rawScrubbedOutput).toMatch(/topic_id|url/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('T2-F16-02: allows KNOWN_UNSUPPORTED_GM_GRANTS at save time, surfaces unsupportedGrants, keeps RPC denied, and throws api error on unsafeWindow', async () => {
    expect(KNOWN_UNSUPPORTED_GM_GRANTS.has('unsafeWindow')).toBe(true);
    expect(KNOWN_UNSUPPORTED_GM_GRANTS.has('GM_cookie')).toBe(true);
    expect(KNOWN_UNSUPPORTED_GM_GRANTS.has('GM_notification')).toBe(true);
    expect(isMethodGranted(['unsafeWindow', 'GM_cookie', 'GM_notification'], 'GM_xmlhttpRequest')).toBe(false);

    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = makeMemoryConfigStore(false);
    const manager = new ScriptManager({
      db,
      configStore,
      chrome: {
        userScripts: {
          getScripts: vi.fn(async () => []),
          register: vi.fn(async () => undefined),
          update: vi.fn(async () => undefined),
          unregister: vi.fn(async () => undefined),
          configureWorld: vi.fn(async () => undefined)
        }
      }
    });

    const capturedApprovals: Array<Omit<ScriptApprovalRequest, 'requestId'>> = [];
    const registry = new ToolRegistry();
    registry.registerGroup(
      createScriptToolsGroup({
        scriptManager: manager,
        requestApproval: async req => {
          capturedApprovals.push(req);
          return { approved: true, turnOn: true };
        }
      })
    );

    const saved = await registry.dispatch(
      {
        id: 'tc-unsup-save',
        name: 'script_save',
        arguments: {
          name: 'Unsupported GM Probe',
          match_rules: ['https://example.test/article*'],
          environment: 'isolated',
          grants: ['unsafeWindow', 'GM_cookie', 'GM_notification'],
          js: 'console.log("ok");'
        }
      },
      makeToolExecutionContext('https://example.test/article', {
        taskId: 't-unsup',
        limits: { ...makeTestLimits(), agentSaveScriptsWithoutAsking: false }
      })
    );

    expect(saved.result.isError).not.toBe(true);
    expect(capturedApprovals).toHaveLength(1);
    expect(capturedApprovals[0]?.unsupportedGrants).toEqual(['unsafeWindow', 'GM_cookie', 'GM_notification']);

    // Verify unknown/arbitrary grant strings are still rejected
    const badOut = await registry.dispatch(
      {
        id: 'tc-unsup-bad',
        name: 'script_save',
        arguments: {
          name: 'Invalid Grant Probe',
          match_rules: ['https://example.test/article*'],
          environment: 'isolated',
          grants: ['GM_totallyMadeUp'],
          js: 'console.log("bad");'
        }
      },
      makeToolExecutionContext('https://example.test/article', { taskId: 't-unsup-bad' })
    );
    expect(badOut.result.isError).toBe(true);

    // Verify bundle runtime throws api error for unsafeWindow, GM_*, and ALL 14 unsupported GM.* methods ([CHAL2-1])
    const record = makeScriptRecord({
      id: 'script-unsup-test',
      name: 'Unsupported GM Probe',
      js: `
        const probe = fn => {
          try {
            const v = fn();
            if (typeof v === 'function') v();
            return null;
          } catch (err) {
            return { message: err.message, kind: err.__wukongErrorKind };
          }
        };
        const gmObjMethods = ${JSON.stringify([...UNSUPPORTED_GM_OBJECT_METHODS])};
        const gmDotResults = {};
        for (const method of gmObjMethods) {
          gmDotResults[method] = probe(() => GM[method]);
        }
        globalThis.__probeResult = {
          gmFrozen: Object.isFrozen(GM),
          unsafeWindow: probe(() => unsafeWindow),
          GM_cookie: probe(() => GM_cookie),
          GM_notification: probe(() => GM_notification),
          gmDotResults
        };
      `,
      metadata: {
        ...createEmptyMetadata(),
        grants: ['unsafeWindow', 'GM_cookie', 'GM_notification', 'GM.cookie', 'GM.notification']
      }
    });
    const bundle = buildUserScriptBundle({
      script: record,
      isPageWorld: false,
      rpcNonce: 'nonce-1',
      seededValues: {},
      extensionVersion: '0.1.0'
    });
    const sandbox: Record<string, unknown> = { console };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(bundle, sandbox);
    const result = sandbox.__probeResult as {
      gmFrozen: boolean;
      unsafeWindow: { message: string; kind: string };
      GM_cookie: { message: string; kind: string };
      GM_notification: { message: string; kind: string };
      gmDotResults: Record<string, { message: string; kind: string }>;
    };
    expect(result.gmFrozen).toBe(true);
    expect(result.unsafeWindow).toEqual({ message: 'unsafeWindow is not supported in WukongMind', kind: 'api' });
    expect(result.GM_cookie).toEqual({ message: 'GM_cookie is not supported in WukongMind', kind: 'api' });
    expect(result.GM_notification).toEqual({ message: 'GM_notification is not supported in WukongMind', kind: 'api' });
    expect(UNSUPPORTED_GM_OBJECT_METHODS).toHaveLength(14);
    for (const method of UNSUPPORTED_GM_OBJECT_METHODS) {
      expect(result.gmDotResults[method]).toEqual({
        message: `GM.${method} is not supported in WukongMind`,
        kind: 'api'
      });
    }

    // Verify uncaught GM.cookie() reports lifecycle error with kind: 'api' (not 'script')
    const lifecycleEvents: Array<{ event: string; payload?: { kind?: string; message?: string } }> = [];
    const uncaughtBundle = buildUserScriptBundle({
      script: makeScriptRecord({
        id: 'script-gm-dot-uncaught',
        name: 'Uncaught GM.cookie',
        matchRules: ['https://example.test/*'],
        js: 'GM.cookie();',
        metadata: { ...createEmptyMetadata(), grants: ['GM.cookie'] }
      }),
      isPageWorld: false,
      rpcNonce: 'nonce-2',
      seededValues: {},
      extensionVersion: '0.1.0'
    });
    const uncaughtSandbox: Record<string, unknown> = {
      console,
      URL,
      location: { href: 'https://example.test/article' },
      chrome: {
        runtime: {
          sendMessage: (
            msg: { type?: string; event?: string; payload?: { kind?: string; message?: string } },
            cb?: (r: unknown) => void
          ) => {
            if (msg?.type === 'gm_lifecycle') {
              lifecycleEvents.push({ event: msg.event ?? '', payload: msg.payload });
            }
            cb?.({ ok: true });
          }
        }
      }
    };
    uncaughtSandbox.globalThis = uncaughtSandbox;
    vm.runInNewContext(uncaughtBundle, uncaughtSandbox);
    const apiErrEvent = lifecycleEvents.find(e => e.event === 'error');
    expect(apiErrEvent?.payload?.kind).toBe('api');
    expect(apiErrEvent?.payload?.message).toBe('GM.cookie is not supported in WukongMind');
  });

  it('T2-F16-03: ScriptManager GM_xmlhttpRequest fails closed on opaqueredirect and enforces post-fetch validateConnectHop backstop', async () => {
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = makeMemoryConfigStore(false);
    const record = makeScriptRecord({
      id: 'script-xhr-sec',
      name: 'XHR Redirect Guard',
      matchRules: ['http://public.test/*'],
      metadata: {
        ...createEmptyMetadata(),
        grants: ['GM_xmlhttpRequest', 'GM.xmlHttpRequest'],
        connectHosts: ['public.test']
      }
    });

    // 1. Manual path with opaqueredirect throws api error
    const opaqueManager = new ScriptManager({
      db,
      configStore,
      fetchImpl: vi.fn(async () => ({
        type: 'opaqueredirect',
        status: 0,
        headers: new Headers()
      })) as unknown as typeof fetch
    });
    const opaqueErr = await opaqueManager
      .executeGmXmlHttpRequest(record, { method: 'GET', url: 'http://public.test/cookies/redirect' }, 'http://public.test/article')
      .catch(err => err as Error & { __wukongErrorKind?: string });
    expect(opaqueErr).toBeInstanceOf(Error);
    expect((opaqueErr as Error).message).toMatch(/Redirect blocked/i);
    expect((opaqueErr as { __wukongErrorKind?: string }).__wukongErrorKind).toBe('api');

    // 2. Native DNR path: if response resolves redirected to disallowed host, post-fetch backstop cancels body & throws api error
    const cancelSpy = vi.fn(async () => undefined);
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.redirect === 'error') {
          throw new TypeError('Failed to fetch');
        }
        return {
          type: 'basic',
          status: 200,
          statusText: 'OK',
          redirected: true,
          url: 'http://blocked.test/api/spa-data',
          headers: new Headers(),
          body: { cancel: cancelSpy }
        };
      }) as unknown as typeof fetch;

      const dnrManager = new ScriptManager({
        db,
        configStore,
        chrome: {
          runtime: { id: 'ext-xhr-test' } as unknown as { id: string },
          declarativeNetRequest: {
            updateDynamicRules: vi.fn(async () => undefined),
            updateSessionRules: vi.fn(async () => undefined)
          }
        }
      });

      const backstopErr = await dnrManager
        .executeGmXmlHttpRequest(record, { method: 'GET', url: 'http://public.test/cookies/redirect' }, 'http://public.test/article')
        .catch(err => err as Error & { __wukongErrorKind?: string });
      expect(backstopErr).toBeInstanceOf(Error);
      expect((backstopErr as Error).message).toMatch(/@connect|blocked|host|redirect/i);
      expect((backstopErr as { __wukongErrorKind?: string }).__wukongErrorKind).toBe('api');
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('T2-F20-01: ListenRow toggles data-testid="listen-row" strictly on show()/hide() while keeping children mounted', () => {
    const win = new Window();
    const doc = win.document;
    const host = doc.createElement('section');
    host.id = 'listen-row';
    host.setAttribute('data-testid', 'listen-row');
    doc.body.appendChild(host);

    const view = mountListenRow(host as unknown as HTMLElement, {
      onPause: () => undefined,
      onResume: () => undefined,
      onSpeedChange: () => undefined,
      onStop: () => undefined
    });

    expect(doc.querySelectorAll('[data-testid="listen-row"]').length).toBe(0);
    expect(host.hidden).toBe(true);
    expect(host.querySelector('.wk-listen-title')).not.toBeNull();

    view.show({ title: 'Reading article', engine: 'ondevice', playbackId: 'p1' });
    expect(doc.querySelectorAll('[data-testid="listen-row"]').length).toBe(1);
    expect(host.hidden).toBe(false);

    view.hide();
    expect(doc.querySelectorAll('[data-testid="listen-row"]').length).toBe(0);
    expect(host.hidden).toBe(true);
    expect(host.querySelector('.wk-listen-title')).not.toBeNull();
    view.dispose();
  });

  it('T2-F21-05: Composer guards newly swapped stopButton on trusted Send clicks without blocking synthetic clicks', async () => {
    vi.useFakeTimers();
    const win = new Window();
    const doc = win.document;
    const host = doc.createElement('div');
    doc.body.appendChild(host);

    const onSubmit = vi.fn();
    const onStop = vi.fn();
    let composer!: ReturnType<typeof createComposer>;
    composer = createComposer(host as unknown as HTMLElement, {
      onSubmit: prompt => {
        onSubmit(prompt);
        composer.setWorking(true);
      },
      onStop,
      onMicClick: () => undefined
    });

    // 1. Synthetic click (isTrusted === false) keeps stopButton immediately enabled (0ms)
    composer.setValue('Synthetic prompt');
    composer.sendButton.click();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(composer.stopButton.hidden).toBe(false);
    expect(composer.stopButton.disabled).toBe(false);
    composer.stopButton.click();
    expect(onStop).toHaveBeenCalledTimes(1);

    composer.setWorking(false);

    // 2. Trusted pointer click on sendButton survives Blink's post-click microtask checkpoint before `submit`
    composer.setValue('Trusted double-click prompt');
    const trustedClick = new win.Event('click', { bubbles: true, cancelable: true });
    Object.defineProperty(trustedClick, 'isTrusted', { value: true });
    composer.sendButton.dispatchEvent(trustedClick as unknown as Event);
    await Promise.resolve(); // Simulate Blink microtask checkpoint before default `submit` action
    composer.form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event);

    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(composer.stopButton.hidden).toBe(false);
    expect(composer.stopButton.disabled).toBe(true);

    // Rapid second click hitting stopButton is ignored during guard window
    composer.stopButton.click();
    expect(onStop).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(300);
    expect(composer.stopButton.disabled).toBe(false);
    composer.stopButton.click();
    expect(onStop).toHaveBeenCalledTimes(2);

    composer.dispose();
  });

  it('T2-F22-05: buildTaskExport populates deep-scrubbed summary, steps, and wireExchanges sorted alphabetically', () => {
    const secretKey = 'sk-mock-secret-key-9876543210abcdef';
    const cookieVal = 'mock_secret_session_987654321';

    const artifact = buildTaskExport(
      {
        taskId: 'task-exp-1',
        prompt: `Inspect page with ${secretKey}`,
        provider: 'openai',
        model: 'gpt-4o-mini',
        startedAt: '2026-12-01T10:00:00.000Z',
        cookiesScrubbed: true,
        systems: { h1: 'System prompt' },
        toolSets: { t1: [] },
        startHistory: [],
        turns: [
          {
            turn: 1,
            system_hash: 'h1',
            tool_set_hash: 't1',
            history_count: 0,
            raw_request: {
              method: 'POST',
              url: 'https://api.openai.com/v1/chat/completions',
              headers: { Authorization: `Bearer ${secretKey}`, Cookie: `wk_session=${cookieVal}` },
              body: JSON.stringify({ messages: [] })
            },
            raw_response: {
              status: 200,
              headers: { 'Set-Cookie': `wk_session=${cookieVal}; HttpOnly` },
              body: '{"choices":[]}'
            },
            tool_results: [
              {
                callId: 'tc-1',
                name: 'read_page',
                arguments: {
                  mode: 'structure',
                  token: secretKey,
                  // [CHAL1-6] Deeply nested JSON-stringified cookie entry object must be parsed & scrubbed despite object depth >= 4
                  nested: {
                    raw: JSON.stringify({ name: 'session', value: 'SHORT99', domain: 'example.com', httpOnly: true })
                  }
                },
                resultSummary: `Read page with ${cookieVal}`,
                output: `Read page with ${cookieVal}`,
                isError: false,
                wasTruncated: false,
                totalCharacterCount: 44,
                images: [],
                durationMs: 42
              }
            ]
          },
          {
            turn: 2,
            system_hash: 'h1',
            tool_set_hash: 't1',
            history_count: 2,
            raw_request: {
              method: 'POST',
              url: 'https://api.openai.com/v1/chat/completions',
              headers: { Authorization: `Bearer ${secretKey}` },
              body: JSON.stringify({ messages: [] })
            },
            raw_response: { status: 200, headers: {}, body: '{"choices":[]}' },
            tool_results: []
          }
        ]
      },
      {
        secrets: [secretKey],
        cookies: [{ name: 'wk_session', value: cookieVal }],
        app: { version: '0.1.0', platform: 'chrome-extension' },
        now: () => new Date('2026-12-01T10:01:00.000Z')
      }
    );

    expect(artifact.json).not.toContain(secretKey);
    expect(artifact.json).not.toContain(cookieVal);
    expect(artifact.json).not.toContain('SHORT99');
    expect(artifact.json).not.toContain('Set-Cookie');

    const parsed = parseTaskExport(artifact.json);
    const topKeys = Object.keys(parsed);
    expect(topKeys).toEqual([...topKeys].sort());
    expect(parsed.summary).toMatchObject({
      taskId: 'task-exp-1',
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      turnCount: 2,
      stepCount: 1
    });
    expect(parsed.summary.prompt).not.toContain(secretKey);
    expect(parsed.steps).toHaveLength(1);
    expect(parsed.steps[0]?.toolName).toBe('read_page');
    expect(parsed.steps[0]?.summary).not.toContain(cookieVal);
    expect(JSON.stringify(parsed.steps[0]?.arguments)).not.toContain('SHORT99');
    expect(JSON.stringify(parsed.steps[0]?.arguments)).toContain('[cookie]');
    expect(parsed.wireExchanges).toEqual([
      { method: 'POST', status: 200, turn: 1, url: 'https://api.openai.com/v1/chat/completions' },
      { method: 'POST', status: 200, turn: 2, url: 'https://api.openai.com/v1/chat/completions' }
    ]);
  });
});
