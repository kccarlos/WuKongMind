import { readFileSync } from 'node:fs';
import { type BrowserContext, type Download, type Page, expect } from 'playwright/test';
import type { MockForumServer, MockSuite } from '../fixtures';
import type { ExtensionHarness } from './extension-harness';
import { goldRingLocator, sidepanelLocators } from './selectors';

export const NETWORK_HOOK_CONTENT_SCRIPT_ID = 'wk-network-hook-main';

/**
 * Waits until the always-on MAIN-world network hook is registered (`registered: true`, Developer Mode on)
 * or unregistered (`registered: false`). Seed `general.developerMode` first; the service worker follows
 * the storage change asynchronously, so tabs opened before this resolves may miss document-start capture.
 */
export async function waitForNetworkHookRegistration(harness: ExtensionHarness, registered: boolean, timeoutMs = 10_000): Promise<void> {
  await expect
    .poll(
      async () => {
        const sw = await harness.getServiceWorker();
        return sw.evaluate(async id => {
          const scripts = await chrome.scripting.getRegisteredContentScripts({ ids: [id] });
          return scripts.some(script => script.id === id);
        }, NETWORK_HOOK_CONTENT_SCRIPT_ID);
      },
      { timeout: timeoutMs }
    )
    .toBe(registered);
}

export interface SwResponse<T = unknown> {
  readonly success: boolean;
  readonly data?: T;
  readonly error?: string;
  readonly code?: string;
}

export interface ProviderSecretPatch {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly vertexProject?: string;
  readonly vertexRegion?: string;
}

export interface ModelRoleSelection {
  readonly providerId: string;
  readonly modelId: string;
}

export interface SeedAgentOptions {
  readonly general?: Readonly<Record<string, unknown>>;
  readonly roles?: Readonly<Record<string, unknown>>;
  readonly safety?: Readonly<Record<string, unknown>>;
  readonly voice?: Readonly<Record<string, unknown>>;
  readonly secrets?: Readonly<Record<string, ProviderSecretPatch>>;
  readonly consentedProviders?: readonly string[];
  readonly voiceConsent?: Readonly<Record<string, string>>;
  readonly flags?: Readonly<Record<string, unknown>>;
  readonly includeOpenAi?: boolean;
  readonly includeAnthropic?: boolean;
  readonly includeGemini?: boolean;
  readonly includeOllama?: boolean;
  readonly includeLmStudio?: boolean;
  readonly includeOpenRouter?: boolean;
  readonly includeVertex?: boolean;
}

export const EXPECTED_IDB_STORES = [
  'conversations',
  'savedAnswers',
  'tasks',
  'scripts',
  'scriptVersions',
  'requireCache',
  'gmStorage',
  'gmAiCache',
  'summaryCache',
  'siteStates',
  'watchedTopics',
  'auditLog',
  'workspaceFiles'
] as const;

export const DEFAULT_SYNC_GENERAL: Readonly<Record<string, unknown>> = Object.freeze({
  locale: 'en',
  theme: 'light',
  developerMode: false,
  termsVersionAccepted: 1,
  readingLanguage: '',
  systemPrompt: '',
  agentGoldEdge: true
});

export const DEFAULT_SYNC_ROLES: Readonly<Record<string, unknown>> = Object.freeze({
  agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
  summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
  scripts: { providerId: 'openai', modelId: 'gpt-4o-mini' },
  favorites: [],
  customModels: {}
});

export const DEFAULT_SYNC_SAFETY: Readonly<Record<string, unknown>> = Object.freeze({
  agentConfirmBeforeWrites: true,
  agentSaveScriptsWithoutAsking: false,
  agentShareCookieValues: false,
  agentPageToolsEnabled: true,
  browserScriptsEnabled: true,
  browserScriptsAIEnabled: true,
  checkScriptUpdatesEnabled: true,
  forumRateLimitingEnabled: true,
  forumRequestPace: 'balanced',
  watchAutoRefreshSummaries: true,
  saveFailedTasksForFeedback: false,
  browserAgentMaxSteps: 30,
  browserAgentTruncationLimit: 20_000,
  agentMaxTopicReads: 8,
  agentReadLimit: 30_000,
  forumContextLimit: 30_000,
  summaryBatchLimit: 55_000
});

export const DEFAULT_SYNC_VOICE: Readonly<Record<string, unknown>> = Object.freeze({
  provider: 'aistudio',
  voiceName: 'Sulafat',
  answerLength: 'normal',
  eyesFree: 'auto',
  ttsEngine: 'automatic',
  ttsVoice: 'Kore',
  idleTimeoutSeconds: 20,
  sessionLimitMinutes: 15,
  dailyLimitMinutes: 30,
  groundsOnScreenReference: true,
  groundsOnDwell: true
});

export const DEFAULT_LOCAL_FLAGS: Readonly<Record<string, unknown>> = Object.freeze({
  allSitesGranted: false,
  onboardingCompleted: true,
  voiceEnabled: false,
  didMigrateConfirmBeforeWritesDefault: true
});

export async function seedConfiguredAgent(harness: ExtensionHarness, suite: MockSuite, options: SeedAgentOptions = {}): Promise<void> {
  const now = '2026-06-01T00:00:00.000Z';
  const secrets: Record<string, ProviderSecretPatch> = {};

  if (options.includeOpenAi !== false) {
    secrets.openai = { apiKey: 'sk-mock-openai-key', baseUrl: `${suite.ai.origin}/v1` };
  }
  if (options.includeAnthropic) {
    secrets.anthropic = { apiKey: 'sk-ant-mock-key', baseUrl: `${suite.ai.origin}/v1` };
  }
  if (options.includeGemini) {
    secrets.gemini = { apiKey: 'mock-gemini-key', baseUrl: `${suite.ai.origin}/v1beta` };
  }
  if (options.includeOllama) {
    secrets.ollama = { baseUrl: suite.ai.origin };
  }
  if (options.includeLmStudio) {
    secrets.lmstudio = { baseUrl: `${suite.ai.origin}/v1` };
  }
  if (options.includeOpenRouter) {
    secrets.openrouter = { apiKey: 'sk-or-mock-key', baseUrl: `${suite.ai.origin}/v1` };
  }
  if (options.includeVertex) {
    secrets.vertexai = {
      apiKey: 'mock-vertex-key',
      baseUrl: `${suite.ai.origin}/v1`,
      vertexProject: 'mock-proj',
      vertexRegion: 'us-central1'
    };
  }
  if (options.secrets) {
    for (const [providerId, secret] of Object.entries(options.secrets)) {
      secrets[providerId] = { ...secrets[providerId], ...secret };
    }
  }

  const consentedList =
    options.consentedProviders ?? Object.keys(secrets).filter(id => id !== 'ollama' && id !== 'lmstudio' && id !== 'chromeBuiltin');

  const providerConsent: Record<string, { status: 'allowed'; timestamp: string }> = {};
  for (const providerId of consentedList) {
    providerConsent[providerId] = { status: 'allowed', timestamp: now };
  }

  await harness.seedStorage({
    sync: {
      wk_sync_general: {
        ...DEFAULT_SYNC_GENERAL,
        ...options.general
      },
      wk_sync_roles: {
        ...DEFAULT_SYNC_ROLES,
        ...options.roles
      },
      wk_sync_safety: {
        ...DEFAULT_SYNC_SAFETY,
        ...options.safety
      },
      wk_sync_voice: {
        ...DEFAULT_SYNC_VOICE,
        ...options.voice
      }
    },
    local: {
      wk_local_secrets: secrets,
      wk_local_consent: {
        providers: providerConsent,
        voice: options.voiceConsent ?? {}
      },
      wk_local_flags: {
        ...DEFAULT_LOCAL_FLAGS,
        ...options.flags
      }
    }
  });
}

export async function askInSidePanel(sidepanel: Page, prompt: string): Promise<void> {
  const ui = sidepanelLocators(sidepanel);
  await expect(ui.composerInput).toBeVisible();
  await ui.composerInput.fill(prompt);
  await ui.composerSend.click();
}

export async function askAndWaitForDone(sidepanel: Page, prompt: string, timeoutMs = 20_000): Promise<void> {
  await askInSidePanel(sidepanel, prompt);
  await expect(goldRingLocator(sidepanel, 'done')).toBeVisible({ timeout: timeoutMs });
}

export async function approveConfirmationCard(sidepanel: Page, timeoutMs = 15_000): Promise<void> {
  const ui = sidepanelLocators(sidepanel);
  await expect(ui.confirmationCard).toBeVisible({ timeout: timeoutMs });
  await expect(goldRingLocator(sidepanel, 'needsYou')).toBeVisible({ timeout: timeoutMs });
  const allowBtn = ui.confirmationCard.getByRole('button', { name: /^(?:allow|approve|confirm|continue|send|run)$/i }).first();
  await expect(allowBtn).toBeVisible();
  await allowBtn.click();
}

export async function approveConsentDialog(sidepanel: Page, timeoutMs = 15_000): Promise<void> {
  const ui = sidepanelLocators(sidepanel);
  await expect(ui.consentDialog).toBeVisible({ timeout: timeoutMs });
  const allowBtn = ui.consentDialog.getByRole('button', { name: /^(?:allow|accept|continue|agree)$/i }).first();
  await expect(allowBtn).toBeVisible();
  await allowBtn.click();
}

export async function actOnScriptReviewSheet(
  sidepanel: Page,
  action: 'enable' | 'disabled' | 'update' | 'cancel' = 'enable',
  timeoutMs = 15_000
): Promise<void> {
  const ui = sidepanelLocators(sidepanel);
  await expect(ui.scriptReviewSheet).toBeVisible({ timeout: timeoutMs });
  const pattern =
    action === 'disabled'
      ? /keep off|add,\s*keep off|disabled/i
      : action === 'update'
        ? /update|approve/i
        : action === 'cancel'
          ? /cancel|close|reject/i
          : /add and turn on|save|approve|allow/i;
  const btn = ui.scriptReviewSheet.getByRole('button', { name: pattern }).first();
  await expect(btn).toBeVisible();
  await btn.click();
  await expect(ui.scriptReviewSheet).toBeHidden({ timeout: timeoutMs });
}

export async function requireUserScriptsEnabled(harness: ExtensionHarness): Promise<void> {
  const res = await harness.tryEnableAllowUserScripts();
  expect(res.available, `Expected chrome.userScripts to be enabled (${res.reason ?? 'no reason'})`).toBe(true);
}

export async function readIdbStore<T = Record<string, unknown>>(page: Page, storeName: string): Promise<T[]> {
  return page.evaluate(
    async ({ dbName, store }) => {
      if (typeof indexedDB.databases === 'function') {
        const dbs = await indexedDB.databases();
        if (!dbs.some(d => d.name === dbName)) {
          return [];
        }
      }
      return new Promise<unknown[]>((resolveDb, rejectDb) => {
        let settled = false;
        let abortedUpgrade = false;
        let dbRef: IDBDatabase | null = null;
        const finishResolve = (rows: unknown[]): void => {
          if (settled) {
            return;
          }
          settled = true;
          dbRef?.close();
          resolveDb(rows);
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
            finishResolve([]);
            return;
          }
          finishReject(req.error ?? new Error(`Failed to open ${dbName}`));
        };
        req.onsuccess = () => {
          const db = req.result;
          dbRef = db;
          try {
            if (!db.objectStoreNames.contains(store)) {
              finishResolve([]);
              return;
            }
            const tx = db.transaction(store, 'readonly');
            tx.onerror = () => finishReject(tx.error ?? new Error(`Transaction failed reading store ${store}`));
            tx.onabort = () => finishReject(tx.error ?? new Error(`Transaction aborted reading store ${store}`));
            const getAllReq = tx.objectStore(store).getAll();
            getAllReq.onerror = () => finishReject(getAllReq.error ?? new Error(`Failed to read store ${store}`));
            getAllReq.onsuccess = () => {
              const rows = Array.isArray(getAllReq.result) ? getAllReq.result : [];
              finishResolve(rows);
            };
          } catch (err) {
            finishReject(err);
          }
        };
      });
    },
    { dbName: 'wukongmind_db', store: storeName }
  ) as Promise<T[]>;
}

export async function inspectIdbSchema(page: Page): Promise<{ readonly version: number; readonly stores: string[] }> {
  return page.evaluate(async dbName => {
    if (typeof indexedDB.databases === 'function') {
      const dbs = await indexedDB.databases();
      if (!dbs.some(d => d.name === dbName)) {
        return { version: 0, stores: [] };
      }
    }
    return new Promise<{ version: number; stores: string[] }>((resolveDb, rejectDb) => {
      let settled = false;
      let abortedUpgrade = false;
      let dbRef: IDBDatabase | null = null;
      const finishResolve = (result: { version: number; stores: string[] }): void => {
        if (settled) {
          return;
        }
        settled = true;
        dbRef?.close();
        resolveDb(result);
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
          finishResolve({ version: 0, stores: [] });
          return;
        }
        finishReject(req.error ?? new Error(`Failed to open ${dbName}`));
      };
      req.onsuccess = () => {
        const db = req.result;
        dbRef = db;
        try {
          finishResolve({
            version: db.version,
            stores: Array.from(db.objectStoreNames).sort()
          });
        } catch (err) {
          finishReject(err);
        }
      };
    });
  }, 'wukongmind_db');
}

export async function putIdbRecord(page: Page, storeName: string, value: Record<string, unknown>): Promise<void> {
  await page.evaluate(
    async ({ dbName, store, record }) => {
      if (typeof indexedDB.databases === 'function') {
        const dbs = await indexedDB.databases();
        if (!dbs.some(d => d.name === dbName)) {
          throw new Error(`IndexedDB database "${dbName}" does not exist`);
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
            finishReject(new Error(`IndexedDB database "${dbName}" was not initialized`));
            return;
          }
          finishReject(req.error ?? new Error(`Failed to open ${dbName}`));
        };
        req.onsuccess = () => {
          const db = req.result;
          dbRef = db;
          try {
            if (!db.objectStoreNames.contains(store)) {
              finishReject(new Error(`IndexedDB store "${store}" does not exist in ${dbName}`));
              return;
            }
            const tx = db.transaction(store, 'readwrite');
            tx.onerror = () => finishReject(tx.error ?? new Error(`Transaction failed putting record in ${store}`));
            tx.onabort = () => finishReject(tx.error ?? new Error(`Transaction aborted putting record in ${store}`));
            tx.oncomplete = () => finishResolve();
            const putReq = tx.objectStore(store).put(record);
            putReq.onerror = () => finishReject(putReq.error ?? new Error(`Failed to put record in ${store}`));
          } catch (err) {
            finishReject(err);
          }
        };
      });
    },
    { dbName: 'wukongmind_db', store: storeName, record: value }
  );
}

const STRIPPED_PROXY_REQUEST_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'accept-encoding',
  'transfer-encoding',
  'keep-alive',
  'upgrade'
]);

export async function routeExternalForumHostToMock(context: BrowserContext, urlPattern: string, mockForum: MockForumServer): Promise<void> {
  await context.route(urlPattern, async route => {
    const request = route.request();
    const incoming = new URL(request.url());
    const targetUrl = mockForum.url(`${incoming.pathname}${incoming.search}`);
    const method = request.method().toUpperCase();
    const forwardHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(request.headers())) {
      if (key.startsWith(':') || STRIPPED_PROXY_REQUEST_HEADERS.has(key.toLowerCase())) {
        continue;
      }
      forwardHeaders[key] = value;
    }

    const rawBody = method !== 'GET' && method !== 'HEAD' ? request.postDataBuffer() : null;
    const requestInit: RequestInit = {
      method,
      headers: forwardHeaders
    };
    if (rawBody !== null) {
      requestInit.body = new Uint8Array(rawBody);
    }

    const upstream = await fetch(targetUrl, requestInit);
    const body = Buffer.from(await upstream.arrayBuffer());
    const headers: Record<string, string> = {};
    upstream.headers.forEach((value, key) => {
      if (key.toLowerCase() !== 'transfer-encoding') {
        headers[key] = value;
      }
    });
    await route.fulfill({
      status: upstream.status,
      headers,
      body
    });
  });
}

const RESERVED_CONSENT_KEYS = new Set(['providers', 'voice', '__proto__', 'constructor', 'prototype']);

export function readConsentRecord(
  localStorageData: Record<string, unknown>,
  providerId: string
): { readonly status?: string; readonly timestamp?: string } | undefined {
  if (!providerId || RESERVED_CONSENT_KEYS.has(providerId)) {
    return undefined;
  }
  if (!Object.hasOwn(localStorageData, 'wk_local_consent')) {
    return undefined;
  }
  const consent = localStorageData.wk_local_consent;
  if (!consent || typeof consent !== 'object' || Array.isArray(consent)) {
    return undefined;
  }
  const consentRecord = consent as Record<string, unknown>;
  if (Object.hasOwn(consentRecord, 'providers')) {
    const providers = consentRecord.providers;
    if (providers && typeof providers === 'object' && !Array.isArray(providers)) {
      const providersRecord = providers as Record<string, unknown>;
      if (Object.hasOwn(providersRecord, providerId)) {
        const nested = providersRecord[providerId];
        if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
          return nested as { readonly status?: string; readonly timestamp?: string };
        }
      }
      return undefined;
    }
  }
  if (Object.hasOwn(consentRecord, providerId)) {
    const direct = consentRecord[providerId];
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as { readonly status?: string; readonly timestamp?: string };
    }
  }
  return undefined;
}

export async function readDownloadUtf8(download: Download): Promise<{ readonly filename: string; readonly text: string }> {
  const filePath = await download.path();
  if (!filePath) {
    throw new Error('Expected Playwright download to provide a local file path');
  }
  return {
    filename: download.suggestedFilename(),
    text: readFileSync(filePath, 'utf8')
  };
}

export function getExtensionOnlyErrors(harness: ExtensionHarness): {
  readonly pageErrors: string[];
  readonly consoleErrors: string[];
} {
  const extPrefix = `chrome-extension://${harness.extensionId}`;
  return {
    pageErrors: harness.pageErrors.filter(entry => entry.includes(extPrefix)),
    consoleErrors: harness.consoleErrors.filter(entry => entry.includes(extPrefix))
  };
}

export function assertNoHarnessErrors(harness: ExtensionHarness): void {
  expect(harness.pageErrors).toEqual([]);
  expect(harness.consoleErrors).toEqual([]);
}

export function findInvalidGeminiSchemaViolations(node: unknown, path = 'tools'): string[] {
  const visited = new WeakSet<object>();
  const violations: string[] = [];

  const walk = (current: unknown, currentPath: string): void => {
    if (!current || typeof current !== 'object') {
      return;
    }
    if (visited.has(current)) {
      return;
    }
    visited.add(current);

    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i += 1) {
        walk(current[i], `${currentPath}[${i}]`);
      }
      return;
    }

    const record = current as Record<string, unknown>;
    const typeValue = typeof record.type === 'string' ? record.type : undefined;
    if (typeValue && typeValue.toUpperCase() === 'OBJECT') {
      const props = record.properties;
      if (props !== undefined && (typeof props !== 'object' || props === null || Array.isArray(props) || Object.keys(props).length === 0)) {
        violations.push(`${currentPath}.properties (empty OBJECT properties)`);
      }
    }

    for (const [key, value] of Object.entries(record)) {
      if (key === 'additionalProperties') {
        violations.push(`${currentPath}.additionalProperties`);
      }
      if (key === 'parameters' && value && typeof value === 'object' && !Array.isArray(value)) {
        const paramRecord = value as Record<string, unknown>;
        if (Object.keys(paramRecord).length === 0) {
          violations.push(`${currentPath}.parameters (empty object)`);
        }
      }
      if (key === 'type' && typeof value === 'string' && value !== value.toUpperCase()) {
        violations.push(`${currentPath}.type=${value} (expected uppercase)`);
      }
      walk(value, `${currentPath}.${key}`);
    }
  };

  walk(node, path);
  return violations;
}

export const LEARNED_COMMUNITY_READER_JS = `(() => {
  const mc = document.modelContext || navigator.modelContext;
  if (!mc || typeof mc.registerTool !== 'function') {
    return;
  }
  const extractThreadId = url => {
    const m = String(url || location.href).match(/thread-(\\d+)/);
    return m ? m[1] : '101';
  };
  const normalizeUrl = rawUrl => new URL(String(rawUrl || ''), location.origin).href;
  mc.registerTool({
    name: 'read_topic',
    description: 'Read a Mock Community discussion thread',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        topic_id: { type: 'string' }
      }
    },
    annotations: { readOnlyHint: true },
    execute: async input => {
      const id = (input && input.topic_id) ? String(input.topic_id) : extractThreadId(input && input.url);
      const res = await fetch('/community/api/threads/' + encodeURIComponent(id));
      const data = await res.json();
      return {
        shape: {
          id: data.id,
          title: data.title,
          url: normalizeUrl('/community/thread-' + data.id),
          posts: (data.posts || []).map(p => ({
            number: p.floor,
            author: p.user,
            body: p.text,
            date: p.created
          }))
        },
        page: 1,
        total_pages: 1
      };
    }
  });
  mc.registerTool({
    name: 'list_latest',
    description: 'List latest Mock Community threads',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    execute: async () => {
      const res = await fetch('/community/api/list');
      const data = await res.json();
      return {
        shape: {
          items: (data.items || []).map(t => ({
            id: t.id,
            title: t.title,
            url: normalizeUrl(t.url),
            author: t.author,
            replies: t.replies,
            updatedAt: t.updated_at
          }))
        }
      };
    }
  });
  mc.registerTool({
    name: 'search_forum',
    description: 'Search Mock Community threads',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query']
    },
    annotations: { readOnlyHint: true },
    execute: async input => {
      const q = encodeURIComponent(String((input && input.query) || ''));
      const res = await fetch('/community/api/search?q=' + q);
      const data = await res.json();
      return {
        shape: {
          items: (data.items || []).map(t => ({
            id: t.id,
            title: t.title,
            url: normalizeUrl(t.url),
            author: t.author,
            replies: t.replies,
            updatedAt: t.updated_at
          }))
        }
      };
    }
  });
})();`;

export interface ExtractedToolMessage {
  readonly toolCallId?: string;
  readonly text: string;
}

function extractTextFromContentParts(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const chunks: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      chunks.push(part);
      continue;
    }
    if (!part || typeof part !== 'object') {
      continue;
    }
    const rec = part as { readonly type?: unknown; readonly text?: unknown };
    if (typeof rec.text === 'string' && (rec.type === undefined || rec.type === 'text' || rec.type === 'output_text')) {
      chunks.push(rec.text);
    }
  }
  return chunks.join('\n');
}

export function extractToolMessageEntries(requestJson: unknown): ExtractedToolMessage[] {
  if (!requestJson || typeof requestJson !== 'object') {
    return [];
  }
  const root = requestJson as { readonly messages?: unknown; readonly contents?: unknown };
  const entries: ExtractedToolMessage[] = [];

  if (Array.isArray(root.messages)) {
    for (const raw of root.messages) {
      if (!raw || typeof raw !== 'object') {
        continue;
      }
      const msg = raw as {
        readonly role?: unknown;
        readonly content?: unknown;
        readonly tool_call_id?: unknown;
      };
      if (msg.role === 'tool') {
        const text = extractTextFromContentParts(msg.content);
        const toolCallId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : undefined;
        entries.push(toolCallId !== undefined ? { toolCallId, text } : { text });
      } else if (msg.role === 'user' && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== 'object') {
            continue;
          }
          const rec = block as {
            readonly type?: unknown;
            readonly tool_use_id?: unknown;
            readonly content?: unknown;
          };
          if (rec.type === 'tool_result') {
            const text = extractTextFromContentParts(rec.content);
            const toolCallId = typeof rec.tool_use_id === 'string' ? rec.tool_use_id : undefined;
            entries.push(toolCallId !== undefined ? { toolCallId, text } : { text });
          }
        }
      }
    }
  }

  if (Array.isArray(root.contents)) {
    for (const raw of root.contents) {
      if (!raw || typeof raw !== 'object') {
        continue;
      }
      const item = raw as { readonly parts?: unknown };
      if (!Array.isArray(item.parts)) {
        continue;
      }
      for (const part of item.parts) {
        if (!part || typeof part !== 'object') {
          continue;
        }
        const fnResp = (part as { readonly functionResponse?: unknown }).functionResponse;
        if (!fnResp || typeof fnResp !== 'object') {
          continue;
        }
        const rec = fnResp as { readonly id?: unknown; readonly response?: unknown };
        const text = rec.response === undefined ? '' : typeof rec.response === 'string' ? rec.response : JSON.stringify(rec.response);
        const toolCallId = typeof rec.id === 'string' ? rec.id : undefined;
        entries.push(toolCallId !== undefined ? { toolCallId, text } : { text });
      }
    }
  }

  return entries;
}

export function getToolMessagesFromRequest(requestJson: unknown): string[] {
  return extractToolMessageEntries(requestJson).map(entry => entry.text);
}

export function getToolMessageByCallId(requestJson: unknown, toolCallId: string): string | undefined {
  const entries = extractToolMessageEntries(requestJson);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.toolCallId === toolCallId) {
      return entry.text;
    }
  }
  return undefined;
}

const PAGE_CONTEXT_BLOCK_RE = /<page_context\b[^>]*>[\s\S]*?<\/page_context>/i;

export function extractLatestPageContext(requestJson: unknown): string {
  if (!requestJson || typeof requestJson !== 'object') {
    return '';
  }
  const root = requestJson as { readonly messages?: unknown; readonly contents?: unknown };

  if (Array.isArray(root.messages)) {
    for (let i = root.messages.length - 1; i >= 0; i -= 1) {
      const raw = root.messages[i];
      if (!raw || typeof raw !== 'object') {
        continue;
      }
      const msg = raw as { readonly role?: unknown; readonly content?: unknown };
      if (msg.role !== 'user') {
        continue;
      }
      const userText = extractTextFromContentParts(msg.content);
      const match = userText.match(PAGE_CONTEXT_BLOCK_RE);
      if (match?.[0]) {
        return match[0];
      }
    }
  }

  if (Array.isArray(root.contents)) {
    for (let i = root.contents.length - 1; i >= 0; i -= 1) {
      const raw = root.contents[i];
      if (!raw || typeof raw !== 'object') {
        continue;
      }
      const item = raw as { readonly role?: unknown; readonly parts?: unknown };
      if (item.role !== undefined && item.role !== 'user') {
        continue;
      }
      if (!Array.isArray(item.parts)) {
        continue;
      }
      const textParts: string[] = [];
      for (const part of item.parts) {
        if (part && typeof part === 'object' && typeof (part as { readonly text?: unknown }).text === 'string') {
          textParts.push((part as { readonly text: string }).text);
        }
      }
      const match = textParts.join('\n').match(PAGE_CONTEXT_BLOCK_RE);
      if (match?.[0]) {
        return match[0];
      }
    }
  }

  return '';
}
