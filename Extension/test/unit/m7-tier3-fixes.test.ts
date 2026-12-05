// Unit regression suite for M7 Tier 3 product fixes (F-T3-1 through F-T3-7).

import fs from 'node:fs';
import path from 'node:path';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAgentLoop } from '@/background/agent-loop';
import { type ChromeUserScriptsManagerApiLike, ScriptManager } from '@/background/script-manager';
import type { TaskService } from '@/background/task-service';
import { type ToolExecutionContext, ToolRegistry } from '@/background/tool-registry';
import { registerAllM3Tools } from '@/background/tools';
import { resolveCurrentSite } from '@/background/tools/forum-tools';
import type { AgentHttpClient } from '@/background/tools';
import { createOutsidePageToolGroup } from '@/background/tools/outside-page-tools';
import { registerM5VoiceExtensions } from '@/background/voice-bridge';
import type { WatchScheduler } from '@/background/watch-scheduler';
import { ProviderRegistry } from '@/services/ai/provider-registry';
import { createSiteRegistry } from '@/services/sites/site-registry';
import { ConfigStore, toPublicConfigSnapshot } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import { WorkspaceStore } from '@/services/storage/workspace-store';
import { createModelsSection } from '@/settings/sections/models-section';
import { createProvidersSection } from '@/settings/sections/providers-section';
import { initSettings } from '@/settings/settings';
import type { SettingsChromeApi, SettingsContext } from '@/settings/types';
import { GM_LIFECYCLE_MESSAGE_TYPE, GM_RPC_MESSAGE_TYPE, isGmRpcEnvelope } from '@/shared/scripts';
import { getBuiltInToolDefinition } from '@/shared/tools/tool-definitions';
import type {
  AIStreamEvent,
  ExtensionConfig,
  PageContext,
  ProviderId,
  PublicConfigSnapshot,
  ResponseEnvelope,
  StoredTaskRecord,
  SyncRolesConfig
} from '@/shared/types';
import {
  DEFAULT_LOCAL_CONSENT_STATE,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG,
  PROVIDER_IDS
} from '@/shared/types';
import type { VoiceRuntimeEvent } from '@/shared/types/voice';
import { encodeLiveBriefingFrame } from '@/shared/voice';
import { capSpokenResult } from '@/shared/voice/live-protocol';
import { initSidePanel } from '@/sidepanel/sidepanel';
import { mountSiteInspectorView } from '@/sidepanel/views/DeveloperViews';
import { createFakeStorageHarness } from './_helpers/fake-storage';

function requireToolDef(name: string) {
  const def = getBuiltInToolDefinition(name);
  if (!def) {
    throw new Error(`Missing built-in tool definition: ${name}`);
  }
  return def;
}

function makeDefaultConfig(overrides?: Partial<ExtensionConfig>): ExtensionConfig {
  return {
    general: { ...structuredClone(DEFAULT_SYNC_GENERAL_CONFIG), termsVersionAccepted: 1 },
    roles: structuredClone(DEFAULT_SYNC_ROLES_CONFIG),
    safety: structuredClone(DEFAULT_SYNC_SAFETY_CONFIG),
    voice: structuredClone(DEFAULT_SYNC_VOICE_CONFIG),
    secrets: {},
    consent: structuredClone(DEFAULT_LOCAL_CONSENT_STATE),
    flags: structuredClone(DEFAULT_LOCAL_FLAGS_STATE),
    ...overrides
  };
}

function makeTestLimits() {
  return {
    browserAgentMaxSteps: 10,
    browserAgentTruncationLimit: 20_000,
    agentMaxTopicReads: 8,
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

function makeConfigStore() {
  const storage = createFakeStorageHarness();
  return new ConfigStore({
    sync: storage.sync,
    local: storage.local,
    session: storage.session,
    onChanged: null
  });
}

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
    async execute<T = unknown>() {
      return [{ documentId: 'doc-1', frameId: 0, result: true as T }] as chrome.userScripts.InjectionResult<T>[];
    }
  };
}

describe('M7 Tier 3 Fixes (F-T3-1 through F-T3-7)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  // -------------------------------------------------------------------------
  // F-T3-1: Settings Models & Providers section landmark/label semantics
  // -------------------------------------------------------------------------
  describe('F-T3-1: Settings Models & Providers sections do not shadow input labels', () => {
    it('omits aria-labelledby and aria-label on #section-models and #section-providers while keeping heading and input label associations', () => {
      const win = new Window({ url: 'chrome-extension://test/settings.html' });
      cleanups.push(() => {
        win.close();
      });
      const doc = win.document as unknown as Document;
      const cfg = toPublicConfigSnapshot(makeDefaultConfig());

      const fakeCtx: SettingsContext = {
        doc,
        chromeApi: undefined,
        getConfig: () => cfg,
        setConfig: () => {},
        sendMessage: async <T>() => ({ success: true, data: {} as T }),
        reloadAll: async () => {},
        saveAllSettings: async () => true,
        openScriptReview: () => {},
        showUndoToast: () => {},
        announceStatus: () => {},
        announceAlert: () => {},
        notifyModelsDiscovered: () => {},
        getDiscoveredModels: () => [],
        notifyFavoritesChanged: () => {},
        onLocaleUpdatedLocally: () => {},
        getUsableProviders: () => PROVIDER_IDS,
        notifyProvidersChanged: () => {},
        openProvider: () => {}
      };

      const modelsSec = createModelsSection(fakeCtx);
      const providersSec = createProvidersSection(fakeCtx);
      doc.body.append(modelsSec.element, providersSec.element);
      modelsSec.updateLabels();
      providersSec.updateLabels();

      expect(modelsSec.element.getAttribute('aria-labelledby')).toBeNull();
      expect(modelsSec.element.getAttribute('aria-label')).toBeNull();
      expect(providersSec.element.getAttribute('aria-labelledby')).toBeNull();
      expect(providersSec.element.getAttribute('aria-label')).toBeNull();

      const heading = doc.getElementById('wk-heading-models');
      expect(heading?.tagName).toBe('H2');
      const agentModelLabel = doc.querySelector('label[for="wk-agent-model"]');
      const agentModelInput = doc.getElementById('wk-agent-model');
      expect(agentModelLabel).not.toBeNull();
      expect(agentModelInput?.tagName).toBe('INPUT');
    });
  });

  // -------------------------------------------------------------------------
  // F-T3-2: First-run Agent role auto-default on usable provider save
  // -------------------------------------------------------------------------
  const listedModels = {
    current: [
      { id: 'gpt-5.2', createdAt: '2026-09-01T00:00:00.000Z' },
      { id: 'gpt-5-mini', createdAt: '2026-06-01T00:00:00.000Z' }
    ] as Array<{ id: string; createdAt: string }>
  };

  describe('F-T3-2: saveAllSettings auto-populates roles.agent on first usable provider save', () => {
    function mountSettingsTestRig(initialConfig: ExtensionConfig) {
      const win = new Window({ url: 'chrome-extension://test/settings.html' });
      cleanups.push(() => {
        win.close();
      });
      const doc = win.document as unknown as Document;
      doc.body.innerHTML = '<div id="settings-root"></div>';

      let configState = structuredClone(initialConfig);
      const syncPayloads: Array<Record<string, unknown>> = [];

      const chromeApi: SettingsChromeApi = {
        runtime: {
          sendMessage: async (msg: unknown): Promise<ResponseEnvelope<unknown>> => {
            const req = msg as { action: string; payload?: unknown };
            if (req.action === 'getConfig') {
              return { success: true, data: toPublicConfigSnapshot(configState) };
            }
            if (req.action === 'updateLocalSecrets') {
              const p = req.payload as { providerId: ProviderId; secret: { apiKey?: string; baseUrl?: string } };
              configState = {
                ...configState,
                secrets: {
                  ...configState.secrets,
                  [p.providerId]: {
                    ...(configState.secrets[p.providerId] ?? {}),
                    ...p.secret
                  }
                }
              };
              return { success: true, data: toPublicConfigSnapshot(configState) };
            }
            if (req.action === 'updateSyncConfig') {
              const patch = req.payload as Record<string, unknown>;
              syncPayloads.push(structuredClone(patch));
              if (patch.roles) {
                configState = { ...configState, roles: patch.roles as SyncRolesConfig };
              }
              return { success: true, data: toPublicConfigSnapshot(configState) };
            }
            if (req.action === 'listModels') {
              // Recorded OpenAI-shaped list, newest first, as the provider's live list endpoint returns it.
              return { success: true, data: { providerId: 'openai', source: 'live', fromCache: false, models: listedModels.current } };
            }
            if (req.action === 'syncDnrRules') {
              return { success: true, data: {} };
            }
            if (req.action === 'listUserScripts' || req.action === 'listAuditLog' || req.action === 'listSites') {
              return { success: true, data: [] };
            }
            return { success: true, data: {} };
          }
        }
      };

      const clickSaveAndFlush = async (): Promise<void> => {
        const saveBtn = doc.querySelector('#section-providers button.wk-btn-primary') as HTMLButtonElement | null;
        if (!saveBtn) {
          throw new Error('Missing Save settings button');
        }
        saveBtn.click();
        await new Promise(resolve => setTimeout(resolve, 25));
      };

      return {
        win,
        doc,
        chromeApi,
        getConfig: () => configState,
        syncPayloads,
        clickSaveAndFlush
      };
    }

    it('auto-populates roles.agent when saving a first BYOK API key with roles.agent === null', async () => {
      const rig = mountSettingsTestRig(makeDefaultConfig());
      const handle = initSettings({ doc: rig.doc, chrome: rig.chromeApi });
      cleanups.push(() => handle.dispose());
      await handle.ready;

      const apiKeyInput = rig.doc.getElementById('wk-api-key-input') as HTMLInputElement;
      apiKeyInput.value = 'sk-first-run-test-key';
      await rig.clickSaveAndFlush();

      expect(rig.getConfig().roles.agent).toEqual({
        providerId: 'openai',
        modelId: 'gpt-5.2'
      });
      const agentProviderSelect = rig.doc.getElementById('wk-agent-provider') as HTMLSelectElement;
      const agentModelInput = rig.doc.getElementById('wk-agent-model') as HTMLInputElement;
      expect(agentProviderSelect.value).toBe('openai');
      expect(agentModelInput.value).toBe('gpt-5.2');
    });

    it('leaves roles.agent unset (no invented model ID) when the provider list has no model', async () => {
      const rig = mountSettingsTestRig(makeDefaultConfig());
      const handle = initSettings({ doc: rig.doc, chrome: rig.chromeApi });
      cleanups.push(() => handle.dispose());
      await handle.ready;
      const kept = listedModels.current;
      listedModels.current = [];
      try {
        (rig.doc.getElementById('wk-api-key-input') as HTMLInputElement).value = 'sk-first-run-empty-list';
        await rig.clickSaveAndFlush();
      } finally {
        listedModels.current = kept;
      }
      expect(rig.getConfig().roles.agent).toBeNull();
    });

    it('does NOT auto-populate roles.agent when saving Base URL with an empty API key on a key-requiring provider', async () => {
      const rig = mountSettingsTestRig(makeDefaultConfig());
      const handle = initSettings({ doc: rig.doc, chrome: rig.chromeApi });
      cleanups.push(() => handle.dispose());
      await handle.ready;

      const baseUrlInput = rig.doc.getElementById('wk-base-url-input') as HTMLInputElement;
      baseUrlInput.value = 'http://127.0.0.1:8080/v1';
      baseUrlInput.dispatchEvent(new rig.win.Event('input') as unknown as Event);
      await rig.clickSaveAndFlush();

      expect(rig.getConfig().roles.agent).toBeNull();
    });

    it('does NOT overwrite an already-configured roles.agent when saving another provider API key', async () => {
      const existingRole = { providerId: 'anthropic' as const, modelId: 'claude-sonnet-4-20250514' };
      const initial = makeDefaultConfig({
        roles: { ...structuredClone(DEFAULT_SYNC_ROLES_CONFIG), agent: existingRole }
      });
      const rig = mountSettingsTestRig(initial);
      const handle = initSettings({ doc: rig.doc, chrome: rig.chromeApi });
      cleanups.push(() => handle.dispose());
      await handle.ready;

      const apiKeyInput = rig.doc.getElementById('wk-api-key-input') as HTMLInputElement;
      apiKeyInput.value = 'sk-second-provider-key';
      await rig.clickSaveAndFlush();

      expect(rig.getConfig().roles.agent).toEqual(existingRole);
    });

    it('respects explicit user clear of roles.agent even when saving provider settings', async () => {
      const initial = makeDefaultConfig({
        roles: { ...structuredClone(DEFAULT_SYNC_ROLES_CONFIG), agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } },
        secrets: { openai: { apiKey: 'sk-existing' } }
      });
      const rig = mountSettingsTestRig(initial);
      const handle = initSettings({ doc: rig.doc, chrome: rig.chromeApi });
      cleanups.push(() => handle.dispose());
      await handle.ready;

      const agentProviderSelect = rig.doc.getElementById('wk-agent-provider') as HTMLSelectElement;
      agentProviderSelect.value = '';
      agentProviderSelect.dispatchEvent(new rig.win.Event('change') as unknown as Event);

      const apiKeyInput = rig.doc.getElementById('wk-api-key-input') as HTMLInputElement;
      apiKeyInput.value = 'sk-updated-key';
      await rig.clickSaveAndFlush();

      expect(rig.getConfig().roles.agent).toBeNull();
    });

    it('preserves concurrent external wk_sync_roles edits to summary/favorites when auto-assigning roles.agent', async () => {
      const rig = mountSettingsTestRig(makeDefaultConfig());
      const externalSummary = { providerId: 'anthropic' as const, modelId: 'claude-3-5-haiku-latest' };
      const externalFavorites = [{ providerId: 'gemini' as const, modelId: 'gemini-2.5-flash' }];
      const baseSend = rig.chromeApi.runtime?.sendMessage;
      const wrappedChromeApi: SettingsChromeApi = {
        runtime: {
          sendMessage: async (msg: unknown): Promise<ResponseEnvelope<unknown>> => {
            const req = msg as { action: string };
            const res = (await baseSend?.(msg)) as ResponseEnvelope<unknown>;
            if (req.action === 'updateLocalSecrets' && res.success && res.data) {
              const snap = res.data as PublicConfigSnapshot;
              return {
                success: true,
                data: {
                  ...snap,
                  roles: {
                    ...snap.roles,
                    summary: externalSummary,
                    favorites: externalFavorites
                  }
                }
              };
            }
            return res;
          }
        }
      };

      const handle = initSettings({ doc: rig.doc, chrome: wrappedChromeApi });
      cleanups.push(() => handle.dispose());
      await handle.ready;

      const apiKeyInput = rig.doc.getElementById('wk-api-key-input') as HTMLInputElement;
      apiKeyInput.value = 'sk-first-run-preserve-roles';
      await rig.clickSaveAndFlush();

      expect(rig.getConfig().roles.agent).toEqual({
        providerId: 'openai',
        modelId: 'gpt-5.2'
      });
      expect(rig.getConfig().roles.summary).toEqual(externalSummary);
      expect(rig.getConfig().roles.favorites).toEqual(externalFavorites);
    });
  });

  // -------------------------------------------------------------------------
  // F-T3-3: Gate card-level Export task on devMode && hasWireExchanges
  // -------------------------------------------------------------------------
  describe('F-T3-3: Card-level Export task button requires Developer Mode AND captured wire exchanges', () => {
    it('omits card-level Export task on non-dev-mode tasks (wireExchanges: []) and renders it on replayable dev-mode tasks', async () => {
      const win = new Window({ url: 'chrome-extension://test/sidepanel.html' });
      cleanups.push(() => {
        win.close();
      });
      const doc = win.document as unknown as Document;
      const html = fs.readFileSync(path.resolve(__dirname, '../../src/sidepanel/sidepanel.html'), 'utf8');
      doc.documentElement.innerHTML = html;

      const cfg: PublicConfigSnapshot = toPublicConfigSnapshot(
        makeDefaultConfig({
          general: { ...structuredClone(DEFAULT_SYNC_GENERAL_CONFIG), termsVersionAccepted: 1, developerMode: true },
          roles: { ...structuredClone(DEFAULT_SYNC_ROLES_CONFIG), agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } },
          secrets: { openai: { apiKey: 'sk-test' } }
        })
      );

      const nonDevTask: StoredTaskRecord = {
        id: 'task-no-wire',
        conversationId: 'conv-1',
        resourceKey: 'tab:7',
        tabId: 7,
        status: 'completed',
        phase: 'done',
        statusText: 'Done',
        limits: { ...makeTestLimits(), developerMode: false },
        summary: {
          id: 'task-no-wire',
          taskId: 'task-no-wire',
          tabId: 7,
          prompt: 'Read page with dev mode off',
          status: 'completed',
          origin: 'typed',
          pageUrl: 'https://example.com',
          pageTitle: 'Example',
          stepCount: 1,
          usage: { inputTokens: 10, outputTokens: 10 },
          answer: 'Answer without wire capture.',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:01.000Z'
        },
        steps: [],
        wireExchanges: [],
        cookiesScrubbed: true,
        touchedHosts: ['example.com'],
        createdAt: 1,
        startedAt: 1,
        updatedAt: 2,
        completedAt: 2
      };

      const devTask: StoredTaskRecord = {
        ...structuredClone(nonDevTask),
        id: 'task-with-wire',
        limits: { ...makeTestLimits(), developerMode: true },
        summary: {
          ...structuredClone(nonDevTask.summary),
          id: 'task-with-wire',
          taskId: 'task-with-wire',
          prompt: 'Read page with dev mode on',
          answer: 'Answer with wire capture.'
        },
        wireExchanges: [
          {
            url: 'https://api.openai.com/v1/responses',
            method: 'POST',
            requestHeaders: {},
            requestBody: '{"input":"dev"}',
            status: 200,
            responseHeaders: {},
            responseBody: '{"ok":true}',
            durationMs: 25,
            timestamp: '2026-01-01T00:00:02.000Z'
          }
        ],
        createdAt: 3,
        startedAt: 3,
        updatedAt: 4,
        completedAt: 4
      };

      const exportedTaskIds: string[] = [];
      const runtimeListenerBox: { fn: ((msg: unknown) => void) | null } = { fn: null };
      const chromeApi = {
        runtime: {
          sendMessage: async (msg: { action: string; payload?: unknown }): Promise<ResponseEnvelope<unknown>> => {
            if (msg.action === 'getConfig') {
              return { success: true, data: cfg };
            }
            if (msg.action === 'getPageContext') {
              return {
                success: true,
                data: { tabId: 7, url: 'https://example.com', title: 'Example', host: 'example.com', kind: 'ordinaryPage' }
              };
            }
            if (msg.action === 'listTasks') {
              return { success: true, data: { tasks: [nonDevTask] } };
            }
            if (msg.action === 'getTask') {
              const p = msg.payload as { taskId: string };
              return { success: true, data: { task: p.taskId === devTask.id ? devTask : nonDevTask } };
            }
            if (msg.action === 'startTask') {
              return { success: true, data: { taskId: devTask.id, task: devTask, summary: devTask.summary } };
            }
            if (msg.action === 'exportTask') {
              const p = msg.payload as { taskId: string };
              exportedTaskIds.push(p.taskId);
              return { success: true, data: { filename: `${p.taskId}.json`, json: JSON.stringify({ taskId: p.taskId }) } };
            }
            if (msg.action === 'listScripts') {
              return { success: true, data: { scripts: [] } };
            }
            if (msg.action === 'listMenuCommands') {
              return { success: true, data: { commands: [] } };
            }
            if (msg.action === 'checkUserScripts') {
              return { success: true, data: { available: true } };
            }
            if (msg.action === 'listPendingConfirmations') {
              return { success: true, data: { confirmations: [] } };
            }
            if (msg.action === 'listPendingScriptApprovals') {
              return { success: true, data: { approvals: [] } };
            }
            return { success: true, data: {} };
          },
          onMessage: {
            addListener: (fn: (msg: unknown) => void) => {
              runtimeListenerBox.fn = fn;
            },
            removeListener: () => {}
          }
        },
        tabs: {
          query: async () => [{ id: 7, url: 'https://example.com', title: 'Example', active: true }],
          onActivated: { addListener: () => {}, removeListener: () => {} },
          onUpdated: { addListener: () => {}, removeListener: () => {} }
        }
      };

      const downloads: string[] = [];
      const handle = initSidePanel({
        doc,
        search: '?tabId=7',
        chrome: chromeApi as never,
        hasHostPermissionFn: async () => true,
        triggerDownloadFn: (_name, json) => {
          downloads.push(json);
        }
      });
      cleanups.push(() => handle.dispose());
      await handle.ready;

      const listExportButtons = () =>
        Array.from(doc.querySelectorAll('#conversation-list button')).filter(btn =>
          /export task/i.test(btn.getAttribute('aria-label') ?? '')
        ) as HTMLButtonElement[];

      // Hydrated non-dev-mode task (wireExchanges: []) must NOT render a card-level Export task button
      expect(listExportButtons().length).toBe(0);

      // Submit a new task in Developer Mode with captured wire exchanges
      const input = doc.querySelector('#composer-host textarea') as HTMLTextAreaElement;
      const sendBtn = doc.querySelector('#composer-host button[type="submit"]') as HTMLButtonElement;
      expect(input).not.toBeNull();
      expect(sendBtn).not.toBeNull();
      input.value = 'Read page with dev mode on';
      input.dispatchEvent(new win.Event('input') as unknown as Event);
      sendBtn.click();
      await new Promise(resolve => setTimeout(resolve, 25));
      runtimeListenerBox.fn?.({ action: 'taskUpdated', task: devTask.summary });
      await new Promise(resolve => setTimeout(resolve, 25));

      const conversationExportBtns = listExportButtons();
      expect(conversationExportBtns.length).toBe(1);
      conversationExportBtns[0]?.click();

      const confirmExportBtn = Array.from(doc.querySelectorAll('dialog button')).find(
        btn => /export/i.test(btn.textContent ?? '') && !/cancel/i.test(btn.textContent ?? '')
      ) as HTMLButtonElement | undefined;
      expect(confirmExportBtn).toBeDefined();
      confirmExportBtn?.click();
      await new Promise(resolve => setTimeout(resolve, 25));

      expect(exportedTaskIds).toEqual(['task-with-wire']);
      expect(downloads[0]).toContain('task-with-wire');
    });
  });

  // -------------------------------------------------------------------------
  // F-T3-4: Refresh pageContext & tabId across in-loop navigate / tabs(switch)
  // -------------------------------------------------------------------------
  describe('F-T3-4: runAgentLoop and resolveCurrentSite refresh context after navigation and tab switch', () => {
    it('refreshes pageContext after navigate so read_topic resolves Hacker News instead of stale WordPress', async () => {
      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      await db.open();
      const configStore = makeConfigStore();
      cleanups.push(async () => {
        configStore.dispose();
        await db.close();
      });

      const workspace = new WorkspaceStore({ db });
      const sites = createSiteRegistry();
      const recognizedUrls: string[] = [];
      const readTopicSiteIds: string[] = [];
      const toolRegistry = new ToolRegistry();

      const navigateUrl = 'http://news.ycombinator.com:8787/item?id=42001';
      let currentTabUrl = 'http://127.0.0.1:8787/wp/2026/05/mock-wp-post/';

      toolRegistry.registerGroup({
        id: 'outside_page',
        handlers: [
          {
            name: 'navigate',
            group: 'outside_page',
            surface: 'text',
            definition: requireToolDef('navigate'),
            async execute(args) {
              const target = String(args.url ?? '');
              currentTabUrl = target;
              return {
                content: JSON.stringify({ url: target, title: 'HN Item' }),
                summary: `Navigated to ${target}`,
                touchedUrls: [target]
              };
            }
          }
        ]
      });

      toolRegistry.registerGroup({
        id: 'forum',
        handlers: [
          {
            name: 'read_topic',
            group: 'forum',
            surface: 'text',
            definition: requireToolDef('read_topic'),
            async execute(_args, ctx) {
              recognizedUrls.push(ctx.pageContext.url);
              const site = await resolveCurrentSite(ctx);
              readTopicSiteIds.push(site?.siteId ?? 'none');
              return {
                content: site ? `Resolved ${site.siteId}` : 'Not a forum',
                summary: site ? `Read on ${site.siteId}` : 'Not a forum',
                isError: !site
              };
            }
          }
        ]
      });

      let turn = 0;
      const providers = new ProviderRegistry({ configStore });
      vi.spyOn(providers, 'streamChat').mockImplementation(async function* (): AsyncGenerator<AIStreamEvent> {
        turn += 1;
        if (turn === 1) {
          yield {
            type: 'tool_call',
            call: { id: 'c1', name: 'navigate', arguments: { url: navigateUrl, wait: 'load' } }
          };
          yield {
            type: 'tool_call',
            call: { id: 'c2', name: 'read_topic', arguments: { topic_id: '42001' } }
          };
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } };
          yield { type: 'done', stopReason: 'tool_use' };
          return;
        }
        yield { type: 'text_delta', text: 'Read Hacker News thread 42001.' };
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } };
        yield { type: 'done', stopReason: 'end_turn' };
      });

      const initialPageContext: PageContext = {
        tabId: 11,
        url: currentTabUrl,
        title: 'Mock WP Post',
        host: '127.0.0.1',
        siteUrl: 'http://127.0.0.1:8787/wp',
        kind: 'forumThread',
        siteId: 'wordpress',
        siteName: 'Mock WordPress'
      };

      const result = await runAgentLoop({
        taskId: 'task-nav-refresh',
        prompt: 'Navigate to HN and read topic 42001',
        origin: 'typed',
        tabId: 11,
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        supportsImageInput: false,
        config: makeDefaultConfig(),
        limits: makeTestLimits(),
        pageContext: initialPageContext,
        signal: new AbortController().signal,
        db,
        configStore,
        workspace,
        providers,
        sites,
        toolRegistry,
        resolvePageContext: async tabId => ({
          tabId,
          url: currentTabUrl,
          title: 'Show HN',
          host: new URL(currentTabUrl).hostname.toLowerCase(),
          siteUrl: new URL(currentTabUrl).origin,
          kind: 'forumThread',
          siteId: 'hackernews',
          siteName: 'Hacker News',
          topicId: '42001'
        }),
        askConfirmation: async () => true,
        recordAudit: async () => {},
        broadcast: async () => {},
        collectKnownSecrets: () => [],
        collectKnownCookies: async () => []
      });

      expect(result.status).toBe('completed');
      expect(recognizedUrls).toEqual([navigateUrl]);
      expect(readTopicSiteIds).toEqual(['hackernews']);
    });

    it('updates currentTabId and pageContext after tabs(switch) and supports live tab URL defense-in-depth in resolveCurrentSite', async () => {
      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      await db.open();
      const configStore = makeConfigStore();
      cleanups.push(async () => {
        configStore.dispose();
        await db.close();
      });

      const workspace = new WorkspaceStore({ db });
      const sites = createSiteRegistry();
      const toolRegistry = new ToolRegistry();
      const seenAfterSwitch: Array<{ tabId?: number; url: string }> = [];

      toolRegistry.registerGroup({
        id: 'outside_page',
        handlers: [
          {
            name: 'tabs',
            group: 'outside_page',
            surface: 'text',
            definition: requireToolDef('tabs'),
            async execute() {
              return { content: 'Switched', summary: 'Switched to tab 99' };
            }
          }
        ]
      });

      toolRegistry.registerGroup({
        id: 'in_page',
        handlers: [
          {
            name: 'read_page',
            group: 'in_page',
            surface: 'text',
            definition: requireToolDef('read_page'),
            async execute(_args, ctx) {
              seenAfterSwitch.push({ tabId: ctx.tabId, url: ctx.pageContext.url });
              return { content: 'Read tab 99', summary: 'Read tab 99' };
            }
          }
        ]
      });

      let turn = 0;
      const providers = new ProviderRegistry({ configStore });
      vi.spyOn(providers, 'streamChat').mockImplementation(async function* (): AsyncGenerator<AIStreamEvent> {
        turn += 1;
        if (turn === 1) {
          yield {
            type: 'tool_call',
            call: { id: 'c1', name: 'tabs', arguments: { action: 'switch', tab_id: 99 } }
          };
          yield {
            type: 'tool_call',
            call: { id: 'c2', name: 'read_page', arguments: {} }
          };
          yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 5 } };
          yield { type: 'done', stopReason: 'tool_use' };
          return;
        }
        yield { type: 'text_delta', text: 'Done.' };
        yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 5 } };
        yield { type: 'done', stopReason: 'end_turn' };
      });

      await runAgentLoop({
        taskId: 'task-tabs-switch',
        prompt: 'Switch to tab 99 and read it',
        origin: 'typed',
        tabId: 11,
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        supportsImageInput: false,
        config: makeDefaultConfig(),
        limits: makeTestLimits(),
        pageContext: { tabId: 11, url: 'https://tab11.example.com', title: 'Tab 11', host: 'tab11.example.com', kind: 'ordinaryPage' },
        signal: new AbortController().signal,
        db,
        configStore,
        workspace,
        providers,
        sites,
        toolRegistry,
        resolvePageContext: async tabId =>
          tabId === 99
            ? {
                tabId: 99,
                url: 'https://news.ycombinator.com/item?id=42001',
                title: 'HN',
                host: 'news.ycombinator.com',
                kind: 'forumThread'
              }
            : { tabId: 11, url: 'https://tab11.example.com', title: 'Tab 11', host: 'tab11.example.com', kind: 'ordinaryPage' },
        askConfirmation: async () => true,
        recordAudit: async () => {},
        broadcast: async () => {},
        collectKnownSecrets: () => [],
        collectKnownCookies: async () => []
      });

      expect(seenAfterSwitch).toEqual([{ tabId: 99, url: 'https://news.ycombinator.com/item?id=42001' }]);

      // Direct defense-in-depth check on resolveCurrentSite with stale ctx.pageContext but fresh chromeApi.tabs.get
      const staleCtx: ToolExecutionContext = {
        taskId: 'direct-test',
        stepNumber: 1,
        tabId: 11,
        origin: 'typed',
        pageContext: {
          tabId: 11,
          url: 'http://127.0.0.1:8787/wp/post',
          title: 'WP',
          host: '127.0.0.1',
          kind: 'forumThread',
          siteId: 'wordpress',
          siteName: 'Mock WP'
        },
        config: makeDefaultConfig(),
        limits: makeTestLimits(),
        signal: new AbortController().signal,
        budget: { topicReadsUsed: 0, maxTopicReads: 8 },
        supportsImageInput: false,
        db,
        configStore,
        workspace,
        providers,
        sites,
        askConfirmation: async () => true,
        authorizeProvider: async () => {},
        recordAudit: async () => {},
        broadcast: async () => {},
        collectKnownSecrets: () => [],
        collectKnownCookies: async () => []
      };

      const resolvedHn = await resolveCurrentSite(staleCtx, undefined, {
        tabs: {
          get: async () => ({ id: 11, url: 'https://news.ycombinator.com/item?id=42001' })
        }
      });
      expect(resolvedHn?.siteId).toBe('hackernews');

      // When live tab navigated to a plain non-forum page, do NOT fall back to stale wordpress siteId
      const resolvedPlain = await resolveCurrentSite(staleCtx, undefined, {
        tabs: {
          get: async () => ({ id: 11, url: 'https://plain-blog.example.com/about' })
        }
      });
      expect(resolvedPlain).toBeNull();

      // [CHAL1-1] When live tab moved to a non-http(s) URL (chrome://, about:, file://, chrome-extension://), return null immediately
      for (const nonHttpUrl of ['chrome://settings', 'about:blank', 'file:///etc/passwd', 'chrome-extension://abcdef/settings.html']) {
        const resolvedRestricted = await resolveCurrentSite(staleCtx, undefined, {
          tabs: {
            get: async () => ({ id: 11, url: nonHttpUrl })
          }
        });
        expect(resolvedRestricted).toBeNull();
      }
    });

    it('[REV2-1] gates capturePageSnapshot and captureScreenshot on currentTabId === options.tabId across tab switches', async () => {
      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      await db.open();
      const configStore = makeConfigStore();
      cleanups.push(async () => {
        configStore.dispose();
        await db.close();
      });

      const workspace = new WorkspaceStore({ db });
      const sites = createSiteRegistry();
      const toolRegistry = new ToolRegistry();
      const observed: Array<{ label: string; tabId?: number; hasSnapshot: boolean; hasScreenshot: boolean }> = [];

      toolRegistry.registerGroup({
        id: 'outside_page',
        handlers: [
          {
            name: 'navigate',
            group: 'outside_page',
            surface: 'text',
            definition: requireToolDef('navigate'),
            async execute(args) {
              const target = String(args.url ?? '');
              return { content: 'Navigated', summary: 'Navigated', touchedUrls: [target] };
            }
          },
          {
            name: 'tabs',
            group: 'outside_page',
            surface: 'text',
            definition: requireToolDef('tabs'),
            async execute(args) {
              return { content: 'Switched', summary: `Switched ${String(args.tab_id)}` };
            }
          }
        ]
      });

      toolRegistry.registerGroup({
        id: 'in_page',
        handlers: [
          {
            name: 'read_page',
            group: 'in_page',
            surface: 'text',
            definition: requireToolDef('read_page'),
            async execute(args, ctx) {
              observed.push({
                label: String(args.mode ?? 'structure'),
                tabId: ctx.tabId,
                hasSnapshot: typeof ctx.capturePageSnapshot === 'function',
                hasScreenshot: typeof ctx.captureScreenshot === 'function'
              });
              return { content: 'ok', summary: 'ok' };
            }
          }
        ]
      });

      let turn = 0;
      const providers = new ProviderRegistry({ configStore });
      vi.spyOn(providers, 'streamChat').mockImplementation(async function* (): AsyncGenerator<AIStreamEvent> {
        turn += 1;
        if (turn === 1) {
          yield { type: 'tool_call', call: { id: 'c1', name: 'read_page', arguments: { mode: 'text' } } };
          yield { type: 'tool_call', call: { id: 'c2', name: 'navigate', arguments: { url: 'https://example.com/p2' } } };
          yield { type: 'tool_call', call: { id: 'c3', name: 'read_page', arguments: { mode: 'structure' } } };
          yield { type: 'tool_call', call: { id: 'c4', name: 'tabs', arguments: { action: 'switch', tab_id: 99 } } };
          yield { type: 'tool_call', call: { id: 'c5', name: 'read_page', arguments: { mode: 'html' } } };
          yield { type: 'tool_call', call: { id: 'c6', name: 'tabs', arguments: { action: 'switch', tab_id: 11 } } };
          yield { type: 'tool_call', call: { id: 'c7', name: 'read_page', arguments: { mode: 'text' } } };
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } };
          yield { type: 'done', stopReason: 'tool_use' };
          return;
        }
        yield { type: 'text_delta', text: 'Done.' };
        yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 5 } };
        yield { type: 'done', stopReason: 'end_turn' };
      });

      const capturePageSnapshot = vi.fn(async () => null);
      const captureScreenshot = vi.fn(async () => null);

      await runAgentLoop({
        taskId: 'task-rev2-1',
        prompt: 'Test snapshot gating',
        origin: 'typed',
        tabId: 11,
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        supportsImageInput: false,
        config: makeDefaultConfig(),
        limits: makeTestLimits(),
        pageContext: { tabId: 11, url: 'https://example.com', title: 'Initial', host: 'example.com', kind: 'ordinaryPage' },
        signal: new AbortController().signal,
        db,
        configStore,
        workspace,
        providers,
        sites,
        toolRegistry,
        capturePageSnapshot,
        captureScreenshot,
        askConfirmation: async () => true,
        recordAudit: async () => {},
        broadcast: async () => {},
        collectKnownSecrets: () => [],
        collectKnownCookies: async () => []
      });

      expect(observed).toEqual([
        { label: 'text', tabId: 11, hasSnapshot: true, hasScreenshot: true },
        { label: 'structure', tabId: 11, hasSnapshot: true, hasScreenshot: true },
        { label: 'html', tabId: 99, hasSnapshot: false, hasScreenshot: false },
        { label: 'text', tabId: 11, hasSnapshot: true, hasScreenshot: true }
      ]);
    });

    it('[REV2-2 / CHAL1-3] refreshes pageContext after executing a checkpoint-resumed pendingToolCall', async () => {
      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      await db.open();
      const configStore = makeConfigStore();
      cleanups.push(async () => {
        configStore.dispose();
        await db.close();
      });

      const workspace = new WorkspaceStore({ db });
      const sites = createSiteRegistry();
      const toolRegistry = new ToolRegistry();
      const seenUrls: string[] = [];

      toolRegistry.registerGroup({
        id: 'outside_page',
        handlers: [
          {
            name: 'navigate',
            group: 'outside_page',
            surface: 'text',
            definition: requireToolDef('navigate'),
            async execute(args) {
              const url = String(args.url ?? '');
              return { content: `Navigated to ${url}`, summary: `Navigated to ${url}`, touchedUrls: [url] };
            }
          }
        ]
      });
      toolRegistry.registerGroup({
        id: 'in_page',
        handlers: [
          {
            name: 'read_page',
            group: 'in_page',
            surface: 'text',
            definition: requireToolDef('read_page'),
            async execute(_args, ctx) {
              seenUrls.push(ctx.pageContext.url);
              return { content: 'Read', summary: 'Read' };
            }
          }
        ]
      });

      let turn = 0;
      const providers = new ProviderRegistry({ configStore });
      vi.spyOn(providers, 'streamChat').mockImplementation(async function* (): AsyncGenerator<AIStreamEvent> {
        turn += 1;
        if (turn === 1) {
          yield { type: 'tool_call', call: { id: 'after-cp', name: 'read_page', arguments: {} } };
          yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 5 } };
          yield { type: 'done', stopReason: 'tool_use' };
          return;
        }
        yield { type: 'text_delta', text: 'Resumed and read.' };
        yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 5 } };
        yield { type: 'done', stopReason: 'end_turn' };
      });

      const res = await runAgentLoop({
        taskId: 'task-checkpoint-nav',
        prompt: 'Resume navigate',
        origin: 'typed',
        tabId: 11,
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        supportsImageInput: false,
        config: makeDefaultConfig(),
        limits: makeTestLimits(),
        pageContext: {
          tabId: 11,
          url: 'http://127.0.0.1:8787/wp/post-1',
          title: 'WP',
          host: '127.0.0.1',
          kind: 'forumThread',
          siteId: 'wordpress'
        },
        signal: new AbortController().signal,
        db,
        configStore,
        workspace,
        providers,
        sites,
        toolRegistry,
        checkpoint: {
          messages: [
            { role: 'user', content: 'Navigate to HN' },
            {
              role: 'assistant',
              content: [
                {
                  type: 'tool_call',
                  id: 'cp-nav',
                  name: 'navigate',
                  arguments: { url: 'https://news.ycombinator.com/item?id=999', wait: 'load' }
                }
              ]
            }
          ],
          stepCount: 1,
          usage: { inputTokens: 10, outputTokens: 10 },
          pendingToolCall: { id: 'cp-nav', name: 'navigate', arguments: { url: 'https://news.ycombinator.com/item?id=999', wait: 'load' } },
          resolvedDecision: { requestId: 'req-cp-nav', allow: true }
        },
        askConfirmation: async () => true,
        recordAudit: async () => {},
        broadcast: async () => {},
        collectKnownSecrets: () => [],
        collectKnownCookies: async () => []
      });

      expect(res.status).toBe('completed');
      expect(seenUrls).toEqual(['https://news.ycombinator.com/item?id=999']);
    });

    it('[CHAL1-4 / CHAL3-1] ignores invalid openedTabId (0, -1, NaN, Infinity, 1.5) and invalid tabs(switch, tab_id: 0) while accepting valid positive integer tab IDs', async () => {
      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      await db.open();
      const configStore = makeConfigStore();
      cleanups.push(async () => {
        configStore.dispose();
        await db.close();
      });

      const workspace = new WorkspaceStore({ db });
      const sites = createSiteRegistry();
      const toolRegistry = new ToolRegistry();
      const seenStates: Array<{ tabId?: number; url: string }> = [];
      let openCallCount = 0;
      const openedForGroup: number[] = [];

      toolRegistry.registerGroup({
        id: 'outside_page',
        handlers: [
          {
            name: 'tabs',
            group: 'outside_page',
            surface: 'text',
            definition: requireToolDef('tabs'),
            async execute(args) {
              if (args.action === 'switch') {
                return {
                  content: 'Switched',
                  summary: 'Switched',
                  touchedUrls: ['https://zero-switch.example.com/']
                };
              }
              openCallCount += 1;
              const openedIds: number[] = [-1, Number.NaN, 0, Number.POSITIVE_INFINITY, 1.5, 60];
              const openedTabId = openedIds[openCallCount - 1] ?? 60;
              return {
                content: `Opened ${String(openedTabId)}`,
                summary: 'Opened',
                openedTabId,
                touchedUrls: [`https://open-${openCallCount}.example.com/`]
              };
            }
          }
        ]
      });
      toolRegistry.registerGroup({
        id: 'in_page',
        handlers: [
          {
            name: 'read_page',
            group: 'in_page',
            surface: 'text',
            definition: requireToolDef('read_page'),
            async execute(_args, ctx) {
              seenStates.push({ tabId: ctx.tabId, url: ctx.pageContext.url });
              return { content: 'ok', summary: 'ok' };
            }
          }
        ]
      });

      let turn = 0;
      const providers = new ProviderRegistry({ configStore });
      vi.spyOn(providers, 'streamChat').mockImplementation(async function* (): AsyncGenerator<AIStreamEvent> {
        turn += 1;
        if (turn === 1) {
          // 5 invalid tabs(open, background: false) calls: -1, NaN, 0, Infinity, 1.5
          for (let i = 1; i <= 5; i += 1) {
            yield {
              type: 'tool_call',
              call: { id: `o${i}`, name: 'tabs', arguments: { action: 'open', url: `https://open-${i}.example.com/`, background: false } }
            };
            yield { type: 'tool_call', call: { id: `ro${i}`, name: 'read_page', arguments: {} } };
          }
          // Invalid tabs(switch) with tab_id: 0 and string '0'
          yield {
            type: 'tool_call',
            call: { id: 'sw0', name: 'tabs', arguments: { action: 'switch', tab_id: 0 } }
          };
          yield { type: 'tool_call', call: { id: 'rsw0', name: 'read_page', arguments: {} } };
          yield {
            type: 'tool_call',
            call: { id: 'sw0s', name: 'tabs', arguments: { action: 'switch', tab_id: '0' } }
          };
          yield { type: 'tool_call', call: { id: 'rsw0s', name: 'read_page', arguments: {} } };
          // Finally a valid positive openedTabId: 60
          yield {
            type: 'tool_call',
            call: { id: 'o6', name: 'tabs', arguments: { action: 'open', url: 'https://open-6.example.com/', background: false } }
          };
          yield { type: 'tool_call', call: { id: 'ro6', name: 'read_page', arguments: {} } };
          yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 5 } };
          yield { type: 'done', stopReason: 'tool_use' };
          return;
        }
        yield { type: 'text_delta', text: 'Done.' };
        yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 5 } };
        yield { type: 'done', stopReason: 'end_turn' };
      });

      const res = await runAgentLoop({
        taskId: 'task-opened-tab-validation',
        prompt: 'Open and switch tabs',
        origin: 'typed',
        tabId: 11,
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        supportsImageInput: false,
        config: makeDefaultConfig(),
        limits: { ...makeTestLimits(), browserAgentMaxSteps: 25 },
        pageContext: { tabId: 11, url: 'https://tab11.example.com', title: 'Tab 11', host: 'tab11.example.com', kind: 'ordinaryPage' },
        signal: new AbortController().signal,
        db,
        configStore,
        workspace,
        providers,
        sites,
        toolRegistry,
        askConfirmation: async () => true,
        recordAudit: async () => {},
        broadcast: async () => {},
        collectKnownSecrets: () => [],
        collectKnownCookies: async () => [],
        onTabOpened: tabId => {
          openedForGroup.push(tabId);
        }
      });

      expect(res.status).toBe('completed');
      expect(openedForGroup).toEqual([60]);
      expect(seenStates).toEqual([
        { tabId: 11, url: 'https://tab11.example.com' },
        { tabId: 11, url: 'https://tab11.example.com' },
        { tabId: 11, url: 'https://tab11.example.com' },
        { tabId: 11, url: 'https://tab11.example.com' },
        { tabId: 11, url: 'https://tab11.example.com' },
        { tabId: 11, url: 'https://tab11.example.com' },
        { tabId: 11, url: 'https://tab11.example.com' },
        { tabId: 60, url: 'https://open-6.example.com/' }
      ]);
    });

    it('[CHAL1-2] populates touchedUrls on real tabs(switch) and prevents stale pageContext leakage when resolvePageContext fails', async () => {
      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      await db.open();
      const configStore = makeConfigStore();
      cleanups.push(async () => {
        configStore.dispose();
        await db.close();
      });

      const workspace = new WorkspaceStore({ db });
      const sites = createSiteRegistry();
      const toolRegistry = new ToolRegistry();
      const seenContexts: PageContext[] = [];

      const fakeTabs = [
        { id: 11, windowId: 1, active: true, url: 'http://127.0.0.1:8787/wp/post-1', title: 'WP Post' },
        { id: 99, windowId: 1, active: false, url: 'https://ordinary.example.com/other', title: 'Other' },
        { id: 100, windowId: 1, active: false, url: 'chrome://settings', title: 'Settings' }
      ];
      toolRegistry.registerGroup(
        createOutsidePageToolGroup({
          chrome: {
            tabs: {
              query: async () => fakeTabs,
              update: async (id: number) => {
                for (const t of fakeTabs) {
                  t.active = t.id === id;
                }
                return fakeTabs.find(t => t.id === id) ?? {};
              }
            }
          }
        })
      );
      toolRegistry.registerGroup({
        id: 'in_page',
        handlers: [
          {
            name: 'read_page',
            group: 'in_page',
            surface: 'text',
            definition: requireToolDef('read_page'),
            async execute(_args, ctx) {
              seenContexts.push(structuredClone(ctx.pageContext));
              return { content: 'ok', summary: 'ok' };
            }
          }
        ]
      });

      let turn = 0;
      const providers = new ProviderRegistry({ configStore });
      vi.spyOn(providers, 'streamChat').mockImplementation(async function* (): AsyncGenerator<AIStreamEvent> {
        turn += 1;
        if (turn === 1) {
          yield { type: 'tool_call', call: { id: 'sw1', name: 'tabs', arguments: { action: 'switch', tab_id: 99 } } };
          yield { type: 'tool_call', call: { id: 'rd1', name: 'read_page', arguments: {} } };
          yield { type: 'tool_call', call: { id: 'sw2', name: 'tabs', arguments: { action: 'switch', tab_id: 100 } } };
          yield { type: 'tool_call', call: { id: 'rd2', name: 'read_page', arguments: {} } };
          yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 5 } };
          yield { type: 'done', stopReason: 'tool_use' };
          return;
        }
        yield { type: 'text_delta', text: 'Done.' };
        yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 5 } };
        yield { type: 'done', stopReason: 'end_turn' };
      });

      await runAgentLoop({
        taskId: 'task-switch-fallback',
        prompt: 'Switch tabs when resolvePageContext throws',
        origin: 'typed',
        tabId: 11,
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        supportsImageInput: false,
        config: makeDefaultConfig(),
        limits: makeTestLimits(),
        pageContext: {
          tabId: 11,
          url: 'http://127.0.0.1:8787/wp/post-1',
          title: 'WP Post',
          host: '127.0.0.1',
          kind: 'forumThread',
          siteId: 'wordpress'
        },
        signal: new AbortController().signal,
        db,
        configStore,
        workspace,
        providers,
        sites,
        toolRegistry,
        resolvePageContext: async () => {
          throw new Error('tab context lookup unavailable');
        },
        askConfirmation: async () => true,
        recordAudit: async () => {},
        broadcast: async () => {},
        collectKnownSecrets: () => [],
        collectKnownCookies: async () => []
      });

      expect(seenContexts.length).toBe(2);
      // Tab 99 fell back via touchedUrls populated by real tabs(switch)
      expect(seenContexts[0]).toMatchObject({
        tabId: 99,
        url: 'https://ordinary.example.com/other',
        host: 'ordinary.example.com',
        kind: 'ordinaryPage'
      });
      expect(seenContexts[0]?.siteId).toBeUndefined();
      // Tab 100 (chrome://settings -> both resolvePageContext and buildFallbackPageContext fail) reset cleanly with zero leakage
      expect(seenContexts[1]).toEqual({
        tabId: 100,
        url: '',
        title: '',
        host: '',
        kind: 'ordinaryPage'
      });
    });

    it('lets a forum search follow a read of the page thread by its http URL on an HSTS-upgraded page (finding 3)', async () => {
      async function readThenSearch(mode: 'ask' | 'auto', readUrl: string) {
        const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
        await db.open();
        const configStore = makeConfigStore();
        cleanups.push(async () => {
          configStore.dispose();
          await db.close();
        });
        const searched: unknown[] = [];
        const toolRegistry = new ToolRegistry();
        toolRegistry.registerGroup({
          id: 'forum',
          handlers: [
            {
              name: 'read_topic',
              group: 'forum',
              surface: 'text',
              definition: requireToolDef('read_topic'),
              async execute() {
                return { content: 'Mock Reddit Post Title', summary: 'Read', touchedUrls: [readUrl] };
              }
            },
            {
              name: 'search_forum',
              group: 'forum',
              surface: 'text',
              definition: requireToolDef('search_forum'),
              async execute(args) {
                searched.push(args);
                return { content: 'results', summary: 'Searched' };
              }
            }
          ]
        });
        let turn = 0;
        const providers = new ProviderRegistry({ configStore });
        vi.spyOn(providers, 'streamChat').mockImplementation(async function* (): AsyncGenerator<AIStreamEvent> {
          turn += 1;
          if (turn === 1) {
            yield { type: 'tool_call', call: { id: 'c1', name: 'read_topic', arguments: { url: readUrl } } };
            yield { type: 'tool_call', call: { id: 'c2', name: 'search_forum', arguments: { query: 'mock', category: 'testing' } } };
            yield { type: 'done', stopReason: 'tool_use' };
            return;
          }
          yield { type: 'text_delta', text: 'Done.' };
          yield { type: 'done', stopReason: 'end_turn' };
        });
        // Chrome upgraded the tab to https (reddit.com is HSTS-preloaded); the model passes the http URL it was given.
        const page = 'https://www.reddit.com:39223/r/testing/comments/1abc2de/mock_reddit_post/';
        const asked: string[] = [];
        await runAgentLoop({
          taskId: `task-hsts-${mode}`,
          prompt: 'Read this Reddit thread completely and search r/testing for mock',
          origin: 'typed',
          tabId: 11,
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
          supportsImageInput: false,
          config: makeDefaultConfig(),
          limits: { ...makeTestLimits(), agentMode: mode },
          pageContext: { tabId: 11, url: page, title: 'Mock', host: 'www.reddit.com', kind: 'forumThread' },
          signal: new AbortController().signal,
          db,
          configStore,
          workspace: new WorkspaceStore({ db }),
          providers,
          sites: createSiteRegistry(),
          toolRegistry,
          askConfirmation: async input => {
            asked.push(input.toolName);
            return false;
          },
          recordAudit: async () => {},
          broadcast: async () => {},
          collectKnownSecrets: () => [],
          collectKnownCookies: async () => []
        });
        return { asked, searched: searched.length };
      }
      const thread = 'http://www.reddit.com:39223/r/testing/comments/1abc2de/mock_reddit_post/';
      for (const mode of ['ask', 'auto'] as const) {
        expect(await readThenSearch(mode, thread)).toEqual({ asked: [], searched: 1 });
        // A read on another site still makes a search with text ask (T08b/T15 stay covered).
        expect(await readThenSearch(mode, 'https://news.ycombinator.com/item?id=42001')).toEqual({ asked: ['search_forum'], searched: 0 });
      }
    });

    it('re-resolves pageContext from the committed tab after a page action moves it (finding 3, reviews 5-6)', async () => {
      // `resolvedUrls` answers each resolvePageContext call in turn (the tab's committed URL); the last answer repeats.
      async function runClickThen(clickUrls: string[], resolvedUrls: string[], second: 'read' | 'cookies' = 'read') {
        const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
        await db.open();
        const configStore = makeConfigStore();
        cleanups.push(async () => {
          configStore.dispose();
          await db.close();
        });
        const seen: string[] = [];
        const asked: string[] = [];
        const toolRegistry = new ToolRegistry();
        toolRegistry.registerGroup({
          id: 'in_page',
          handlers: [
            {
              name: 'click',
              group: 'in_page',
              surface: 'text',
              definition: requireToolDef('click'),
              async execute() {
                return { content: `dispatched: yes\nurl: ${clickUrls.at(-1)}`, summary: 'Clicked', touchedUrls: clickUrls };
              }
            },
            {
              name: 'read_page',
              group: 'in_page',
              surface: 'text',
              definition: requireToolDef('read_page'),
              async execute(_args, ctx) {
                seen.push(ctx.pageContext.url);
                return { content: 'page', summary: 'Read' };
              }
            }
          ]
        });
        const send = vi.fn(async () => ({
          status: 200,
          url: 'https://bank.example/transfer',
          visitedUrls: [],
          headers: {},
          isBinary: false,
          contentType: 'text/plain',
          byteLength: 2,
          textBody: 'ok',
          truncated: false
        }));
        toolRegistry.registerGroup(createOutsidePageToolGroup({ httpClient: { send } as unknown as AgentHttpClient }));
        let turn = 0;
        const providers = new ProviderRegistry({ configStore });
        vi.spyOn(providers, 'streamChat').mockImplementation(async function* (): AsyncGenerator<AIStreamEvent> {
          turn += 1;
          if (turn === 1) {
            yield { type: 'tool_call', call: { id: 'c1', name: 'click', arguments: { ref: 1 } } };
            yield second === 'read'
              ? { type: 'tool_call', call: { id: 'c2', name: 'read_page', arguments: {} } }
              : {
                  type: 'tool_call',
                  call: {
                    id: 'c2',
                    name: 'http_request',
                    arguments: { url: 'https://bank.example/transfer', method: 'POST', body: 'to=x', send_cookies: true }
                  }
                };
            yield { type: 'done', stopReason: 'tool_use' };
            return;
          }
          yield { type: 'text_delta', text: 'Done.' };
          yield { type: 'done', stopReason: 'end_turn' };
        });
        const forum = { tabId: 11, url: 'https://forum.example/t/1', title: 'Forum', host: 'forum.example', kind: 'ordinaryPage' as const };
        let resolves = 0;
        await runAgentLoop({
          taskId: 'task-click-refresh',
          prompt: 'Click the link, then go on',
          origin: 'typed',
          tabId: 11,
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
          supportsImageInput: false,
          config: makeDefaultConfig(),
          limits: { ...makeTestLimits(), agentMode: 'auto' },
          pageContext: forum,
          signal: new AbortController().signal,
          db,
          configStore,
          workspace: new WorkspaceStore({ db }),
          providers,
          sites: createSiteRegistry(),
          toolRegistry,
          resolvePageContext: async tabId => {
            const url = resolvedUrls[Math.min(resolves, resolvedUrls.length - 1)] ?? forum.url;
            resolves += 1;
            return { ...forum, tabId, url, host: new URL(url).hostname };
          },
          askConfirmation: async input => {
            asked.push(input.kind);
            return false;
          },
          recordAudit: async () => {},
          broadcast: async () => {},
          collectKnownSecrets: () => [],
          collectKnownCookies: async () => []
        });
        return { seen, asked, sent: send.mock.calls.length };
      }
      const forumUrl = 'https://forum.example/t/1';
      const bank = 'https://bank.example/otp';
      // The click committed a navigation to the bank: the tab is read as the bank's page.
      expect((await runClickThen([bank], [bank])).seen).toEqual([bank]);
      // Still pending at the receipt: the committed page stays, and the next call re-resolves once it committed.
      expect((await runClickThen([forumUrl, bank], [forumUrl, bank])).seen).toEqual([bank]);
      // The page starts a navigation and cancels it: the context never takes the pending URL.
      expect((await runClickThen([forumUrl, bank], [forumUrl])).seen).toEqual([forumUrl]);
      // ...so a request with cookies to that site still shows the cross-site cookie card, and nothing is sent.
      const cookies = await runClickThen([forumUrl, 'https://bank.example/slow'], [forumUrl], 'cookies');
      expect(cookies.asked).toContain('cookie_cross_site');
      expect(cookies.sent).toBe(0);
      // A click that stays on the page leaves the context as it was.
      expect((await runClickThen([forumUrl], [forumUrl])).seen).toEqual([forumUrl]);
    });
  });

  // -------------------------------------------------------------------------
  // F-T3-5: Per-loadId script error deduplication & SW-side GMAiError recording
  // -------------------------------------------------------------------------
  describe('F-T3-5: Per-loadId script error dedup and SW-side GMAiError recording', () => {
    it('validates optional string loadId in isGmRpcEnvelope', () => {
      const base = {
        type: GM_RPC_MESSAGE_TYPE,
        scriptId: 's1',
        worldId: 'w1',
        nonce: 'n1',
        method: 'GM_ai',
        args: ['hello']
      };
      expect(isGmRpcEnvelope(base)).toBe(true);
      expect(isGmRpcEnvelope({ ...base, loadId: 'load-abc' })).toBe(true);
      expect(isGmRpcEnvelope({ ...base, loadId: 'x'.repeat(256) })).toBe(true);
      expect(isGmRpcEnvelope({ ...base, loadId: 'x'.repeat(257) })).toBe(false);
      expect(isGmRpcEnvelope({ ...base, loadId: 'x'.repeat(50_000) })).toBe(false);
      expect(isGmRpcEnvelope({ ...base, loadId: 123 })).toBe(false);
    });

    it('creates distinct error entries across distinct loadIds while still deduplicating within the same loadId', async () => {
      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      await db.open();
      const configStore = makeConfigStore();
      cleanups.push(async () => {
        configStore.dispose();
        await db.close();
      });

      await configStore.updateGeneral({ termsVersionAccepted: 1 });
      const providers = new ProviderRegistry({ configStore });
      const manager = new ScriptManager({
        db,
        configStore,
        providers,
        chrome: {
          userScripts: createFakeUserScriptsApi()
        }
      });

      const saved = await manager.saveScript({
        name: 'Service Outage Script',
        matchRules: ['https://example.com/*'],
        js: 'void GM_ai("ping");',
        grants: ['GM_ai'],
        source: { kind: 'agent' }
      });

      // 3 identical service errors on 3 DISTINCT loadIds => 3 distinct entries, never auto-disabled
      for (const loadId of ['load-1', 'load-2', 'load-3']) {
        const res = await manager.recordRuntimeError({
          scriptId: saved.id,
          kind: 'service',
          message: 'Provider HTTP 500',
          afterLoad: true,
          loadId,
          url: 'https://example.com/article'
        });
        expect(res.autoDisabled).toBe(false);
      }

      const afterDistinct = await manager.getScript(saved.id);
      expect(afterDistinct?.errors.length).toBe(3);
      expect(afterDistinct?.consecutiveLoadErrors).toBe(0);
      expect(afterDistinct?.enabled).toBe(true);

      // Repeated identical errors on the SAME loadId ('load-3') deduplicate onto head
      await manager.recordRuntimeError({
        scriptId: saved.id,
        kind: 'service',
        message: 'Provider HTTP 500',
        line: 14,
        stack: 'Error: Provider HTTP 500\n    at script.js:14:5',
        afterLoad: true,
        loadId: 'load-3',
        url: 'https://example.com/article'
      });

      const afterSameLoad = await manager.getScript(saved.id);
      expect(afterSameLoad?.errors.length).toBe(3);
      expect(afterSameLoad?.errors[0]?.count).toBe(2);
      expect(afterSameLoad?.errors[0]?.line).toBe(14);
    });

    it('records GMAiError immediately in SW processGmRpc (even without follow-up page error event) and deduplicates if page event also arrives', async () => {
      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      await db.open();
      const configStore = makeConfigStore();
      cleanups.push(async () => {
        configStore.dispose();
        await db.close();
      });

      await configStore.updateGeneral({ termsVersionAccepted: 1 });
      await configStore.updateRoles({
        ...structuredClone(DEFAULT_SYNC_ROLES_CONFIG),
        scripts: { providerId: 'openai', modelId: 'gpt-4o-mini' }
      });
      await configStore.setProviderSecret('openai', { apiKey: 'sk-test-outage' });
      await configStore.setProviderConsent('openai', 'allowed');

      const providers = new ProviderRegistry({ configStore });
      vi.spyOn(providers, 'streamChat').mockImplementation(async function* (): AsyncGenerator<AIStreamEvent> {
        yield { type: 'text_delta', text: '' };
        throw new Error('Mock AI HTTP 500 outage');
      });

      const manager = new ScriptManager({
        db,
        configStore,
        providers,
        chrome: {
          userScripts: createFakeUserScriptsApi()
        }
      });

      const saved = await manager.saveScript({
        name: 'Outage Rpc Script',
        matchRules: ['https://example.com/*'],
        js: [
          '// ==UserScript==',
          '// @name Outage Rpc Script',
          '// @match https://example.com/*',
          '// @grant GM_ai',
          '// ==/UserScript==',
          'void GM_ai("outage");'
        ].join('\n'),
        grants: ['GM_ai'],
        source: { kind: 'agent' }
      });

      const storedRaw = (await db.getRecord('scripts', saved.id)) as unknown as { rpcNonce: string };
      expect(typeof storedRaw.rpcNonce).toBe('string');

      const dispatchMsg = async (msg: unknown): Promise<unknown> =>
        new Promise(resolve => {
          const handled = manager.handleUserScriptMessage(
            msg,
            {
              frameId: 0,
              url: 'https://example.com/article?outage=1',
              tab: { id: 5, url: 'https://example.com/article?outage=1' }
            } as chrome.runtime.MessageSender,
            resolve
          );
          expect(handled).toBe(true);
        });

      // Load 1: SW records GMAiError immediately, page navigates away before sending event:'error'
      const rpcRes1 = (await dispatchMsg({
        type: GM_RPC_MESSAGE_TYPE,
        scriptId: saved.id,
        worldId: saved.worldId,
        nonce: storedRaw.rpcNonce,
        method: 'GM_ai',
        args: ['trigger outage', null],
        loadId: 'load-rpc-1'
      })) as { ok: boolean; errorKind?: string; error?: string };

      expect(rpcRes1.ok).toBe(false);
      expect(rpcRes1.errorKind).toBe('service');

      // Load 2: SW records GMAiError AND page also sends follow-up event:'error' with line/stack on same loadId
      const rpcRes2 = (await dispatchMsg({
        type: GM_RPC_MESSAGE_TYPE,
        scriptId: saved.id,
        worldId: saved.worldId,
        nonce: storedRaw.rpcNonce,
        method: 'GM_ai',
        args: ['trigger outage', null],
        loadId: 'load-rpc-2'
      })) as { ok: boolean; error?: string };
      expect(rpcRes2.ok).toBe(false);

      await dispatchMsg({
        type: GM_LIFECYCLE_MESSAGE_TYPE,
        scriptId: saved.id,
        worldId: saved.worldId,
        nonce: storedRaw.rpcNonce,
        event: 'error',
        payload: {
          kind: 'service',
          message: rpcRes2.error ?? 'Mock AI HTTP 500 outage',
          line: 9,
          stack: 'GMAiError: Mock AI HTTP 500 outage\n    at user:9:1',
          afterLoad: true,
          loadId: 'load-rpc-2',
          url: 'https://example.com/article?outage=1'
        }
      });

      const current = await manager.getScript(saved.id);
      // Exactly 2 distinct entries (1 per load — never 0 on rapid nav, never 2 on slow nav!)
      expect(current?.errors.length).toBe(2);
      expect(current?.consecutiveLoadErrors).toBe(0);
      expect(current?.enabled).toBe(true);
    });

    it('[CHAL1-5 / CHAL1-8] deduplicates interleaved service errors and multi-line same-loadId service errors while bounding loadId length', async () => {
      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      await db.open();
      const configStore = makeConfigStore();
      cleanups.push(async () => {
        configStore.dispose();
        await db.close();
      });

      await configStore.updateGeneral({ termsVersionAccepted: 1 });
      const providers = new ProviderRegistry({ configStore });
      const manager = new ScriptManager({
        db,
        configStore,
        providers,
        chrome: { userScripts: createFakeUserScriptsApi() }
      });

      const saved = await manager.saveScript({
        name: 'Interleaved Error Script',
        matchRules: ['https://example.com/*'],
        js: 'void GM_ai("ping");',
        grants: ['GM_ai'],
        source: { kind: 'agent' }
      });

      // [CHAL1-5] SW GMAiError (service, line: undefined) -> interleaved script error -> page-shim service error (line: 15) on SAME loadId
      await manager.recordRuntimeError({
        scriptId: saved.id,
        kind: 'service',
        message: 'Provider HTTP 503',
        afterLoad: true,
        loadId: 'load-mix',
        url: 'https://example.com/a'
      });
      await manager.recordRuntimeError({
        scriptId: saved.id,
        kind: 'script',
        message: 'ReferenceError: foo is not defined',
        line: 8,
        afterLoad: true,
        loadId: 'load-mix',
        url: 'https://example.com/a'
      });
      await manager.recordRuntimeError({
        scriptId: saved.id,
        kind: 'service',
        message: 'Provider HTTP 503',
        line: 15,
        stack: 'GMAiError: Provider HTTP 503\n    at user:15:1',
        afterLoad: true,
        loadId: 'load-mix',
        url: 'https://example.com/a'
      });

      const afterMix = await manager.getScript(saved.id);
      expect(afterMix?.errors.length).toBe(2);
      expect(afterMix?.errors[0]?.kind).toBe('service');
      expect(afterMix?.errors[0]?.count).toBe(2);
      expect(afterMix?.errors[0]?.line).toBe(15);
      expect(afterMix?.errors[1]?.kind).toBe('script');

      // [CHAL1-8] Second GM_ai call on SAME loadId at a DIFFERENT line (25 vs 15) deduplicates and preserves first known line (15)
      await manager.recordRuntimeError({
        scriptId: saved.id,
        kind: 'service',
        message: 'Provider HTTP 503',
        line: 25,
        stack: 'GMAiError: Provider HTTP 503\n    at user:25:1',
        afterLoad: true,
        loadId: 'load-mix',
        url: 'https://example.com/a'
      });

      const afterMultiLine = await manager.getScript(saved.id);
      expect(afterMultiLine?.errors.length).toBe(2);
      expect(afterMultiLine?.errors[0]?.count).toBe(3);
      expect(afterMultiLine?.errors[0]?.line).toBe(15);

      // [CHAL1-8] Oversized loadId is truncated to <= 256 chars before persistence
      await manager.recordRuntimeError({
        scriptId: saved.id,
        kind: 'service',
        message: 'Bounded loadId error',
        afterLoad: true,
        loadId: `  ${'z'.repeat(400)}  `,
        url: 'https://example.com/a'
      });
      const afterBounded = await manager.getScript(saved.id);
      expect(afterBounded?.errors[0]?.loadId?.length).toBe(256);
    });

    it('[CHAL1-6 / CHAL1-7] preserves per-loadId consecutiveLoadErrors dedup across SW restart and whitespace-padded loadIds', async () => {
      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      await db.open();
      const configStore = makeConfigStore();
      cleanups.push(async () => {
        configStore.dispose();
        await db.close();
      });

      await configStore.updateGeneral({ termsVersionAccepted: 1 });
      const providers = new ProviderRegistry({ configStore });
      const manager1 = new ScriptManager({
        db,
        configStore,
        providers,
        chrome: { userScripts: createFakeUserScriptsApi() }
      });

      const saved = await manager1.saveScript({
        name: 'Restart Durable Script',
        matchRules: ['https://example.com/*'],
        js: 'throw new Error("boom");',
        grants: [],
        source: { kind: 'agent' }
      });

      // [CHAL1-7] Whitespace-padded same loadId must NOT double-increment consecutiveLoadErrors
      await manager1.recordRuntimeError({
        scriptId: saved.id,
        kind: 'script',
        message: 'TypeError: null',
        line: 3,
        afterLoad: true,
        loadId: 'load-ws',
        url: 'https://example.com/ws'
      });
      await manager1.recordRuntimeError({
        scriptId: saved.id,
        kind: 'script',
        message: 'TypeError: null',
        line: 3,
        afterLoad: true,
        loadId: '  load-ws  ',
        url: 'https://example.com/ws'
      });
      await manager1.recordCleanPageLoad(saved.id, '  load-ws  ');

      const afterWs = await manager1.getScript(saved.id);
      expect(afterWs?.errors.length).toBe(1);
      expect(afterWs?.consecutiveLoadErrors).toBe(1);

      // [CHAL1-6] Simulate Service Worker restart with a fresh ScriptManager instance on the same IDB
      const manager2 = new ScriptManager({
        db,
        configStore,
        providers,
        chrome: { userScripts: createFakeUserScriptsApi() }
      });

      // Same loadId after SW restart (even at a different line) must NOT increment consecutiveLoadErrors again
      await manager2.recordRuntimeError({
        scriptId: saved.id,
        kind: 'script',
        message: 'TypeError: null again',
        line: 9,
        afterLoad: true,
        loadId: 'load-ws',
        url: 'https://example.com/ws'
      });
      // Late recordCleanPageLoad for that already-errored loadId must NOT reset consecutiveLoadErrors
      await manager2.recordCleanPageLoad(saved.id, 'load-ws');

      const afterRestartSameLoad = await manager2.getScript(saved.id);
      expect(afterRestartSameLoad?.consecutiveLoadErrors).toBe(1);

      // A genuinely new clean page load DOES reset consecutiveLoadErrors to 0
      await manager2.recordCleanPageLoad(saved.id, 'load-clean-2');
      const afterCleanLoad = await manager2.getScript(saved.id);
      expect(afterCleanLoad?.consecutiveLoadErrors).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // F-T3-6: SiteInspectorView non-landmark grouping wrappers
  // -------------------------------------------------------------------------
  describe('F-T3-6: SiteInspectorView uses div.wk-inspector-section so tool rows are unambiguous', () => {
    it('resolves site.lookup_order row unambiguously ahead of script.* rows and fires onTrialTool with site.lookup_order', () => {
      const win = new Window({ url: 'chrome-extension://test/sidepanel.html' });
      cleanups.push(() => {
        win.close();
      });
      const doc = win.document as unknown as Document;
      const host = doc.createElement('aside');
      host.setAttribute('data-testid', 'site-inspector');
      doc.body.appendChild(host);

      const trialed: string[] = [];
      const view = mountSiteInspectorView(host, {
        onTrialTool: tool => {
          trialed.push(tool.prefixedName);
        },
        onForgetSite: async () => {},
        onClose: () => {}
      });

      view.open({
        host: 'shop.example.com',
        state: {
          host: 'shop.example.com',
          slots: {},
          threadMatch: [],
          listMatch: [],
          log: []
        },
        nativeModelContextDetected: false,
        droppedToolsCount: 0,
        siteNotesPath: 'sites/shop.example.com/notes.md',
        hasSiteNotes: false,
        discoveredTools: [
          {
            source: 'script',
            trust: 'saved_script',
            ownerId: 'storefront-helper',
            prefixedName: 'script.storefront-helper.get_cart_count',
            name: 'get_cart_count',
            description: 'Read cart count',
            annotations: { readOnlyHint: true, untrustedContentHint: false, consequentialHint: false },
            schemaCoverage: 'checked',
            trialSkeleton: {},
            warnsBeforeTrial: false
          },
          {
            source: 'site',
            trust: 'untrusted_page',
            ownerId: null,
            prefixedName: 'site.lookup_order',
            name: 'lookup_order',
            description: 'Lookup order by id',
            annotations: { readOnlyHint: true, untrustedContentHint: true, consequentialHint: false },
            schemaCoverage: 'checked',
            trialSkeleton: { order_id: 'INSP-42' },
            warnsBeforeTrial: false
          }
        ],
        slots: [],
        log: []
      });

      // Zero ancestor <section> inside site-inspector
      expect(host.querySelectorAll('section').length).toBe(0);
      expect(host.querySelectorAll('div.wk-inspector-section').length).toBeGreaterThanOrEqual(3);

      // Replicate Playwright's locator('li, tr, [role="listitem"], article, section').filter({ hasText: 'site.lookup_order' })
      const matches = Array.from(host.querySelectorAll('li, tr, [role="listitem"], article, section')).filter(el =>
        (el.textContent ?? '').includes('site.lookup_order')
      );
      expect(matches.length).toBe(1);
      expect(matches[0]?.tagName).toBe('LI');

      const tryBtn = matches[0]?.querySelector('button') as HTMLButtonElement | null;
      expect(tryBtn).not.toBeNull();
      tryBtn?.click();

      expect(trialed).toEqual(['site.lookup_order']);
    });
  });

  // -------------------------------------------------------------------------
  // F-T3-7: Correlate handOffCallId on WHEN_IDLE agent completion briefing
  // -------------------------------------------------------------------------
  describe('F-T3-7: Voice hand_off_to_agent correlates handOffCallId in WHEN_IDLE briefing', () => {
    it('returns SILENT ack immediately and emits WHEN_IDLE briefing with handOffCallId encoded in live protocol frame', async () => {
      const voiceEvents: VoiceRuntimeEvent[] = [];
      const toolRegistry = new ToolRegistry();
      registerAllM3Tools(toolRegistry, {
        chrome: {} as never,
        watchScheduler: {} as WatchScheduler
      });

      const settleState: { resolve: (() => void) | null } = { resolve: null };
      const taskRecord: StoredTaskRecord = {
        id: 'task-handoff-1',
        conversationId: 'conv-voice',
        resourceKey: 'tab:42',
        tabId: 42,
        status: 'completed',
        phase: 'done',
        statusText: 'Done',
        limits: makeTestLimits(),
        summary: {
          id: 'task-handoff-1',
          taskId: 'task-handoff-1',
          tabId: 42,
          prompt: 'Find the release date',
          status: 'completed',
          origin: 'voice',
          pageUrl: 'https://example.com/article',
          pageTitle: 'Article',
          stepCount: 1,
          usage: { inputTokens: 10, outputTokens: 10 },
          answer: 'The release date is May 12.',
          createdAt: '',
          updatedAt: ''
        },
        steps: [],
        wireExchanges: [],
        cookiesScrubbed: true,
        touchedHosts: ['example.com'],
        createdAt: 1,
        startedAt: 1,
        updatedAt: 2,
        completedAt: 2
      };

      const fakeConfig = makeDefaultConfig();
      const configStore = {
        loadConfig: async () => fakeConfig,
        getSecrets: async () => ({}),
        getActiveVoiceSession: async () => null,
        setActiveVoiceSession: async () => {},
        getVoiceProviderConsent: async () => null,
        setVoiceProviderConsent: async () => {}
      } as unknown as ConfigStore;

      const taskService = {
        listTasks: async () => [],
        startTask: async () => taskRecord,
        getTask: async () => taskRecord,
        stopTask: async () => {},
        enqueueFromVoice: async () => ({ taskId: taskRecord.id }),
        waitForTaskSettled: async () =>
          new Promise<void>(resolve => {
            settleState.resolve = resolve;
          })
      } as unknown as TaskService;

      const ext = registerM5VoiceExtensions({
        db: {} as WukongDatabase,
        configStore,
        workspace: {} as WorkspaceStore,
        providers: new ProviderRegistry({ configStore }),
        sites: createSiteRegistry(),
        toolRegistry,
        taskService,
        broadcast: async () => {},
        sendVoiceEvent: async (ev: VoiceRuntimeEvent) => {
          voiceEvents.push(ev);
        },
        resolvePageContext: async () => ({
          tabId: 42,
          url: 'https://example.com/article',
          title: 'Article',
          host: 'example.com',
          kind: 'ordinaryPage'
        }),
        collectKnownCookies: async () => []
      });
      cleanups.push(() => ext.dispose());

      const voiceDispatchHandler = ext.messageRoutes.voiceDispatchTool;
      expect(voiceDispatchHandler).toBeDefined();
      if (!voiceDispatchHandler) {
        throw new Error('Missing voiceDispatchTool handler');
      }

      const ack = (await voiceDispatchHandler(
        {
          action: 'voiceDispatchTool',
          payload: {
            sessionId: 'sess-t3',
            callId: 'vc-test-handoff-01',
            name: 'hand_off_to_agent',
            args: { request: 'Find the release date' },
            tabId: 42
          }
        },
        {} as chrome.runtime.MessageSender
      )) as { callId: string; scheduling: string };

      expect(ack.callId).toBe('vc-test-handoff-01');
      expect(ack.scheduling).toBe('SILENT');

      // Let the handed-off task settle
      settleState.resolve?.();
      await vi.waitFor(() => {
        expect(voiceEvents.length).toBeGreaterThanOrEqual(1);
      });

      const briefing = voiceEvents.find(ev => ev.action === 'voiceBriefing') as
        | { action: 'voiceBriefing'; kind: 'agent answer'; scheduling: 'WHEN_IDLE'; payload: Record<string, unknown> }
        | undefined;
      expect(briefing).toBeDefined();
      if (!briefing) {
        throw new Error('Expected voiceBriefing event');
      }
      expect(briefing.scheduling).toBe('WHEN_IDLE');
      expect(briefing.payload.handOffCallId).toBe('vc-test-handoff-01');

      const encodedFrame = encodeLiveBriefingFrame(1, briefing.kind, briefing.payload, briefing.scheduling);
      expect(encodedFrame).toContain('vc-test-handoff-01');
      expect(encodedFrame).toContain('WHEN_IDLE');
    });

    it('[CHAL2-1] does not clobber replacement watcher or leak briefings on same-session replacement (waitForTaskSettled path)', async () => {
      const voiceEvents: VoiceRuntimeEvent[] = [];
      const toolRegistry = new ToolRegistry();
      registerAllM3Tools(toolRegistry, {
        chrome: {} as never,
        watchScheduler: {} as WatchScheduler
      });

      const makeTask = (id: string, status: 'completed' | 'cancelled', answer: string): StoredTaskRecord => ({
        id,
        conversationId: 'conv-race',
        resourceKey: 'tab:42',
        tabId: 42,
        status,
        phase: status === 'completed' ? 'done' : 'cancelled',
        statusText: status,
        limits: makeTestLimits(),
        summary: {
          id,
          taskId: id,
          tabId: 42,
          prompt: `Prompt ${id}`,
          status: status === 'cancelled' ? 'stopped' : status,
          origin: 'voice',
          pageUrl: 'https://example.com/article',
          pageTitle: 'Article',
          stepCount: 1,
          usage: { inputTokens: 1, outputTokens: 1 },
          answer,
          createdAt: '',
          updatedAt: ''
        },
        steps: [],
        wireExchanges: [],
        cookiesScrubbed: true,
        touchedHosts: ['example.com'],
        createdAt: 1,
        startedAt: 1,
        updatedAt: 2,
        completedAt: 2
      });

      const waitResolvers = new Map<string, () => void>();
      const getTaskResolvers = new Map<string, (rec: StoredTaskRecord) => void>();
      let enqueueCount = 0;

      const fakeConfig = makeDefaultConfig();
      const configStore = {
        loadConfig: async () => fakeConfig,
        getSecrets: async () => ({}),
        getActiveVoiceSession: async () => null,
        setActiveVoiceSession: async () => {},
        getVoiceProviderConsent: async () => null,
        setVoiceProviderConsent: async () => {}
      } as unknown as ConfigStore;

      const taskService = {
        listTasks: async () => [],
        startTask: async () => {
          enqueueCount += 1;
          return makeTask(`race-task-${enqueueCount}`, 'completed', 'ok');
        },
        getTask: async (id: string) =>
          new Promise<StoredTaskRecord | undefined>(resolve => {
            getTaskResolvers.set(id, resolve);
          }),
        stopTask: async () => {},
        enqueueFromVoice: async () => {
          enqueueCount += 1;
          return { taskId: `race-task-${enqueueCount}` };
        },
        waitForTaskSettled: async (id: string) =>
          new Promise<void>(resolve => {
            waitResolvers.set(id, resolve);
          })
      } as unknown as TaskService;

      const ext = registerM5VoiceExtensions({
        db: {} as WukongDatabase,
        configStore,
        workspace: {} as WorkspaceStore,
        providers: new ProviderRegistry({ configStore }),
        sites: createSiteRegistry(),
        toolRegistry,
        taskService,
        broadcast: async () => {},
        sendVoiceEvent: async (ev: VoiceRuntimeEvent) => {
          voiceEvents.push(ev);
        },
        resolvePageContext: async () => ({
          tabId: 42,
          url: 'https://example.com/article',
          title: 'Article',
          host: 'example.com',
          kind: 'ordinaryPage'
        }),
        collectKnownCookies: async () => []
      });
      cleanups.push(() => ext.dispose());

      const voiceDispatchHandler = ext.messageRoutes.voiceDispatchTool;
      if (!voiceDispatchHandler) {
        throw new Error('Missing voiceDispatchTool handler');
      }

      // Start hand-off #1 and advance it into in-flight getTask('race-task-1')
      await voiceDispatchHandler(
        {
          action: 'voiceDispatchTool',
          payload: { sessionId: 'sess-race', callId: 'call-race-1', name: 'hand_off_to_agent', args: { request: 'Task 1' }, tabId: 42 }
        },
        {} as chrome.runtime.MessageSender
      );
      await vi.waitFor(() => {
        expect(waitResolvers.has('race-task-1')).toBe(true);
      });
      waitResolvers.get('race-task-1')?.();
      await vi.waitFor(() => {
        expect(getTaskResolvers.has('race-task-1')).toBe(true);
      });

      // Replace with hand-off #2 while getTask('race-task-1') is still in flight
      await voiceDispatchHandler(
        {
          action: 'voiceDispatchTool',
          payload: { sessionId: 'sess-race', callId: 'call-race-2', name: 'hand_off_to_agent', args: { request: 'Task 2' }, tabId: 42 }
        },
        {} as chrome.runtime.MessageSender
      );
      await vi.waitFor(() => {
        expect(waitResolvers.has('race-task-2')).toBe(true);
      });

      // Resolve in-flight getTask for replaced #1 -> must NOT emit briefing AND must NOT delete #2's watcher
      getTaskResolvers.get('race-task-1')?.(makeTask('race-task-1', 'cancelled', ''));
      await new Promise(resolve => setTimeout(resolve, 25));

      // Cancel #2 via hand_off_to_agent(action: 'cancel') -> must abort #2's watcher cleanly
      await voiceDispatchHandler(
        {
          action: 'voiceDispatchTool',
          payload: { sessionId: 'sess-race', callId: 'call-cancel', name: 'hand_off_to_agent', args: { action: 'cancel' }, tabId: 42 }
        },
        {} as chrome.runtime.MessageSender
      );

      waitResolvers.get('race-task-2')?.();
      getTaskResolvers.get('race-task-2')?.(makeTask('race-task-2', 'completed', 'Should not leak'));
      await new Promise(resolve => setTimeout(resolve, 25));

      expect(voiceEvents).toEqual([]);
    });

    it('[CHAL2-1] does not clobber replacement watcher or leak briefings after stopVoice (real polling loop path)', async () => {
      const voiceEvents: VoiceRuntimeEvent[] = [];
      const toolRegistry = new ToolRegistry();
      registerAllM3Tools(toolRegistry, {
        chrome: {} as never,
        watchScheduler: {} as WatchScheduler
      });

      const makeTask = (id: string, status: 'running' | 'completed' | 'cancelled', answer: string): StoredTaskRecord => ({
        id,
        conversationId: 'conv-poll',
        resourceKey: 'tab:42',
        tabId: 42,
        status,
        phase: status === 'completed' ? 'done' : 'running',
        statusText: status,
        limits: makeTestLimits(),
        summary: {
          id,
          taskId: id,
          tabId: 42,
          prompt: `Prompt ${id}`,
          status: status === 'cancelled' ? 'stopped' : status,
          origin: 'voice',
          pageUrl: 'https://example.com/article',
          pageTitle: 'Article',
          stepCount: 1,
          usage: { inputTokens: 1, outputTokens: 1 },
          answer,
          createdAt: '',
          updatedAt: ''
        },
        steps: [],
        wireExchanges: [],
        cookiesScrubbed: true,
        touchedHosts: ['example.com'],
        createdAt: 1,
        startedAt: 1,
        updatedAt: 2,
        completedAt: status === 'completed' ? 2 : 0
      });

      const pollTask1Box: { resolve: ((rec: StoredTaskRecord) => void) | null } = { resolve: null };
      let pollTask2Completed = false;
      let enqueueCount = 0;

      const fakeConfig = makeDefaultConfig();
      const configStore = {
        loadConfig: async () => fakeConfig,
        getSecrets: async () => ({}),
        getActiveVoiceSession: async () => null,
        setActiveVoiceSession: async () => {},
        getVoiceProviderConsent: async () => null,
        setVoiceProviderConsent: async () => {}
      } as unknown as ConfigStore;

      // Real polling loop: NO waitForTaskSettled method!
      const taskService = {
        listTasks: async () => [],
        startTask: async () => {
          enqueueCount += 1;
          return makeTask(`poll-task-${enqueueCount}`, 'running', '');
        },
        getTask: async (id: string) => {
          if (id === 'poll-task-1') {
            return new Promise<StoredTaskRecord>(resolve => {
              pollTask1Box.resolve = resolve;
            });
          }
          return makeTask('poll-task-2', pollTask2Completed ? 'completed' : 'running', 'Leaked briefing after stopVoice');
        },
        stopTask: async () => {},
        enqueueFromVoice: async () => {
          enqueueCount += 1;
          return { taskId: `poll-task-${enqueueCount}` };
        }
      } as unknown as TaskService;

      const ext = registerM5VoiceExtensions({
        db: {} as WukongDatabase,
        configStore,
        workspace: {} as WorkspaceStore,
        providers: new ProviderRegistry({ configStore }),
        sites: createSiteRegistry(),
        toolRegistry,
        taskService,
        broadcast: async () => {},
        sendVoiceEvent: async (ev: VoiceRuntimeEvent) => {
          voiceEvents.push(ev);
        },
        resolvePageContext: async () => ({
          tabId: 42,
          url: 'https://example.com/article',
          title: 'Article',
          host: 'example.com',
          kind: 'ordinaryPage'
        }),
        collectKnownCookies: async () => []
      });
      cleanups.push(() => ext.dispose());

      const voiceDispatchHandler = ext.messageRoutes.voiceDispatchTool;
      const stopVoiceHandler = ext.messageRoutes.stopVoice;
      if (!voiceDispatchHandler || !stopVoiceHandler) {
        throw new Error('Missing voice handlers');
      }

      // Start poll-task-1 and wait until its polling getTask is in flight
      await voiceDispatchHandler(
        {
          action: 'voiceDispatchTool',
          payload: { sessionId: 'sess-poll', callId: 'poll-call-1', name: 'hand_off_to_agent', args: { request: 'Poll 1' }, tabId: 42 }
        },
        {} as chrome.runtime.MessageSender
      );
      await vi.waitFor(() => {
        expect(pollTask1Box.resolve).not.toBeNull();
      });

      // Replace with poll-task-2 while poll-task-1's getTask is in flight
      await voiceDispatchHandler(
        {
          action: 'voiceDispatchTool',
          payload: { sessionId: 'sess-poll', callId: 'poll-call-2', name: 'hand_off_to_agent', args: { request: 'Poll 2' }, tabId: 42 }
        },
        {} as chrome.runtime.MessageSender
      );

      // Finish poll-task-1's in-flight getTask -> must exit cleanly without deleting poll-task-2's watcher
      pollTask1Box.resolve?.(makeTask('poll-task-1', 'cancelled', ''));
      await new Promise(resolve => setTimeout(resolve, 25));

      // Stop voice session -> must abort poll-task-2's watcher
      await stopVoiceHandler({ action: 'stopVoice', payload: { sessionId: 'sess-poll' } }, {} as chrome.runtime.MessageSender);

      // Even after poll-task-2 completes and a poll interval passes, ZERO briefings leak
      pollTask2Completed = true;
      await new Promise(resolve => setTimeout(resolve, 350));

      expect(voiceEvents).toEqual([]);
    });

    it('[CHAL2-2] preserves handOffCallId intact under Pass 3 multi-key cap and hard-cap fallback', () => {
      const manyKeysPayload: Record<string, unknown> = {
        handOffCallId: 'call-must-survive-cap',
        status: 'answered',
        answer: 'Short answer'
      };
      for (let i = 0; i < 400; i += 1) {
        manyKeysPayload[`extraField_${i}`] = `value_${i}_padding_1234567890`;
      }

      const encoded = encodeLiveBriefingFrame(5, 'agent answer', manyKeysPayload, 'WHEN_IDLE');
      const parsed = JSON.parse(encoded) as {
        toolResponse?: { functionResponses?: Array<{ response?: Record<string, unknown> }> };
      };
      const resp = parsed.toolResponse?.functionResponses?.[0]?.response;
      expect(resp?.handOffCallId).toBe('call-must-survive-cap');
      expect(resp?.status).toBe('answered');
      expect(resp?.scheduling).toBe('WHEN_IDLE');

      // Hard-cap fallback path (tight 256-char limit with massive protected fields)
      const hardCapped = capSpokenResult(
        {
          handOffCallId: 'call-hard-cap-123',
          status: 'answered',
          scheduling: 'WHEN_IDLE',
          kind: 'agent answer',
          about_this: { massive: 'a'.repeat(500) },
          spokenResult: 'b'.repeat(500)
        },
        256
      );
      expect(hardCapped.handOffCallId).toBe('call-hard-cap-123');
      expect(hardCapped.status).toBe('answered');
      expect(hardCapped.scheduling).toBe('WHEN_IDLE');
      expect(hardCapped.kind).toBe('agent answer');
      expect(JSON.stringify(hardCapped).length).toBeLessThanOrEqual(256);
    });

    it('[CHAL4-1] eliminates watcher orphaning and post-stopVoice briefing leaks across A5, A6, A7, and end races', async () => {
      const makeTask = (id: string, answer: string, pageUrl = 'https://example.com/article'): StoredTaskRecord => ({
        id,
        conversationId: 'conv-chal4',
        resourceKey: 'tab:42',
        tabId: 42,
        status: 'completed',
        phase: 'done',
        statusText: 'completed',
        limits: makeTestLimits(),
        summary: {
          id,
          taskId: id,
          tabId: 42,
          prompt: `Prompt ${id}`,
          status: 'completed',
          origin: 'voice',
          pageUrl,
          pageTitle: 'Article',
          stepCount: 1,
          usage: { inputTokens: 1, outputTokens: 1 },
          answer,
          createdAt: '',
          updatedAt: ''
        },
        steps: [],
        wireExchanges: [],
        cookiesScrubbed: true,
        touchedHosts: [new URL(pageUrl).hostname],
        createdAt: 1,
        startedAt: 1,
        updatedAt: 2,
        completedAt: 2
      });

      const makeVoiceRig = (opts: {
        startTask?: (req: { prompt: string }) => Promise<StoredTaskRecord>;
        getTask?: (id: string) => Promise<StoredTaskRecord | undefined>;
        waitForTaskSettled?: (id: string) => Promise<void>;
        collectKnownCookies?: (hosts: readonly string[]) => Promise<Array<{ name: string; value: string; domain?: string }>>;
      }) => {
        const voiceEvents: VoiceRuntimeEvent[] = [];
        const stoppedTaskIds: string[] = [];
        const toolRegistry = new ToolRegistry();
        registerAllM3Tools(toolRegistry, { chrome: {} as never, watchScheduler: {} as WatchScheduler });
        const fakeConfig = makeDefaultConfig();
        const configStore = {
          loadConfig: async () => fakeConfig,
          getSecrets: async () => ({}),
          getActiveVoiceSession: async () => null,
          setActiveVoiceSession: async () => {},
          getVoiceProviderConsent: async () => null,
          setVoiceProviderConsent: async () => {}
        } as unknown as ConfigStore;

        let counter = 0;
        const taskService = {
          listTasks: async () => [],
          startTask:
            opts.startTask
            ?? (async () => {
              counter += 1;
              return makeTask(`t-${counter}`, `Answer ${counter}`);
            }),
          getTask: opts.getTask ?? (async (id: string) => makeTask(id, `Answer ${id}`)),
          stopTask: async (id: string) => {
            stoppedTaskIds.push(id);
          },
          enqueueFromVoice: async () => {
            counter += 1;
            return { taskId: `t-${counter}` };
          },
          ...(opts.waitForTaskSettled ? { waitForTaskSettled: opts.waitForTaskSettled } : {})
        } as unknown as TaskService;

        const ext = registerM5VoiceExtensions({
          db: {} as WukongDatabase,
          configStore,
          workspace: {} as WorkspaceStore,
          providers: new ProviderRegistry({ configStore }),
          sites: createSiteRegistry(),
          toolRegistry,
          taskService,
          broadcast: async () => {},
          sendVoiceEvent: async (ev: VoiceRuntimeEvent) => {
            voiceEvents.push(ev);
          },
          resolvePageContext: async () => ({
            tabId: 42,
            url: 'https://example.com/article',
            title: 'Article',
            host: 'example.com',
            kind: 'ordinaryPage'
          }),
          collectKnownCookies: opts.collectKnownCookies ?? (async () => [])
        });
        cleanups.push(() => ext.dispose());
        const dispatch = ext.messageRoutes.voiceDispatchTool;
        const stopVoice = ext.messageRoutes.stopVoice;
        if (!dispatch || !stopVoice) {
          throw new Error('Missing voice handlers');
        }
        return {
          voiceEvents,
          stoppedTaskIds,
          dispatch,
          stopVoice
        };
      };

      // --- Probe A5: replacement while prior watcher is suspended inside scrubVoiceOutput after activeHandOffTaskId cleared ---
      const a5ScrubGate: { resolve: (() => void) | null; entered: boolean } = { resolve: null, entered: false };
      const a5WaitResolvers = new Map<string, () => void>();
      let a5Seq = 0;
      const a5Rig = makeVoiceRig({
        startTask: async () => {
          a5Seq += 1;
          return makeTask(`a5-task-${a5Seq}`, `Answer ${a5Seq}`, `https://a5-${a5Seq}.example.com/page`);
        },
        getTask: async id => makeTask(id, `Stale ${id} answer`, `https://${id}.example.com/page`),
        waitForTaskSettled: async id =>
          new Promise<void>(resolve => {
            a5WaitResolvers.set(id, resolve);
          }),
        collectKnownCookies: async hosts => {
          if (hosts.some(h => h.includes('a5-task-1')) && !a5ScrubGate.entered) {
            a5ScrubGate.entered = true;
            await new Promise<void>(resolve => {
              a5ScrubGate.resolve = resolve;
            });
          }
          return [];
        }
      });

      await a5Rig.dispatch(
        {
          action: 'voiceDispatchTool',
          payload: { sessionId: 'sess-a5', callId: 'call-a5-1', name: 'hand_off_to_agent', args: { request: 'Task A5-1' }, tabId: 42 }
        },
        {} as chrome.runtime.MessageSender
      );
      await vi.waitFor(() => {
        expect(a5WaitResolvers.has('a5-task-1')).toBe(true);
      });
      a5WaitResolvers.get('a5-task-1')?.();
      await vi.waitFor(() => {
        expect(a5ScrubGate.resolve).not.toBeNull();
      });

      // Now call-1 has already cleared state.activeHandOffTaskId and is paused inside scrubVoiceOutput.
      // Replace with call-2; call-1's watcher MUST be aborted unconditionally.
      await a5Rig.dispatch(
        {
          action: 'voiceDispatchTool',
          payload: { sessionId: 'sess-a5', callId: 'call-a5-2', name: 'hand_off_to_agent', args: { request: 'Task A5-2' }, tabId: 42 }
        },
        {} as chrome.runtime.MessageSender
      );
      await a5Rig.stopVoice({ action: 'stopVoice', payload: { sessionId: 'sess-a5' } }, {} as chrome.runtime.MessageSender);
      a5ScrubGate.resolve?.();
      a5WaitResolvers.get('a5-task-2')?.();
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(a5Rig.voiceEvents).toEqual([]);

      // --- Probe A6: concurrent overlapping hand_off_to_agent calls during startTask + stopVoice ---
      const a6StartResolvers: Array<(rec: StoredTaskRecord) => void> = [];
      const a6WaitResolvers = new Map<string, () => void>();
      const a6Rig = makeVoiceRig({
        startTask: async () =>
          new Promise<StoredTaskRecord>(resolve => {
            a6StartResolvers.push(resolve);
          }),
        waitForTaskSettled: async id =>
          new Promise<void>(resolve => {
            a6WaitResolvers.set(id, resolve);
          })
      });

      const p1 = a6Rig.dispatch(
        {
          action: 'voiceDispatchTool',
          payload: { sessionId: 'sess-a6', callId: 'call-a6-1', name: 'hand_off_to_agent', args: { request: 'Conc 1' }, tabId: 42 }
        },
        {} as chrome.runtime.MessageSender
      );
      const p2 = a6Rig.dispatch(
        {
          action: 'voiceDispatchTool',
          payload: { sessionId: 'sess-a6', callId: 'call-a6-2', name: 'hand_off_to_agent', args: { request: 'Conc 2' }, tabId: 42 }
        },
        {} as chrome.runtime.MessageSender
      );
      await vi.waitFor(() => {
        expect(a6StartResolvers.length).toBe(2);
      });
      a6StartResolvers[0]?.(makeTask('a6-task-1', 'Answer from conc-1'));
      await p1;
      a6StartResolvers[1]?.(makeTask('a6-task-2', 'Answer from conc-2'));
      await p2;

      expect(a6Rig.stoppedTaskIds).toContain('a6-task-1');
      await a6Rig.stopVoice({ action: 'stopVoice', payload: { sessionId: 'sess-a6' } }, {} as chrome.runtime.MessageSender);
      a6WaitResolvers.get('a6-task-1')?.();
      a6WaitResolvers.get('a6-task-2')?.();
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(a6Rig.voiceEvents).toEqual([]);

      // --- Probe A7: stopVoice firing while hand_off_to_agent awaits startTask ---
      const a7StartGate: { resolve: ((rec: StoredTaskRecord) => void) | null } = { resolve: null };
      const a7WaitResolvers = new Map<string, () => void>();
      const a7Rig = makeVoiceRig({
        startTask: async () =>
          new Promise<StoredTaskRecord>(resolve => {
            a7StartGate.resolve = resolve;
          }),
        waitForTaskSettled: async id =>
          new Promise<void>(resolve => {
            a7WaitResolvers.set(id, resolve);
          })
      });

      const a7Call = a7Rig.dispatch(
        {
          action: 'voiceDispatchTool',
          payload: { sessionId: 'sess-a7', callId: 'call-a7', name: 'hand_off_to_agent', args: { request: 'Late task' }, tabId: 42 }
        },
        {} as chrome.runtime.MessageSender
      );
      await vi.waitFor(() => {
        expect(a7StartGate.resolve).not.toBeNull();
      });
      await a7Rig.stopVoice({ action: 'stopVoice', payload: { sessionId: 'sess-a7' } }, {} as chrome.runtime.MessageSender);
      a7StartGate.resolve?.(makeTask('a7-task-1', 'Leaked after stopVoice during startTask'));
      await a7Call;
      a7WaitResolvers.get('a7-task-1')?.();
      await new Promise(resolve => setTimeout(resolve, 30));

      expect(a7Rig.stoppedTaskIds).toContain('a7-task-1');
      expect(a7WaitResolvers.size).toBe(0);
      expect(a7Rig.voiceEvents).toEqual([]);

      // --- end tool handler unconditionally aborts an active hand-off watcher ---
      const endWaitResolvers = new Map<string, () => void>();
      const endRig = makeVoiceRig({
        startTask: async () => makeTask('end-task-1', 'Should not leak after end'),
        waitForTaskSettled: async id =>
          new Promise<void>(resolve => {
            endWaitResolvers.set(id, resolve);
          })
      });

      await endRig.dispatch(
        {
          action: 'voiceDispatchTool',
          payload: {
            sessionId: 'sess-end',
            callId: 'call-end-1',
            name: 'hand_off_to_agent',
            args: { request: 'Task before end' },
            tabId: 42
          }
        },
        {} as chrome.runtime.MessageSender
      );
      await vi.waitFor(() => {
        expect(endWaitResolvers.has('end-task-1')).toBe(true);
      });
      await endRig.dispatch(
        {
          action: 'voiceDispatchTool',
          payload: { sessionId: 'sess-end', callId: 'call-end-bye', name: 'end', args: {}, tabId: 42 }
        },
        {} as chrome.runtime.MessageSender
      );
      endWaitResolvers.get('end-task-1')?.();
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(endRig.voiceEvents).toEqual([]);
    });

    it('[CHAL4-2] enforces JSON.stringify(out).length <= 256 with zero lone surrogates even with JSON-escaped control chars across all fallback keys', () => {
      const hasLoneSurrogate = (s: string): boolean => {
        for (let i = 0; i < s.length; i += 1) {
          const code = s.charCodeAt(i);
          if (code >= 0xd800 && code <= 0xdbff) {
            const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
            if (next < 0xdc00 || next > 0xdfff) {
              return true;
            }
            i += 1;
          } else if (code >= 0xdc00 && code <= 0xdfff) {
            return true;
          }
        }
        return false;
      };

      const cases: Array<Record<string, unknown>> = [
        {
          status: 'answered',
          scheduling: 'WHEN_IDLE',
          kind: 'agent answer',
          handOffCallId: '\u0000'.repeat(200),
          spokenResult: '\u0000'.repeat(200),
          about_this: 'x'.repeat(300)
        },
        {
          status: '\u0000'.repeat(32),
          scheduling: '\u0000'.repeat(32),
          kind: '\u0000'.repeat(32),
          handOffCallId: '\u0000'.repeat(128),
          spokenResult: '\u0000'.repeat(128),
          about_this: 'x'.repeat(300)
        },
        {
          status: `${'\u0000'.repeat(10)}${'🚀'.repeat(15)}`,
          scheduling: `${'🚀'.repeat(15)}${'\u0000'.repeat(10)}`,
          kind: `${'\u0000'.repeat(10)}${'🚀'.repeat(15)}`,
          handOffCallId: `${'🚀'.repeat(50)}${'\u0000'.repeat(50)}`,
          spokenResult: `${'🚀'.repeat(50)}${'\u0000'.repeat(50)}`,
          about_this: 'x'.repeat(300)
        }
      ];

      for (const payload of cases) {
        const out = capSpokenResult(payload, 256);
        const serialized = JSON.stringify(out);
        expect(serialized.length).toBeLessThanOrEqual(256);
        for (const val of Object.values(out)) {
          if (typeof val === 'string') {
            expect(hasLoneSurrogate(val)).toBe(false);
          }
        }
      }
    });
  });
});
