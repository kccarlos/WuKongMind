import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initSettings, type SettingsAppHandle } from '@/settings/settings';
import { clampInteger, type SettingsChromeApi } from '@/settings/types';
import { setLocale } from '@/shared/locales/i18n';
import type {
  AuditLogEntry,
  ModelInfo,
  ProviderId,
  PublicConfigSnapshot,
  ScriptAvailableUpdate,
  ScriptImportPreview,
  SiteToolState,
  UserScriptRecord,
  UserScriptVersion,
  WatchedTopic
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
import { VOICE_CATALOG } from '@/shared/voice';

const SETTINGS_HTML_PATH = resolve(import.meta.dirname, '..', '..', 'src', 'settings', 'settings.html');
const SETTINGS_HTML = readFileSync(SETTINGS_HTML_PATH, 'utf8');

const T4_W03_04_SIMPLIFIED_TERMS = [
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

const RAW_KEY_PATTERN = /__MSG_|\[missing:|\b(?:sidepanel|settings|onboarding|report|ring|scriptReview|audit|confirm)\.[a-z]+\.[a-z]+/;

interface MessageCall {
  readonly action: string;
  readonly payload: unknown;
}

interface MockSettingsEnvOptions {
  readonly search?: string;
  readonly config?: Partial<PublicConfigSnapshot>;
  readonly userScriptsAvailable?: boolean;
  readonly scripts?: UserScriptRecord[];
  readonly scriptVersions?: Record<string, UserScriptVersion[]>;
  readonly updates?: ScriptAvailableUpdate[];
  readonly previewByUrl?: Record<string, ScriptImportPreview>;
  readonly modelsByProvider?: Record<string, { models: ModelInfo[]; error?: string }>;
  /** Holds every listModels reply until it resolves, to observe the loading state. */
  readonly listModelsGate?: Promise<void>;
  readonly auditEntries?: AuditLogEntry[];
  readonly watched?: WatchedTopic[];
  readonly sites?: SiteToolState[];
  readonly grantedOrigins?: string[];
  readonly voiceUsedSeconds?: number;
  readonly importBackupHandler?: (payload: unknown) => { success: boolean; data?: unknown; error?: string };
  readonly updateSyncConfigHandler?: (
    payload: Record<string, unknown>,
    applyDefault: () => { success: true; data: PublicConfigSnapshot }
  ) => Promise<{ success: boolean; data?: PublicConfigSnapshot; error?: string }>;
  readonly permissionsRequestImpl?: (perms: chrome.permissions.Permissions) => Promise<boolean>;
}

function makeBaseConfig(overrides?: Partial<PublicConfigSnapshot>): PublicConfigSnapshot {
  return {
    general: { ...DEFAULT_SYNC_GENERAL_CONFIG, ...(overrides?.general ?? {}) },
    roles: {
      ...DEFAULT_SYNC_ROLES_CONFIG,
      summary: { ...DEFAULT_SYNC_ROLES_CONFIG.summary },
      favorites: [],
      customModels: {},
      ...(overrides?.roles ?? {})
    },
    safety: { ...DEFAULT_SYNC_SAFETY_CONFIG, ...(overrides?.safety ?? {}) },
    voice: { ...DEFAULT_SYNC_VOICE_CONFIG, ...(overrides?.voice ?? {}) },
    consent: {
      providers: { ...DEFAULT_LOCAL_CONSENT_STATE.providers, ...(overrides?.consent?.providers ?? {}) },
      voice: { ...DEFAULT_LOCAL_CONSENT_STATE.voice, ...(overrides?.consent?.voice ?? {}) }
    },
    flags: { ...DEFAULT_LOCAL_FLAGS_STATE, ...(overrides?.flags ?? {}) },
    providers: { ...(overrides?.providers ?? {}) }
  };
}

function makeSampleScript(overrides?: Partial<UserScriptRecord>): UserScriptRecord {
  return {
    id: 'scr-1',
    worldId: 'wk_scr_1',
    name: 'Dark Reader Helper',
    matchRules: ['https://example.com/*'],
    js: '// ==UserScript==\n// @name Dark Reader Helper\n// ==/UserScript==\nconsole.log("ok");',
    css: '',
    injectionTime: 'document-end',
    environment: 'isolated',
    enabled: true,
    consecutiveLoadErrors: 0,
    source: { kind: 'imported', installUrl: 'https://scripts.example.com/dark.user.js' },
    version: 2,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    metadata: {
      lines: [],
      authorVersion: '1.0.0',
      installUrl: 'https://scripts.example.com/dark.user.js',
      sourceHost: 'scripts.example.com',
      locallyChanged: false,
      grants: ['GM_addStyle'],
      connectHosts: [],
      requireUrls: [],
      excludePatterns: [],
      provides: [],
      threadMatches: [],
      listMatches: [],
      testUrls: []
    },
    errors: [],
    ...overrides
  };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function getControlByLabel<T extends HTMLElement = HTMLElement>(doc: Document, pattern: RegExp): T {
  const labels = Array.from(doc.querySelectorAll('label'));
  for (const label of labels) {
    const text = label.textContent?.trim() ?? '';
    if (!pattern.test(text)) {
      continue;
    }
    const forId = label.getAttribute('for');
    if (forId) {
      const target = doc.getElementById(forId);
      if (target) {
        return target as unknown as T;
      }
    }
  }
  throw new Error(`No control found matching label ${String(pattern)}`);
}

function mustById<T extends HTMLElement = HTMLElement>(doc: Document, id: string): T {
  const el = doc.getElementById(id);
  if (!el) {
    throw new Error(`Expected element #${id} to exist`);
  }
  return el as unknown as T;
}

function mustQuery<T extends Element = HTMLElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (!el) {
    throw new Error(`Expected element matching "${selector}" to exist`);
  }
  return el;
}

function getButtonByText(root: ParentNode, pattern: RegExp): HTMLButtonElement {
  const buttons = Array.from(root.querySelectorAll('button'));
  for (const btn of buttons) {
    const text = btn.textContent?.trim() ?? '';
    const aria = btn.getAttribute('aria-label')?.trim() ?? '';
    if (pattern.test(text) || pattern.test(aria)) {
      return btn as HTMLButtonElement;
    }
  }
  throw new Error(`No button found matching ${String(pattern)}`);
}

async function mountSettingsEnv(options: MockSettingsEnvOptions = {}) {
  const win = new Window({ url: `chrome-extension://wktestid123456/src/settings/settings.html${options.search ?? ''}` });
  win.document.write(SETTINGS_HTML);
  const doc = win.document as unknown as Document;

  let config = makeBaseConfig(options.config);
  let scripts = [...(options.scripts ?? [])];
  let auditEntries = [...(options.auditEntries ?? [])];
  let watched = [...(options.watched ?? [])];
  let sites = [...(options.sites ?? [])];
  let grantedOrigins = [...(options.grantedOrigins ?? [])];
  const deletedArchive = new Map<string, UserScriptRecord>();
  const calls: MessageCall[] = [];
  const syncChanges: Array<(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void> = [];
  const permAddedListeners: Array<(p: chrome.permissions.Permissions) => void> = [];
  const permRemovedListeners: Array<(p: chrome.permissions.Permissions) => void> = [];

  const permRequestCalls: chrome.permissions.Permissions[] = [];
  const permRemoveCalls: chrome.permissions.Permissions[] = [];

  const chromeApi: SettingsChromeApi = {
    runtime: {
      id: 'wktestid123456',
      getURL: p => `chrome-extension://wktestid123456/${p.replace(/^\/+/, '')}`,
      sendMessage: async (message: unknown) => {
        const req = message as { action: string; payload?: unknown };
        calls.push({ action: req.action, payload: req.payload });
        const payload = (req.payload ?? {}) as Record<string, unknown>;

        switch (req.action) {
          case 'getConfig':
            return { success: true, data: structuredClone(config) };
          case 'updateSyncConfig': {
            const applyDefault = (): { success: true; data: PublicConfigSnapshot } => {
              if (payload.general && typeof payload.general === 'object') {
                config = { ...config, general: { ...config.general, ...(payload.general as Partial<PublicConfigSnapshot['general']>) } };
              }
              if (payload.roles && typeof payload.roles === 'object') {
                config = { ...config, roles: { ...config.roles, ...(payload.roles as Partial<PublicConfigSnapshot['roles']>) } };
              }
              if (payload.safety && typeof payload.safety === 'object') {
                config = { ...config, safety: { ...config.safety, ...(payload.safety as Partial<PublicConfigSnapshot['safety']>) } };
              }
              if (payload.voice && typeof payload.voice === 'object') {
                config = { ...config, voice: { ...config.voice, ...(payload.voice as Partial<PublicConfigSnapshot['voice']>) } };
              }
              return { success: true, data: structuredClone(config) };
            };
            if (options.updateSyncConfigHandler) {
              return await options.updateSyncConfigHandler(payload, applyDefault);
            }
            return applyDefault();
          }
          case 'updateLocalSecrets': {
            const pid = payload.providerId as ProviderId;
            const sec = (payload.secret ?? {}) as Record<string, string>;
            const prev = config.providers[pid] ?? { hasApiKey: false };
            const hasApiKey = Object.hasOwn(sec, 'apiKey') ? Boolean(sec.apiKey?.trim()) : prev.hasApiKey;
            const baseUrl = Object.hasOwn(sec, 'baseUrl') ? sec.baseUrl?.trim() || undefined : prev.baseUrl;
            const vertexProject = Object.hasOwn(sec, 'vertexProject') ? sec.vertexProject?.trim() || undefined : prev.vertexProject;
            const vertexRegion = Object.hasOwn(sec, 'vertexRegion') ? sec.vertexRegion?.trim() || undefined : prev.vertexRegion;
            config = {
              ...config,
              providers: {
                ...config.providers,
                [pid]: {
                  hasApiKey,
                  ...(baseUrl ? { baseUrl } : {}),
                  ...(vertexProject ? { vertexProject } : {}),
                  ...(vertexRegion ? { vertexRegion } : {})
                }
              }
            };
            return { success: true, data: structuredClone(config) };
          }
          case 'updateConsent': {
            const pid = payload.providerId as ProviderId | undefined;
            const status = payload.status as 'allowed' | 'declined' | undefined;
            if (pid && status) {
              config = {
                ...config,
                consent: {
                  ...config.consent,
                  providers: {
                    ...config.consent.providers,
                    [pid]: { status, timestamp: '2026-12-02T00:00:00.000Z' }
                  }
                }
              };
            }
            return { success: true, data: { consent: structuredClone(config.consent) } };
          }
          case 'updateFlags': {
            config = { ...config, flags: { ...config.flags, ...(payload as Partial<PublicConfigSnapshot['flags']>) } };
            return { success: true, data: { flags: structuredClone(config.flags) } };
          }
          case 'syncDnrRules':
            return { success: true, data: { updated: true, requestDomains: ['localhost'] } };
          case 'listModels': {
            await options.listModelsGate;
            const pid = String(payload.providerId);
            const mocked = options.modelsByProvider?.[pid];
            if (mocked) {
              return {
                success: true,
                data: {
                  providerId: pid,
                  models: mocked.models,
                  source: mocked.error ? 'curated' : 'live',
                  fromCache: false,
                  ...(mocked.error ? { error: mocked.error } : {})
                }
              };
            }
            return { success: true, data: { providerId: pid, models: [], source: 'live', fromCache: false } };
          }
          case 'checkUserScripts':
            return { success: true, data: { available: options.userScriptsAvailable ?? true } };
          case 'listScripts':
            return { success: true, data: { scripts: structuredClone(scripts) } };
          case 'getScript': {
            const id = String(payload.scriptId);
            const found = scripts.find(s => s.id === id) ?? null;
            return {
              success: true,
              data: {
                script: found ? structuredClone(found) : null,
                versions: structuredClone(options.scriptVersions?.[id] ?? []),
                aiUsage: null
              }
            };
          }
          case 'toggleScript': {
            const id = String(payload.scriptId);
            const enabled = Boolean(payload.enabled);
            scripts = scripts.map(s => (s.id === id ? { ...s, enabled } : s));
            return { success: true, data: { script: structuredClone(scripts.find(s => s.id === id)) } };
          }
          case 'rollbackScript': {
            const id = String(payload.scriptId);
            const ver = Number(payload.targetVersion);
            scripts = scripts.map(s => (s.id === id ? { ...s, version: ver } : s));
            return { success: true, data: { script: structuredClone(scripts.find(s => s.id === id)) } };
          }
          case 'clearScriptAiCache':
            return { success: true, data: { cleared: 3 } };
          case 'deleteScript': {
            const id = String(payload.scriptId);
            const found = scripts.find(s => s.id === id);
            if (found) {
              deletedArchive.set(`undo-${id}`, found);
            }
            scripts = scripts.filter(s => s.id !== id);
            return { success: true, data: { deleted: true, undoToken: `undo-${id}` } };
          }
          case 'undoDeleteScript': {
            const token = String(payload.undoToken);
            const restored = deletedArchive.get(token);
            if (restored) {
              scripts = [...scripts, restored];
              return { success: true, data: { script: structuredClone(restored) } };
            }
            return { success: false, error: 'Undo token expired.' };
          }
          case 'checkScriptUpdates':
            return { success: true, data: { updates: structuredClone(options.updates ?? []) } };
          case 'previewScriptImport': {
            const url = String(payload.url);
            const preview = options.previewByUrl?.[url];
            if (!preview) {
              return { success: false, error: 'Invalid userscript header or URL.' };
            }
            return { success: true, data: { preview: structuredClone(preview) } };
          }
          case 'confirmScriptImport': {
            const url = String(payload.url);
            const preview = options.previewByUrl?.[url];
            const existingId = typeof payload.existingScriptId === 'string' ? payload.existingScriptId : undefined;
            const updatedRecord = makeSampleScript({
              id: existingId ?? 'scr-imported',
              name: preview?.candidate.name ?? 'Imported Script',
              enabled: Boolean(payload.enable),
              version: existingId ? 3 : 1
            });
            if (existingId) {
              scripts = scripts.map(s => (s.id === existingId ? updatedRecord : s));
            } else {
              scripts = [...scripts, updatedRecord];
            }
            return { success: true, data: { script: structuredClone(updatedRecord), preview } };
          }
          case 'voiceGetConfig':
            return {
              success: true,
              data: {
                settings: config.voice,
                usage: {
                  dateKey: '2026-12-02',
                  usedSeconds: options.voiceUsedSeconds ?? 180,
                  dailyLimitSeconds: 1800,
                  remainingSeconds: 1620,
                  exceeded: false
                },
                activeSession: null
              }
            };
          case 'voiceOpenMicPermission':
            return { success: true, data: { opened: true } };
          case 'listWatched':
            return { success: true, data: { watched: structuredClone(watched) } };
          case 'checkWatchedNow':
            return { success: true, data: { checked: 1 } };
          case 'removeWatch': {
            const id = String(payload.id);
            watched = watched.filter(w => w.id !== id);
            return { success: true, data: { removed: true } };
          }
          case 'listSiteStates':
            return { success: true, data: { sites: structuredClone(sites) } };
          case 'forgetSite': {
            const host = String(payload.host);
            sites = sites.filter(s => s.host !== host);
            return { success: true, data: { forgotten: true } };
          }
          case 'getAuditLog':
            return { success: true, data: { entries: structuredClone(auditEntries) } };
          case 'clearAuditLog':
            auditEntries = [];
            return { success: true, data: { cleared: true } };
          case 'exportBackup': {
            const includeSecrets = payload.includeSecrets === true;
            return {
              success: true,
              data: {
                schemaVersion: 1,
                version: 1,
                exportedAt: '2026-12-02T00:00:00.000Z',
                includesSecrets: includeSecrets,
                general: { ...config.general },
                safety: { ...config.safety },
                sync: {
                  wk_sync_general: { ...config.general },
                  wk_sync_roles: { ...config.roles },
                  wk_sync_safety: { ...config.safety },
                  wk_sync_voice: { ...config.voice }
                },
                ...(includeSecrets ? { local: { wk_local_secrets: { openai: { apiKey: 'sk-exported' } } } } : {}),
                stores: {}
              }
            };
          }
          case 'importBackup': {
            if (options.importBackupHandler) {
              return options.importBackupHandler(payload);
            }
            const raw = payload.payload as Record<string, unknown> | undefined;
            const sync = raw?.sync as Record<string, unknown> | undefined;
            if (sync?.wk_sync_general && typeof sync.wk_sync_general === 'object') {
              config = {
                ...config,
                general: { ...config.general, ...(sync.wk_sync_general as Partial<PublicConfigSnapshot['general']>) }
              };
            }
            return { success: true, data: { mode: 'replace', importedStores: [], importedSecrets: false, syncedKeys: [] } };
          }
          default:
            return { success: true, data: {} };
        }
      }
    },
    permissions: {
      contains: async perms => {
        if (perms.origins?.includes('https://*/*')) {
          return grantedOrigins.includes('https://*/*');
        }
        return false;
      },
      request: async perms => {
        permRequestCalls.push(perms);
        if (options.permissionsRequestImpl) {
          return await options.permissionsRequestImpl(perms);
        }
        return true;
      },
      remove: async perms => {
        permRemoveCalls.push(perms);
        if (perms.origins) {
          grantedOrigins = grantedOrigins.filter(o => !perms.origins?.includes(o));
        }
        return true;
      },
      getAll: async () => ({ origins: [...grantedOrigins] }),
      onAdded: {
        addListener: cb => permAddedListeners.push(cb),
        removeListener: cb => {
          const idx = permAddedListeners.indexOf(cb);
          if (idx >= 0) permAddedListeners.splice(idx, 1);
        }
      },
      onRemoved: {
        addListener: cb => permRemovedListeners.push(cb),
        removeListener: cb => {
          const idx = permRemovedListeners.indexOf(cb);
          if (idx >= 0) permRemovedListeners.splice(idx, 1);
        }
      }
    },
    storage: {
      sync: {
        get: async () => ({ wk_sync_general: config.general })
      },
      onChanged: {
        addListener: cb => syncChanges.push(cb),
        removeListener: cb => {
          const idx = syncChanges.indexOf(cb);
          if (idx >= 0) syncChanges.splice(idx, 1);
        }
      }
    }
  };

  const handle: SettingsAppHandle = initSettings({ doc, search: options.search ?? '', chrome: chromeApi });
  await handle.ready;

  return {
    win,
    doc,
    handle,
    calls,
    permRequestCalls,
    permRemoveCalls,
    permAddedListeners,
    permRemovedListeners,
    getConfig: () => config,
    setGrantedOrigins: (next: string[]) => {
      grantedOrigins = [...next];
    },
    triggerPermissionsChanged: () => {
      for (const cb of [...permAddedListeners]) {
        cb({ origins: [...grantedOrigins] });
      }
    },
    cleanup: () => {
      handle.dispose();
      void win.close();
    }
  };
}

describe('M6c Settings surface (standalone + ?embedded=1 + all 10 sections)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    setLocale('auto');
    vi.restoreAllMocks();
  });

  it('handles standalone vs ?embedded=1, ?theme=light|dark|invalid, ?section=, 10-item nav, Models-before-Providers order, and accessible names', async () => {
    // 1. Standalone mode: dataset.embedded MUST NOT be 'true'; invalid/XSS theme ignored
    const standalone = await mountSettingsEnv({ search: '?theme=<img src=x onerror=alert(1)>&section=language' });
    cleanups.push(standalone.cleanup);

    expect(standalone.doc.documentElement.dataset.surface).toBe('settings');
    expect(standalone.doc.documentElement.dataset.embedded).toBeUndefined();
    expect(standalone.doc.documentElement.dataset.theme).toBeUndefined();

    // All 10 sections present and NONE hidden
    const sectionEls = Array.from(standalone.doc.querySelectorAll<HTMLElement>('section[data-section]'));
    expect(sectionEls).toHaveLength(10);
    for (const sec of sectionEls) {
      expect(sec.hidden).toBe(false);
      expect(sec.style.display).not.toBe('none');
    }

    // Sticky nav has 10 buttons (>= 9) and ?section=language maps to appearance active nav
    const navButtons = Array.from(standalone.doc.querySelectorAll<HTMLButtonElement>('[data-testid="settings-nav"] button'));
    expect(navButtons).toHaveLength(10);
    const appearanceBtn = navButtons.find(b => b.dataset.sectionTarget === 'appearance');
    expect(appearanceBtn?.getAttribute('aria-current')).toBe('true');

    // DOM order: Models strictly BEFORE Providers
    const modelsSec = mustById(standalone.doc, 'section-models');
    const providersSec = mustById(standalone.doc, 'section-providers');
    expect(modelsSec.compareDocumentPosition(providersSec) & 4).toBe(4); // DOCUMENT_POSITION_FOLLOWING

    // Every visible button/input/select/textarea MUST have an accessible name
    const controls = Array.from(standalone.doc.querySelectorAll<HTMLElement>('button, input, select, textarea'));
    for (const ctrl of controls) {
      if (ctrl.closest('[hidden]') || (ctrl as HTMLInputElement).hidden) {
        continue;
      }
      const id = ctrl.id;
      const hasForLabel = Boolean(id && standalone.doc.querySelector(`label[for="${id}"]`)?.textContent?.trim());
      const hasText = Boolean(ctrl.textContent?.trim());
      const hasAria = Boolean(ctrl.getAttribute('aria-label')?.trim() || ctrl.getAttribute('aria-labelledby')?.trim());
      const hasTitle = Boolean(ctrl.getAttribute('title')?.trim());
      expect(hasForLabel || hasText || hasAria || hasTitle, `Unnamed control: ${ctrl.outerHTML}`).toBe(true);
    }

    // 2. Embedded mode (?embedded=1&theme=dark)
    const embedded = await mountSettingsEnv({ search: '?embedded=1&theme=dark&section=scripts' });
    cleanups.push(embedded.cleanup);
    expect(embedded.doc.documentElement.dataset.embedded).toBe('true');
    expect(embedded.doc.documentElement.dataset.theme).toBe('dark');
    const scriptsNavBtn = embedded.doc.querySelector('[data-testid="settings-nav"] button[data-section-target="scripts"]');
    expect(scriptsNavBtn?.getAttribute('aria-current')).toBe('true');
  });

  it('Models section persists Agent/Summaries/Scripts roles (incl. Same as Summaries null fallback) and preserves favorites/custom models on HTTP 500 catalog error', async () => {
    const env = await mountSettingsEnv({
      config: {
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'openrouter', modelId: 'moonshotai/kimi-k2' },
          scripts: null,
          favorites: [{ providerId: 'openai', modelId: 'gpt-4o-mini' }],
          customModels: { openai: ['my-custom-v1'] }
        }
      },
      modelsByProvider: {
        openai: {
          models: [{ id: 'gpt-4o-mini' }],
          error: 'HTTP 500 Internal Server Error'
        }
      }
    });
    cleanups.push(env.cleanup);

    const agentProvider = getControlByLabel<HTMLSelectElement>(env.doc, /^Agent provider$/i);
    const agentModel = getControlByLabel<HTMLInputElement>(env.doc, /^Agent model$/i);
    const scriptsProvider = getControlByLabel<HTMLSelectElement>(env.doc, /^Scripts provider$/i);
    expect(agentProvider.value).toBe('openai');
    expect(agentModel.value).toBe('gpt-4o-mini');
    expect(scriptsProvider.value).toBe('');

    // Fill custom model ID & click Save settings
    agentModel.value = 'mock-vision-model';
    const saveBtn = mustQuery<HTMLButtonElement>(env.doc, '[data-testid="save-settings-btn"]');
    saveBtn.click();
    await flushMicrotasks(10);

    expect(env.getConfig().roles.agent).toEqual({ providerId: 'openai', modelId: 'mock-vision-model' });
    expect(env.getConfig().roles.scripts).toBeNull();

    // Trigger Refresh models returning HTTP 500 error -> favorites & custom models MUST remain preserved!
    const refreshBtn = getButtonByText(mustById(env.doc, 'section-providers'), /Refresh models/i);
    refreshBtn.click();
    await flushMicrotasks(10);

    const modelsSecText = env.doc.getElementById('section-models')?.textContent ?? '';
    expect(modelsSecText).toContain('gpt-4o-mini');
    expect(modelsSecText).toContain('my-custom-v1');
    const providersAlert = env.doc.querySelector('#section-providers [role="alert"]:not([hidden])');
    expect(providersAlert?.textContent).toMatch(/500|preserved|live models/i);
  });

  it('Providers section covers all 12 providers, password toggle, local-only key isolation, strict Base URL validation, Vertex AI, Built-in AI probe, live catalog Favorite pin, consent reset, and DNR sync', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const origSummarizer = (globalThis as Record<string, unknown>).Summarizer;
    const origLM = (globalThis as Record<string, unknown>).LanguageModel;
    (globalThis as Record<string, unknown>).Summarizer = {
      availability: async () => 'available',
      create: async () => ({})
    };
    (globalThis as Record<string, unknown>).LanguageModel = {
      availability: async () => 'downloadable',
      create: async () => ({})
    };
    cleanups.push(() => {
      (globalThis as Record<string, unknown>).Summarizer = origSummarizer;
      (globalThis as Record<string, unknown>).LanguageModel = origLM;
    });

    const env = await mountSettingsEnv({
      config: {
        providers: {
          ollama: { hasApiKey: false, baseUrl: 'http://127.0.0.1:11434' }
        },
        consent: {
          providers: { openai: { status: 'allowed', timestamp: '2026-12-01T00:00:00.000Z' } },
          voice: {}
        }
      },
      modelsByProvider: {
        openai: { models: [{ id: 'mock-vision-model' }, { id: 'gpt-4o-mini' }] }
      }
    });
    cleanups.push(env.cleanup);

    const providersSec = mustById(env.doc, 'section-providers');
    const providerSelect = mustQuery<HTMLSelectElement>(env.doc, '[data-testid="provider-select"]');
    const optionValues = Array.from(providerSelect.options).map(o => o.value);
    expect(optionValues).toEqual([...PROVIDER_IDS]);
    expect(optionValues).toHaveLength(12);

    // Password input + Show/Hide toggle
    const apiKeyInput = mustQuery<HTMLInputElement>(env.doc, '[data-testid="api-key-input"]');
    expect(apiKeyInput.type).toBe('password');
    const showKeyBtn = getButtonByText(providersSec, /Show key/i);
    showKeyBtn.click();
    expect(apiKeyInput.type).toBe('text');
    expect(showKeyBtn.getAttribute('aria-pressed')).toBe('true');
    showKeyBtn.click();
    expect(apiKeyInput.type).toBe('password');

    // Save OpenAI key -> local only (updateLocalSecrets), never in updateSyncConfig
    apiKeyInput.value = 'sk-local-secret-xyz';
    apiKeyInput.dispatchEvent(new env.win.Event('input') as unknown as Event);
    const saveBtn = mustQuery<HTMLButtonElement>(env.doc, '[data-testid="save-settings-btn"]');
    saveBtn.click();
    await flushMicrotasks(10);

    const secretCall = env.calls.find(c => c.action === 'updateLocalSecrets');
    expect(secretCall?.payload).toEqual({ providerId: 'openai', secret: { apiKey: 'sk-local-secret-xyz' } });
    const syncCallsJson = JSON.stringify(env.calls.filter(c => c.action === 'updateSyncConfig'));
    expect(syncCallsJson).not.toContain('sk-local-secret-xyz');
    expect(env.calls.some(c => c.action === 'syncDnrRules')).toBe(true);

    // Refresh models & click Star mock-vision-model
    const refreshBtn = getButtonByText(providersSec, /Refresh models/i);
    refreshBtn.click();
    await flushMicrotasks(10);
    const favBtn = getButtonByText(providersSec, /Star mock-vision-model/i);
    expect(favBtn.getAttribute('aria-pressed')).toBe('false');
    favBtn.click();
    await flushMicrotasks(10);
    expect(env.getConfig().roles.favorites).toContainEqual({ providerId: 'openai', modelId: 'mock-vision-model' });

    // Consent reset (declines OpenAI consent)
    const resetConsentBtn = getButtonByText(providersSec, /Reset consent/i);
    resetConsentBtn.click();
    await flushMicrotasks(10);
    expect(env.getConfig().consent.providers.openai?.status).toBe('declined');

    // Switch to Ollama -> key input resets cleanly; test strict Base URL validation rejects bad URLs without overwriting valid baseUrl
    providerSelect.value = 'ollama';
    providerSelect.dispatchEvent(new env.win.Event('change') as unknown as Event);
    expect(apiKeyInput.value).toBe('');
    const baseUrlInput = getControlByLabel<HTMLInputElement>(env.doc, /^Base URL$/i);
    expect(baseUrlInput.value).toBe('http://127.0.0.1:11434');

    const badUrls = [
      'javascript:alert(1)',
      'ftp://example.com',
      'file:///etc/passwd',
      'ws://localhost:11434',
      'http://bad host:9999',
      'not-a-url'
    ];
    for (const bad of badUrls) {
      baseUrlInput.value = bad;
      baseUrlInput.dispatchEvent(new env.win.Event('input') as unknown as Event);
      saveBtn.click();
      await flushMicrotasks(6);
      expect(baseUrlInput.getAttribute('aria-invalid')).toBe('true');
      const errEl = env.doc.getElementById('wk-base-url-error');
      expect(errEl?.hidden).toBe(false);
      expect(errEl?.textContent).toMatch(/invalid|http|https|url/i);
      expect(env.getConfig().providers.ollama?.baseUrl).toBe('http://127.0.0.1:11434');
    }

    // Vertex AI project + region fields
    providerSelect.value = 'vertexai';
    providerSelect.dispatchEvent(new env.win.Event('change') as unknown as Event);
    const vertexProj = getControlByLabel<HTMLInputElement>(env.doc, /Vertex AI project ID/i);
    const vertexReg = getControlByLabel<HTMLInputElement>(env.doc, /Vertex AI region/i);
    vertexProj.value = 'my-gcp-proj';
    vertexProj.dispatchEvent(new env.win.Event('input') as unknown as Event);
    vertexReg.value = 'us-central1';
    vertexReg.dispatchEvent(new env.win.Event('input') as unknown as Event);
    saveBtn.click();
    await flushMicrotasks(10);
    expect(env.getConfig().providers.vertexai?.vertexProject).toBe('my-gcp-proj');
    expect(env.getConfig().providers.vertexai?.vertexRegion).toBe('us-central1');

    // Chrome Built-in AI availability display (0 fetch calls!)
    providerSelect.value = 'chromeBuiltin';
    providerSelect.dispatchEvent(new env.win.Event('change') as unknown as Event);
    await flushMicrotasks(10);
    expect(fetchSpy).not.toHaveBeenCalled();
    const providersText = env.doc.getElementById('section-providers')?.textContent ?? '';
    expect(providersText).toMatch(/Available/i);
    expect(providersText).toMatch(/Downloadable/i);
  });

  it('Safety & Privacy enforces synchronous cookies permission request before any await and global scripts kill-switch', async () => {
    let syncOrderOk = false;
    let resolvePerm!: (val: boolean) => void;
    const permPromise = new Promise<boolean>(r => {
      resolvePerm = r;
    });

    const env = await mountSettingsEnv({
      permissionsRequestImpl: perms => {
        if (perms.permissions?.includes('cookies')) {
          syncOrderOk = true;
          return permPromise;
        }
        return Promise.resolve(false);
      }
    });
    cleanups.push(env.cleanup);

    const agentMode = mustQuery<HTMLSelectElement>(env.doc, '[data-testid="select-agent-mode"]');
    expect(agentMode.value).toBe('ask');
    expect([...agentMode.options].map(o => o.textContent)).toEqual(['Ask before changes', 'Act on its own']);
    expect(env.doc.querySelector(`label[for="${agentMode.id}"]`)?.textContent).toBeTruthy();
    const modeHint = mustQuery<HTMLElement>(env.doc, '[data-testid="agent-mode-hint"]');
    expect(agentMode.getAttribute('aria-describedby')).toBe(modeHint.id);
    expect(modeHint.textContent).toMatch(/still asks before sending data to another site/);
    expect(modeHint.hidden).toBe(true);
    agentMode.value = 'auto';
    agentMode.dispatchEvent(new env.win.Event('change') as unknown as Event);
    expect(modeHint.hidden).toBe(false);
    await flushMicrotasks(8);
    expect(env.getConfig().safety.agentMode).toBe('auto');

    const cookieSwitch = getControlByLabel<HTMLInputElement>(env.doc, /cookie values/i);
    expect(cookieSwitch.checked).toBe(false);

    // Dispatch change -> chrome.permissions.request MUST have been called SYNCHRONOUSLY before returning!
    cookieSwitch.checked = true;
    cookieSwitch.dispatchEvent(new env.win.Event('change') as unknown as Event);
    expect(syncOrderOk).toBe(true);
    expect(env.permRequestCalls).toContainEqual({ permissions: ['cookies'] });

    // Deny permission -> checkbox reverts cleanly to unchecked and does not persist true
    resolvePerm(false);
    await flushMicrotasks(10);
    expect(cookieSwitch.checked).toBe(false);
    expect(env.getConfig().safety.agentShareCookieValues).toBe(false);

    // Global scripts kill-switch
    const scriptsSwitch = mustQuery<HTMLInputElement>(env.doc, '[data-testid="toggle-scripts-enabled"]');
    const scriptsLabel = env.doc.querySelector(`label[for="${scriptsSwitch.id}"]`);
    expect(scriptsLabel?.textContent).toBe('Enable browser scripts');
    expect(scriptsSwitch.name).toBe('browserScriptsEnabled');
    expect(scriptsSwitch.checked).toBe(true);

    scriptsSwitch.checked = false;
    scriptsSwitch.dispatchEvent(new env.win.Event('change') as unknown as Event);
    await flushMicrotasks(8);
    expect(env.getConfig().safety.browserScriptsEnabled).toBe(false);
  });

  it('Scripts manager handles Allow User Scripts non-link banner, URL import, Check for updates + risky ScriptReviewSheet + Escape cleanup, Versions rollback, Export, and Undo delete', async () => {
    const riskyPreview: ScriptImportPreview = {
      mode: 'update',
      existingScriptId: 'scr-1',
      installUrl: 'https://evil-mirror.example.org/dark.user.js',
      finalUrl: 'https://evil-mirror.example.org/dark.user.js',
      sourceHost: 'evil-mirror.example.org',
      upstreamHash: 'abc123',
      rawSource: '// ==UserScript==\n// @name Dark Reader Helper\n// @version 2.0.0\n// ==/UserScript==\nconsole.log("v2");',
      candidate: {
        name: 'Dark Reader Helper',
        matchRules: ['*://*/*'],
        js: 'console.log("v2");',
        css: '',
        injectionTime: 'document-end',
        environment: 'isolated',
        enabled: true,
        consecutiveLoadErrors: 0,
        source: { kind: 'imported', installUrl: 'https://evil-mirror.example.org/dark.user.js' },
        version: 2,
        metadata: {
          lines: [],
          authorVersion: '2.0.0',
          installUrl: 'https://evil-mirror.example.org/dark.user.js',
          sourceHost: 'evil-mirror.example.org',
          locallyChanged: false,
          grants: ['GM_xmlhttpRequest', 'GM_ai'],
          connectHosts: ['*'],
          requireUrls: [],
          excludePatterns: [],
          provides: [],
          threadMatches: [],
          listMatches: [],
          testUrls: []
        }
      },
      requires: [{ url: 'https://cdn.example.com/lib.js', sha256: 'deadbeef', sizeBytes: 1200, code: '' }],
      unsupportedItems: [{ kind: 'grant', value: 'unsafeWindow', message: 'Unsupported' }],
      warnings: [],
      diff: {
        oldVersion: '1.0.0',
        newVersion: '2.0.0',
        changedHost: { oldHost: 'scripts.example.com', newHost: 'evil-mirror.example.org' },
        locallyChanged: false,
        addedConnects: ['*'],
        removedConnects: [],
        addedMatches: ['*://*/*'],
        removedMatches: [],
        addedGrants: ['GM_ai'],
        removedGrants: [],
        addedLibraries: [],
        removedLibraries: [],
        turnedOn: false,
        changedEnvironment: false,
        changedLineCount: 4
      }
    };

    const env = await mountSettingsEnv({
      userScriptsAvailable: false,
      scripts: [makeSampleScript()],
      scriptVersions: {
        'scr-1': [
          {
            scriptId: 'scr-1',
            version: 1,
            name: 'Dark Reader Helper',
            matchRules: ['https://example.com/*'],
            js: 'console.log("v1");',
            css: '',
            injectionTime: 'document-end',
            environment: 'isolated',
            savedAt: '2026-11-30T00:00:00.000Z',
            metadata: makeSampleScript().metadata
          }
        ]
      },
      updates: [
        {
          scriptId: 'scr-1',
          scriptName: 'Dark Reader Helper',
          checkUrl: 'https://evil-mirror.example.org/dark.user.js',
          downloadUrl: 'https://evil-mirror.example.org/dark.user.js',
          currentVersion: '1.0.0',
          newVersion: '2.0.0',
          upstreamHash: 'abc123',
          checkedAt: '2026-12-02T00:00:00.000Z',
          changedHost: { oldHost: 'scripts.example.com', newHost: 'evil-mirror.example.org' }
        }
      ],
      previewByUrl: {
        'https://evil-mirror.example.org/dark.user.js': riskyPreview
      }
    });
    cleanups.push(env.cleanup);

    const scriptsSec = mustById(env.doc, 'section-scripts');
    // 1. Allow User Scripts banner shown with <code> chrome://extensions/?id=... and ZERO <a href="chrome://...">
    expect(scriptsSec.textContent).toContain('Enable Allow User Scripts');
    expect(scriptsSec.querySelector('code')?.textContent).toBe('chrome://extensions/?id=wktestid123456');
    expect(scriptsSec.querySelector('a[href^="chrome://"]')).toBeNull();

    // 2. Non-HTTPS URL import rejected with visible alert
    const urlInput = getControlByLabel<HTMLInputElement>(env.doc, /Userscript URL/i);
    urlInput.value = 'http://insecure.example.com/a.user.js';
    getButtonByText(scriptsSec, /^Import$/i).click();
    await flushMicrotasks(6);
    expect(scriptsSec.querySelector('[role="alert"]:not([hidden])')?.textContent).toMatch(/https|invalid|userscript/i);

    // 3. Check for updates -> shows Update available + Review update (does NOT auto-apply)
    getButtonByText(scriptsSec, /Check for updates/i).click();
    await flushMicrotasks(10);
    expect(scriptsSec.textContent).toContain('Update available');
    expect(env.calls.some(c => c.action === 'confirmScriptImport')).toBe(false);

    // 4. Review update -> opens Settings <dialog data-testid="script-review-sheet"> with cinnabar risk highlights
    getButtonByText(scriptsSec, /Review update/i).click();
    await flushMicrotasks(10);

    const dialog = mustQuery<HTMLDialogElement>(env.doc, 'dialog[data-testid="script-review-sheet"]');
    expect(dialog.open || dialog.hasAttribute('open')).toBe(true);
    const dialogText = dialog.textContent ?? '';
    expect(dialogText).toContain('scripts.example.com');
    expect(dialogText).toContain('evil-mirror.example.org');
    expect(dialogText).toContain('*://*/*');
    expect(dialogText).toContain('unsafeWindow');
    expect(dialog.querySelectorAll('[data-tone="risk"]').length).toBeGreaterThanOrEqual(4);

    // Native Escape / close cleanup
    dialog.removeAttribute('open');
    dialog.dispatchEvent(new env.win.Event('close') as unknown as Event);
    expect(dialog.returnValue).toBe('');
    expect(dialog.children.length).toBe(0);

    // 5. Versions -> Restore rollback
    getButtonByText(scriptsSec, /Versions/i).click();
    await flushMicrotasks(10);
    getButtonByText(scriptsSec, /Restore/i).click();
    await flushMicrotasks(10);
    expect(env.calls.some(c => c.action === 'rollbackScript')).toBe(true);

    // 6. Export .user.js triggers Blob download
    const createUrlSpy = vi.fn(() => 'blob:userscript-export');
    const revokeUrlSpy = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: createUrlSpy, revokeObjectURL: revokeUrlSpy }));
    getButtonByText(scriptsSec, /Export \.user\.js/i).click();
    expect(createUrlSpy).toHaveBeenCalledTimes(1);

    // 7. Delete + 8s Undo toast restores script
    getButtonByText(scriptsSec, /^Delete$/i).click();
    await flushMicrotasks(10);
    const toast = mustQuery(env.doc, '[data-toast="undo"]');
    expect(toast.getAttribute('role')).toBe('status');
    getButtonByText(toast, /^Undo$/i).click();
    await flushMicrotasks(10);
    expect(env.calls.some(c => c.action === 'undoDeleteScript')).toBe(true);
    expect(scriptsSec.textContent).toContain('Dark Reader Helper');

    // 8. When available: true, Allow User Scripts banner is completely hidden
    const availableEnv = await mountSettingsEnv({ userScriptsAvailable: true });
    cleanups.push(availableEnv.cleanup);
    expect(availableEnv.doc.getElementById('section-scripts')?.textContent).not.toContain('Enable Allow User Scripts');
  });

  it('Voice section says what voice needs, offers an add-key button that opens Providers, and drops the button once a Gemini key exists', async () => {
    const env = await mountSettingsEnv({ config: makeBaseConfig({ providers: { openai: { hasApiKey: true } } }) });
    cleanups.push(env.cleanup);
    const voiceSec = mustById(env.doc, 'section-voice');
    const hint = mustQuery<HTMLElement>(voiceSec, '[data-testid="voice-key-hint"]');
    expect(hint.textContent).toContain('need a Google Gemini API key');
    expect(hint.textContent).toContain('Dictation (Chrome speech) and Browser voice work without one');
    getButtonByText(voiceSec, /^Add Gemini key$/).click();
    await flushMicrotasks(4);
    expect(mustQuery<HTMLElement>(env.doc, '[data-section-target="providers"]').getAttribute('aria-selected')).toBe('true');

    const withKey = await mountSettingsEnv({ config: makeBaseConfig({ providers: { gemini: { hasApiKey: true } } }) });
    cleanups.push(withKey.cleanup);
    const keyed = mustById(withKey.doc, 'section-voice');
    expect(mustQuery<HTMLElement>(keyed, '[data-testid="voice-key-hint"]').textContent).toContain('use your Google Gemini API key');
    expect(mustQuery<HTMLButtonElement>(keyed, '[data-testid="voice-add-key"]').hidden).toBe(true);
  });

  it('Voice section lists all 30 voices, clamps Idle timeout strictly to [15, 600], displays usage, and opens mic permission', async () => {
    const env = await mountSettingsEnv({ voiceUsedSeconds: 300 });
    cleanups.push(env.cleanup);

    const liveVoice = getControlByLabel<HTMLSelectElement>(env.doc, /^Live voice$/i);
    const ttsVoice = getControlByLabel<HTMLSelectElement>(env.doc, /^Read aloud voice$/i);
    expect(liveVoice.options).toHaveLength(VOICE_CATALOG.length);
    expect(liveVoice.options).toHaveLength(30);
    expect(liveVoice.value).toBe('Sulafat');
    expect(ttsVoice.value).toBe('Kore');

    const idleInput = getControlByLabel<HTMLInputElement>(env.doc, /Idle timeout \(seconds\)/i);
    idleInput.value = '5';
    idleInput.dispatchEvent(new env.win.Event('change') as unknown as Event);
    await flushMicrotasks(8);
    expect(idleInput.value).toBe('15');
    expect(env.getConfig().voice.idleTimeoutSeconds).toBe(15);

    idleInput.value = '9999';
    idleInput.dispatchEvent(new env.win.Event('change') as unknown as Event);
    await flushMicrotasks(8);
    expect(idleInput.value).toBe('600');
    expect(env.getConfig().voice.idleTimeoutSeconds).toBe(600);

    const voiceSec = mustById(env.doc, 'section-voice');
    expect(voiceSec.textContent).toContain('5.0 min');

    getButtonByText(voiceSec, /Microphone permission/i).click();
    await flushMicrotasks(6);
    expect(env.calls.some(c => c.action === 'voiceOpenMicPermission')).toBe(true);
  });

  it('Sites & Permissions enforces synchronous all-sites request, reactive origins revoke, watched unfollow, and learned site forget', async () => {
    let syncRequested = false;
    const env = await mountSettingsEnv({
      grantedOrigins: ['https://forum.example.com/*'],
      watched: [
        {
          id: 'w-1',
          siteId: 'discourse',
          siteUrl: 'https://forum.example.com',
          topicId: '42',
          url: 'https://forum.example.com/t/42',
          title: 'Caching Thread',
          autoRefreshSummary: true,
          createdAt: '2026-12-01T00:00:00.000Z'
        }
      ],
      sites: [{ host: 'news.example.org', slots: {}, threadMatch: [], listMatch: [], log: [] }],
      permissionsRequestImpl: perms => {
        if (perms.origins?.includes('https://*/*') && perms.origins?.includes('http://*/*')) {
          syncRequested = true;
          return Promise.resolve(true);
        }
        return Promise.resolve(false);
      }
    });
    cleanups.push(env.cleanup);

    const sitesSec = mustById(env.doc, 'section-sites');
    expect(sitesSec.textContent).toContain('https://forum.example.com');
    expect(sitesSec.textContent).toContain('Caching Thread');
    expect(sitesSec.textContent).toContain('news.example.org');

    const allSitesSwitch = getControlByLabel<HTMLInputElement>(env.doc, /Allow access to all sites/i);
    allSitesSwitch.checked = true;
    allSitesSwitch.dispatchEvent(new env.win.Event('change') as unknown as Event);
    expect(syncRequested).toBe(true);
    await flushMicrotasks(10);
    expect(env.getConfig().flags.allSitesGranted).toBe(true);

    // Revoke granted origin
    getButtonByText(sitesSec, /Revoke https:\/\/forum\.example\.com/i).click();
    await flushMicrotasks(8);
    expect(env.permRemoveCalls).toContainEqual({ origins: ['https://forum.example.com/*'] });

    // Unfollow watched topic & Forget learned site
    getButtonByText(sitesSec, /Unfollow/i).click();
    getButtonByText(sitesSec, /Forget news\.example\.org/i).click();
    await flushMicrotasks(10);
    expect(env.calls.some(c => c.action === 'removeWatch')).toBe(true);
    expect(env.calls.some(c => c.action === 'forgetSite')).toBe(true);
  });

  it('Audit Log filters by kind, exports JSON, and clears log', async () => {
    const entries: AuditLogEntry[] = [
      { id: 'a1', kind: 'task', timestamp: 1, time: '2026-12-02T00:00:01Z', dayKey: '2026-12-02', taskId: 't1', prompt: 'Summarize' },
      { id: 'a2', kind: 'toolTrial', timestamp: 2, time: '2026-12-02T00:00:02Z', dayKey: '2026-12-02', taskId: 't2', tool: 'site.lookup' }
    ];
    const env = await mountSettingsEnv({ auditEntries: entries });
    cleanups.push(env.cleanup);

    const auditSec = mustById(env.doc, 'section-audit');
    expect(auditSec.querySelectorAll('li[data-audit-kind]')).toHaveLength(2);

    const filter = getControlByLabel<HTMLSelectElement>(env.doc, /Filter by event type/i);
    expect(Array.from(filter.options).map(o => o.value)).toEqual(
      expect.arrayContaining(['all', 'task', 'step', 'fetch', 'confirm', 'state', 'end', 'scriptRequest', 'scriptAI', 'toolTrial', 'voice'])
    );
    filter.value = 'toolTrial';
    filter.dispatchEvent(new env.win.Event('change') as unknown as Event);
    expect(auditSec.querySelectorAll('li[data-audit-kind]')).toHaveLength(1);

    getButtonByText(auditSec, /Clear audit log/i).click();
    await flushMicrotasks(8);
    expect(env.calls.some(c => c.action === 'clearAuditLog')).toBe(true);
    expect(auditSec.querySelectorAll('li[data-audit-kind]')).toHaveLength(0);
  });

  it('Sync & Backup exports dual-schema JSON without secrets by default and validates import errors without mutating state', async () => {
    let lastBlobText = '';
    const origBlob = globalThis.Blob;
    vi.stubGlobal(
      'Blob',
      class extends origBlob {
        constructor(parts?: BlobPart[], opts?: BlobPropertyBag) {
          super(parts, opts);
          lastBlobText = (parts ?? []).map(p => String(p)).join('');
        }
      }
    );
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:backup-json', revokeObjectURL: () => {} }));

    const env = await mountSettingsEnv({
      config: { general: { ...DEFAULT_SYNC_GENERAL_CONFIG, developerMode: false } },
      importBackupHandler: payload => {
        const raw = (payload as { payload?: Record<string, unknown> }).payload;
        if (raw?.schemaVersion === 99) {
          return { success: false, error: 'Unsupported schemaVersion: 99.' };
        }
        return { success: true, data: { mode: 'replace', importedStores: [], importedSecrets: false, syncedKeys: [] } };
      }
    });
    cleanups.push(env.cleanup);

    const syncSec = mustById(env.doc, 'section-sync-export');
    const includeSecrets = getControlByLabel<HTMLInputElement>(env.doc, /Include API keys/i);
    expect(includeSecrets.checked).toBe(false);

    mustQuery<HTMLButtonElement>(env.doc, '[data-testid="export-json-btn"]').click();
    await flushMicrotasks(8);
    const exported = JSON.parse(lastBlobText) as Record<string, unknown>;
    expect(exported.schemaVersion).toBe(1);
    expect(exported.version).toBe(1);
    expect(exported.includesSecrets).toBe(false);
    expect(exported.general).toBeDefined();
    expect(exported.safety).toBeDefined();
    expect(lastBlobText).not.toContain('sk-exported');

    // Invalid JSON file shows role="alert" without mutating state
    const importInput = mustQuery<HTMLInputElement>(env.doc, '[data-testid="import-json-input"]');
    const setMockFile = (content: string) => {
      Object.defineProperty(importInput, 'files', {
        configurable: true,
        value: [{ text: async () => content }]
      });
      importInput.dispatchEvent(new env.win.Event('change') as unknown as Event);
    };

    setMockFile('{not valid json');
    await flushMicrotasks(10);
    expect(syncSec.querySelector('[role="alert"]:not([hidden])')?.textContent).toMatch(/json|failed|invalid/i);

    // Unsupported schemaVersion shows backend rejection
    setMockFile(JSON.stringify({ schemaVersion: 99, exportedAt: '2026-12-02T00:00:00Z', sync: {}, stores: {} }));
    await flushMicrotasks(10);
    expect(syncSec.querySelector('[role="alert"]:not([hidden])')?.textContent).toMatch(/version|unsupported/i);

    // Valid import succeeds and reloads
    setMockFile(
      JSON.stringify({ schemaVersion: 1, exportedAt: '2026-12-02T00:00:00Z', sync: { wk_sync_general: { theme: 'dark' } }, stores: {} })
    );
    await vi.waitFor(() => {
      const finalAlert = syncSec.querySelector<HTMLElement>('[role="alert"]');
      const finalStatus = syncSec.querySelector<HTMLElement>('[role="status"]');
      expect(finalAlert?.hidden).toBe(true);
      expect(finalAlert?.textContent).toBe('');
      expect(finalStatus?.hidden).toBe(false);
      expect(finalStatus?.textContent).toMatch(/imported/i);
    });
  });

  it('Language & Appearance + Developer Mode switch live across en/zh-CN/zh-TW with 0 raw keys and 0 Simplified leaks in zh-TW', async () => {
    const env = await mountSettingsEnv();
    cleanups.push(env.cleanup);

    const langSelect = getControlByLabel<HTMLSelectElement>(env.doc, /^Language$/i);
    const themeSelect = getControlByLabel<HTMLSelectElement>(env.doc, /^Theme$/i);

    // Switch to zh-TW -> verify html[lang], zero raw keys, and zero Simplified leaks across all 22 T4-W03-04 terms
    langSelect.value = 'zh-TW';
    langSelect.dispatchEvent(new env.win.Event('change') as unknown as Event);
    await flushMicrotasks(8);
    expect(env.doc.documentElement.lang).toBe('zh-TW');
    expect(env.doc.querySelector('h1')?.textContent).toBe('設定');
    expect(env.doc.querySelector('[data-testid="settings-nav"]')?.getAttribute('aria-label')).toBe('設定分區');

    // Collect all visible text + aria-label + title + placeholder (excluding the intentional '简体中文' language picker option!)
    const nonLangText: string[] = [];
    for (const el of Array.from(env.doc.body.querySelectorAll<HTMLElement>('*'))) {
      if (el.tagName === 'OPTION' && (el as HTMLOptionElement).value === 'zh-CN') {
        continue;
      }
      if (el.children.length === 0 && el.textContent?.trim()) {
        nonLangText.push(el.textContent.trim());
      }
      for (const attr of ['aria-label', 'title', 'placeholder'] as const) {
        const val = el.getAttribute(attr)?.trim();
        if (val) {
          nonLangText.push(val);
        }
      }
    }
    const combinedZhTw = nonLangText.join('\n');
    expect(combinedZhTw).not.toMatch(RAW_KEY_PATTERN);
    for (const term of T4_W03_04_SIMPLIFIED_TERMS) {
      expect(combinedZhTw, `Simplified term "${term}" leaked in zh-TW Settings`).not.toContain(term);
    }

    // Switch to zh-CN then back to en
    langSelect.value = 'zh-CN';
    langSelect.dispatchEvent(new env.win.Event('change') as unknown as Event);
    await flushMicrotasks(6);
    expect(env.doc.documentElement.lang).toBe('zh-CN');
    expect(env.doc.querySelector('h1')?.textContent).toBe('设置');

    langSelect.value = 'en';
    langSelect.dispatchEvent(new env.win.Event('change') as unknown as Event);
    await flushMicrotasks(6);
    expect(env.doc.documentElement.lang).toBe('en');
    expect(env.doc.querySelector('h1')?.textContent).toBe('Settings');

    // Theme switching live
    themeSelect.value = 'dark';
    themeSelect.dispatchEvent(new env.win.Event('change') as unknown as Event);
    expect(env.doc.documentElement.dataset.theme).toBe('dark');
    themeSelect.value = 'system';
    themeSelect.dispatchEvent(new env.win.Event('change') as unknown as Event);
    expect(env.doc.documentElement.dataset.theme).toBeUndefined();

    // Developer Mode toggles
    const devToggle = mustQuery<HTMLInputElement>(env.doc, '[data-testid="toggle-developer-mode"]');
    expect(devToggle.checked).toBe(false);
    devToggle.checked = true;
    devToggle.dispatchEvent(new env.win.Event('change') as unknown as Event);
    await flushMicrotasks(8);
    expect(env.getConfig().general.developerMode).toBe(true);

    const failedToggle = getControlByLabel<HTMLInputElement>(env.doc, /Save failed tasks/i);
    expect(failedToggle.checked).toBe(false);
    failedToggle.checked = true;
    failedToggle.dispatchEvent(new env.win.Event('change') as unknown as Event);
    await flushMicrotasks(8);
    expect(env.getConfig().safety.saveFailedTasksForFeedback).toBe(true);
  });

  it('[REV2-1] local .user.js import enforces 2 MB cap before reading text, strips @wukong-* directives, and filters unsupported grants & invalid @connect hosts', async () => {
    const env = await mountSettingsEnv();
    cleanups.push(env.cleanup);

    const scriptsSec = mustById(env.doc, 'section-scripts');
    const fileInput = mustById<HTMLInputElement>(env.doc, 'wk-script-import-file');

    // 1. Oversized file (> 2 MB) MUST be rejected BEFORE calling file.text()
    const oversizedTextSpy = vi.fn(async () => '// ==UserScript==\n// @name Big\n// ==/UserScript==\nconsole.log(1);');
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [{ size: 2 * 1024 * 1024 + 1, text: oversizedTextSpy }]
    });
    fileInput.dispatchEvent(new env.win.Event('change') as unknown as Event);
    await flushMicrotasks(8);

    expect(oversizedTextSpy).not.toHaveBeenCalled();
    expect(env.calls.some(c => c.action === 'saveScript')).toBe(false);
    const sizeAlert = scriptsSec.querySelector<HTMLElement>('[role="alert"]:not([hidden])');
    expect(sizeAlert?.textContent).toMatch(/import|userscript|header/i);
    expect(fileInput.value).toBe('');

    // 2. Spoofed @wukong-* directives + unsupported grants + invalid @connect hosts MUST be stripped/filtered
    const spoofedScript = [
      '// ==UserScript==',
      '// @name Untrusted Local Script',
      '// @match https://example.com/*',
      '// @grant GM_addStyle',
      '// @grant unsafeWindow',
      '// @grant GM_cookie',
      '// @connect api.example.com',
      '// @connect *.evil.com',
      '// @connect https://evil.com/path',
      '// @wukong-id spoofed-id',
      '// @wukong-enabled true',
      '// @wukong-source agent',
      '// @wukong-provides read_topic list_latest',
      '// @wukong-thread-match https://example.com/t/*',
      '// @wukong-list-match https://example.com/latest',
      '// @wukong-test-url https://example.com/t/1',
      '// ==/UserScript==',
      'GM_addStyle("body { color: inherit; }");'
    ].join('\n');

    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [{ size: spoofedScript.length, text: async () => spoofedScript }]
    });
    fileInput.dispatchEvent(new env.win.Event('change') as unknown as Event);
    await flushMicrotasks(10);

    const saveCall = env.calls.find(c => c.action === 'saveScript');
    expect(saveCall).toBeDefined();
    const payload = saveCall?.payload as Record<string, unknown>;
    expect(payload.enabled).toBe(false);
    expect(payload.source).toEqual({ kind: 'imported' });
    expect(payload.grants).toEqual(['GM_addStyle']);
    expect(payload.connectHosts).toEqual(['api.example.com']);
    expect(payload.provides).toBeUndefined();
    expect(payload.threadMatches).toBeUndefined();
    expect(payload.listMatches).toBeUndefined();
    expect(payload.testUrls).toBeUndefined();

    const meta = payload.metadata as Record<string, unknown>;
    expect(meta.grants).toBeUndefined();
    expect(meta.connectHosts).toBeUndefined();
    expect(meta.provides).toBeUndefined();
    expect(meta.threadMatches).toBeUndefined();
    expect(meta.listMatches).toBeUndefined();
    expect(meta.testUrls).toBeUndefined();

    const lines = meta.lines as Array<{ key: string; value: string }>;
    expect(lines.some(l => l.key.toLowerCase().startsWith('@wukong-'))).toBe(false);
    expect(lines.some(l => l.value.includes('unsafeWindow') || l.value.includes('GM_cookie'))).toBe(false);
    expect(lines.some(l => l.value.includes('evil.com'))).toBe(false);
  });

  it('[REV2-2] receiver-strict chrome.runtime, chrome.permissions, and URL methods succeed without Illegal invocation', async () => {
    const win = new Window({ url: 'chrome-extension://wktestid123456/src/settings/settings.html' });
    win.document.write(SETTINGS_HTML);
    const doc = win.document as unknown as Document;

    const config = makeBaseConfig();
    const sampleScript = makeSampleScript();

    const strictRuntime = {
      id: 'wktestid123456',
      async sendMessage(this: unknown, message: unknown) {
        if (this !== strictRuntime) {
          throw new TypeError('Illegal invocation: runtime.sendMessage');
        }
        const req = message as { action: string; payload?: Record<string, unknown> };
        if (req.action === 'getConfig') {
          return { success: true, data: structuredClone(config) };
        }
        if (req.action === 'listScripts') {
          return { success: true, data: { scripts: [structuredClone(sampleScript)] } };
        }
        if (req.action === 'checkUserScripts') {
          return { success: true, data: { available: true } };
        }
        if (req.action === 'updateSyncConfig') {
          if (req.payload?.safety && typeof req.payload.safety === 'object') {
            Object.assign(config.safety, req.payload.safety);
          }
          return { success: true, data: structuredClone(config) };
        }
        if (req.action === 'updateFlags') {
          Object.assign(config.flags, req.payload ?? {});
          return { success: true, data: { flags: structuredClone(config.flags) } };
        }
        return { success: true, data: {} };
      }
    };

    const strictPerms = {
      async contains(this: unknown, _perms: chrome.permissions.Permissions) {
        if (this !== strictPerms) {
          throw new TypeError('Illegal invocation: permissions.contains');
        }
        return false;
      },
      async request(this: unknown, _perms: chrome.permissions.Permissions) {
        if (this !== strictPerms) {
          throw new TypeError('Illegal invocation: permissions.request');
        }
        return true;
      },
      async remove(this: unknown, _perms: chrome.permissions.Permissions) {
        if (this !== strictPerms) {
          throw new TypeError('Illegal invocation: permissions.remove');
        }
        return true;
      },
      async getAll(this: unknown) {
        if (this !== strictPerms) {
          throw new TypeError('Illegal invocation: permissions.getAll');
        }
        return { origins: [] };
      }
    };

    let createdCount = 0;
    let revokedCount = 0;
    const origUrl = globalThis.URL;
    const strictUrl = Object.assign(
      function StrictUrl(input: string, base?: string) {
        return new origUrl(input, base);
      },
      {
        createObjectURL(this: unknown, _blob: Blob) {
          if (this !== strictUrl) {
            throw new TypeError('Illegal invocation: URL.createObjectURL');
          }
          createdCount += 1;
          return 'blob:strict-receiver-ok';
        },
        revokeObjectURL(this: unknown, _href: string) {
          if (this !== strictUrl) {
            throw new TypeError('Illegal invocation: URL.revokeObjectURL');
          }
          revokedCount += 1;
        }
      }
    );
    vi.stubGlobal('URL', strictUrl);

    const handle = initSettings({
      doc,
      chrome: {
        runtime: strictRuntime,
        permissions: strictPerms
      }
    });
    cleanups.push(() => {
      handle.dispose();
      void win.close();
    });
    await handle.ready;

    // 1. Cookies switch (Safety) invokes strictPerms.request with receiver intact
    const cookieSwitch = getControlByLabel<HTMLInputElement>(doc, /cookie values/i);
    cookieSwitch.checked = true;
    cookieSwitch.dispatchEvent(new win.Event('change') as unknown as Event);
    await flushMicrotasks(10);
    expect(cookieSwitch.checked).toBe(true);
    expect(config.safety.agentShareCookieValues).toBe(true);

    // 2. All-sites switch (Sites) invokes strictPerms.request and strictPerms.remove with receiver intact
    const allSitesSwitch = getControlByLabel<HTMLInputElement>(doc, /Allow access to all sites/i);
    allSitesSwitch.checked = true;
    allSitesSwitch.dispatchEvent(new win.Event('change') as unknown as Event);
    await flushMicrotasks(10);
    expect(config.flags.allSitesGranted).toBe(true);

    allSitesSwitch.checked = false;
    allSitesSwitch.dispatchEvent(new win.Event('change') as unknown as Event);
    await flushMicrotasks(10);
    expect(config.flags.allSitesGranted).toBe(false);

    // 3. Export .user.js invokes strictUrl.createObjectURL & strictUrl.revokeObjectURL with receiver intact
    const scriptsSec = mustById(doc, 'section-scripts');
    getButtonByText(scriptsSec, /Export \.user\.js/i).click();
    expect(createdCount).toBe(1);
    await new Promise(r => setTimeout(r, 15));
    expect(revokedCount).toBe(1);
  });

  it('[CHAL1-1] settings-nav uses role="tab" inside role="tablist" so first button matching /refresh|fetch|models|load/i is Refresh models', async () => {
    const env = await mountSettingsEnv({
      modelsByProvider: {
        openai: { models: [{ id: 'gpt-4o-mini' }] }
      }
    });
    cleanups.push(env.cleanup);

    const nav = mustQuery<HTMLElement>(env.doc, '[data-testid="settings-nav"]');
    const tablist = mustQuery<HTMLElement>(nav, '[role="tablist"]');
    const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs).toHaveLength(10);
    expect(nav.querySelectorAll('button, a, [role="tab"]')).toHaveLength(10);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(tabs[0]?.tabIndex).toBe(0);
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('false');
    expect(tabs[1]?.tabIndex).toBe(-1);

    // Keyboard navigation: ArrowRight moves selection from Models to Providers
    tabs[0]?.focus();
    tablist.dispatchEvent(new env.win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }) as unknown as Event);
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');
    expect(tabs[1]?.getAttribute('aria-current')).toBe('true');

    // First ARIA button (excluding role="tab") matching /refresh|fetch|models|load/i MUST be Refresh models
    const nonTabButtons = Array.from(env.doc.querySelectorAll<HTMLButtonElement>('button')).filter(
      b => b.getAttribute('role') !== 'tab' && !b.hidden && !b.closest('[hidden]')
    );
    const firstMatch = nonTabButtons.find(b => {
      const name = b.getAttribute('aria-label')?.trim() || b.textContent?.trim() || '';
      return /refresh|fetch|models|load/i.test(name);
    });
    expect(firstMatch?.textContent?.trim()).toBe('Refresh models');

    firstMatch?.click();
    await flushMicrotasks(8);
    expect(env.calls.some(c => c.action === 'listModels')).toBe(true);
  });

  it('shows a busy skeleton in the models list while Refresh models is fetching, then the models', async () => {
    let release = (): void => {};
    const listModelsGate = new Promise<void>(r => {
      release = r;
    });
    const env = await mountSettingsEnv({ listModelsGate, modelsByProvider: { openai: { models: [{ id: 'gpt-4o-mini' }] } } });
    cleanups.push(env.cleanup);

    const refresh = getButtonByText(env.doc, /^Refresh models$/);
    refresh.click();
    await flushMicrotasks(8);
    const list = refresh.closest('section')?.querySelector<HTMLElement>('[data-testid="skeleton"]')?.closest('[aria-busy]');
    expect(list?.getAttribute('aria-busy')).toBe('true');
    expect(list?.closest('[hidden]')).toBeNull();

    release();
    await flushMicrotasks(12);
    const section = refresh.closest('section') as HTMLElement;
    expect(section.querySelector('[data-testid="skeleton"]')).toBeNull();
    expect(section.querySelector('[aria-busy="true"]')).toBeNull();
    expect(section.textContent).toContain('gpt-4o-mini');
  });

  it('[CHAL1-2] first button matching /favorite|pin|star.*mock-vision-model/i resolves directly to Star mock-vision-model regardless of list order', async () => {
    const env = await mountSettingsEnv({
      config: {
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: null,
          favorites: [{ providerId: 'openai', modelId: 'gpt-4o-mini' }],
          customModels: {}
        }
      },
      modelsByProvider: {
        openai: {
          models: [{ id: 'gpt-4o-mini' }, { id: 'mock-vision-model' }, { id: 'mock-text-only-model' }]
        }
      }
    });
    cleanups.push(env.cleanup);

    const providersSec = mustById(env.doc, 'section-providers');
    getButtonByText(providersSec, /Refresh models/i).click();
    await flushMicrotasks(10);

    const allButtons = Array.from(env.doc.querySelectorAll<HTMLButtonElement>('button')).filter(
      b => b.getAttribute('role') !== 'tab' && !b.hidden && !b.closest('[hidden]')
    );
    const matched = allButtons.find(b => {
      const name = b.getAttribute('aria-label')?.trim() || b.textContent?.trim() || '';
      return /favorite|pin|star.*mock-vision-model/i.test(name);
    });
    expect(matched?.getAttribute('aria-label')).toBe('Star mock-vision-model');

    matched?.click();
    await flushMicrotasks(10);
    expect(env.getConfig().roles.favorites).toContainEqual({ providerId: 'openai', modelId: 'mock-vision-model' });
  });

  it('[CHAL1-3] Review update precedes Check for updates in DOM order so /review update|update/i opens script-review-sheet', async () => {
    const preview: ScriptImportPreview = {
      mode: 'update',
      existingScriptId: 'scr-1',
      installUrl: 'https://scripts.example.com/dark.user.js',
      finalUrl: 'https://scripts.example.com/dark.user.js',
      sourceHost: 'scripts.example.com',
      upstreamHash: 'hash-v2',
      rawSource: '// ==UserScript==\n// @name Dark Reader Helper\n// @version 2.0.0\n// ==/UserScript==\nconsole.log(2);',
      candidate: {
        name: 'Dark Reader Helper',
        matchRules: ['https://example.com/*'],
        js: 'console.log(2);',
        css: '',
        injectionTime: 'document-end',
        environment: 'isolated',
        enabled: true,
        consecutiveLoadErrors: 0,
        source: { kind: 'imported', installUrl: 'https://scripts.example.com/dark.user.js' },
        version: 2,
        metadata: makeSampleScript().metadata
      },
      requires: [],
      unsupportedItems: [],
      warnings: []
    };

    const env = await mountSettingsEnv({
      scripts: [makeSampleScript()],
      updates: [
        {
          scriptId: 'scr-1',
          scriptName: 'Dark Reader Helper',
          checkUrl: 'https://scripts.example.com/dark.user.js',
          downloadUrl: 'https://scripts.example.com/dark.user.js',
          currentVersion: '1.0.0',
          newVersion: '2.0.0',
          upstreamHash: 'hash-v2',
          checkedAt: '2026-12-02T00:00:00.000Z'
        }
      ],
      previewByUrl: {
        'https://scripts.example.com/dark.user.js': preview
      }
    });
    cleanups.push(env.cleanup);

    const scriptsSec = mustById(env.doc, 'section-scripts');
    const scriptsList = mustQuery(scriptsSec, 'ul.wk-list');
    const checkBtn = getButtonByText(env.doc, /check for updates|check updates/i);
    // Check for updates MUST follow scriptsList in DOM order
    expect(scriptsList.compareDocumentPosition(checkBtn) & 4).toBe(4);

    checkBtn.click();
    await flushMicrotasks(10);

    const allButtons = Array.from(env.doc.querySelectorAll<HTMLButtonElement>('button')).filter(
      b => b.getAttribute('role') !== 'tab' && !b.hidden && !b.closest('[hidden]')
    );
    const firstUpdateBtn = allButtons.find(b => {
      const name = b.getAttribute('aria-label')?.trim() || b.textContent?.trim() || '';
      return /review update|update/i.test(name);
    });
    expect(firstUpdateBtn?.textContent?.trim()).toBe('Review update');

    firstUpdateBtn?.click();
    await flushMicrotasks(10);
    const dialog = mustQuery<HTMLDialogElement>(env.doc, 'dialog[data-testid="script-review-sheet"]');
    expect(dialog.open || dialog.hasAttribute('open')).toBe(true);
  });

  it('[CHAL1-4] URL import input & Import button resolve without Providers/Models collisions and Base URL sets native custom validity', async () => {
    const env = await mountSettingsEnv();
    cleanups.push(env.cleanup);

    // 1. E2E locator for script import URL input hits #wk-script-import-url directly
    const firstUrlInput = mustQuery<HTMLInputElement>(
      env.doc,
      'input[type="url"], input[placeholder*=".user.js"], input[aria-label*="URL" i]'
    );
    expect(firstUrlInput.id).toBe('wk-script-import-url');

    // 2. #wk-base-url-input uses type="text" + inputmode="url" + setCustomValidity()
    const baseUrlInput = mustById<HTMLInputElement>(env.doc, 'wk-base-url-input');
    expect(baseUrlInput.type).toBe('text');
    expect(baseUrlInput.getAttribute('inputmode')).toBe('url');
    expect(baseUrlInput.getAttribute('aria-label')).toBeNull();
    expect(baseUrlInput.checkValidity()).toBe(true);

    baseUrlInput.value = 'javascript:alert(1)';
    baseUrlInput.dispatchEvent(new env.win.Event('input') as unknown as Event);
    expect(baseUrlInput.checkValidity()).toBe(false);

    baseUrlInput.value = 'https://api.openai.com/v1';
    baseUrlInput.dispatchEvent(new env.win.Event('input') as unknown as Event);
    expect(baseUrlInput.checkValidity()).toBe(true);

    // 3. First button matching /import|install|add/i in the Scripts section (the e2e locator's scope) hits Import;
    // Providers has its own "Add key" buttons, so the page-wide first match is no longer Scripts.
    const allButtons = Array.from(mustById(env.doc, 'section-scripts').querySelectorAll<HTMLButtonElement>('button')).filter(
      b => b.getAttribute('role') !== 'tab' && !b.hidden && !b.closest('[hidden]')
    );
    const firstImportBtn = allButtons.find(b => {
      const name = b.getAttribute('aria-label')?.trim() || b.textContent?.trim() || '';
      return /import|install|add/i.test(name);
    });
    expect(firstImportBtn?.textContent?.trim()).toBe('Import');
    expect(firstImportBtn?.closest('#section-scripts')).not.toBeNull();
  });

  it('[CHAL1-5] empty/non-numeric inputs fall back to defaults (20s idle timeout) while explicit 0/5 clamps to 15 and 9999 clamps to 600', async () => {
    expect(clampInteger('', 15, 600, 20)).toBe(20);
    expect(clampInteger('   ', 15, 600, 20)).toBe(20);
    expect(clampInteger('abc', 15, 600, 20)).toBe(20);
    expect(clampInteger('0', 15, 600, 20)).toBe(15);
    expect(clampInteger('5', 15, 600, 20)).toBe(15);
    expect(clampInteger('9999', 15, 600, 20)).toBe(600);

    const env = await mountSettingsEnv();
    cleanups.push(env.cleanup);

    const idleInput = getControlByLabel<HTMLInputElement>(env.doc, /Idle timeout \(seconds\)/i);

    // Cleared empty input falls back to 20 (NOT 15)
    idleInput.value = '';
    idleInput.dispatchEvent(new env.win.Event('change') as unknown as Event);
    await flushMicrotasks(8);
    expect(idleInput.value).toBe('20');
    expect(env.getConfig().voice.idleTimeoutSeconds).toBe(20);

    // Explicit '0' clamps to 15
    idleInput.value = '0';
    idleInput.dispatchEvent(new env.win.Event('change') as unknown as Event);
    await flushMicrotasks(8);
    expect(idleInput.value).toBe('15');
    expect(env.getConfig().voice.idleTimeoutSeconds).toBe(15);

    // Explicit '5' clamps to 15
    idleInput.value = '5';
    idleInput.dispatchEvent(new env.win.Event('change') as unknown as Event);
    await flushMicrotasks(8);
    expect(idleInput.value).toBe('15');

    // Explicit '9999' clamps to 600
    idleInput.value = '9999';
    idleInput.dispatchEvent(new env.win.Event('change') as unknown as Event);
    await flushMicrotasks(8);
    expect(idleInput.value).toBe('600');
    expect(env.getConfig().voice.idleTimeoutSeconds).toBe(600);
  });

  it('[CHAL3-1] Test A: starring a model updates favorites optimistically before Save settings so immediate click never clobbers favorites back to []', async () => {
    interface DeferredSync {
      readonly payload: Record<string, unknown>;
      readonly applyDefault: () => { success: true; data: PublicConfigSnapshot };
      readonly resolve: (res: { success: boolean; data?: PublicConfigSnapshot; error?: string }) => void;
    }
    const pendingSyncs: DeferredSync[] = [];

    const env = await mountSettingsEnv({
      config: {
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      },
      modelsByProvider: {
        openai: {
          models: [{ id: 'gpt-4o-mini' }, { id: 'mock-vision-model' }]
        }
      },
      updateSyncConfigHandler: (payload, applyDefault) =>
        new Promise(resolve => {
          pendingSyncs.push({ payload: structuredClone(payload), applyDefault, resolve });
        })
    });
    cleanups.push(env.cleanup);

    const providersSec = mustById(env.doc, 'section-providers');
    const modelsSec = mustById(env.doc, 'section-models');

    // Refresh models so Star mock-vision-model is rendered
    getButtonByText(providersSec, /Refresh models/i).click();
    await flushMicrotasks(10);

    // Edit an unsaved role input in Models section to prove notifyFavoritesChanged() preserves user role edits
    const agentModelInput = getControlByLabel<HTMLInputElement>(env.doc, /^Agent model$/i);
    agentModelInput.value = 'custom-edited-agent';

    // Exact T1-F07-03 sequence: click Star mock-vision-model, then IMMEDIATELY click Save settings before IPC #1 resolves
    const starBtn = getButtonByText(providersSec, /Star mock-vision-model/i);
    const saveBtn = mustQuery<HTMLButtonElement>(env.doc, '[data-testid="save-settings-btn"]');

    starBtn.click();
    // Synchronously before IPC #1 resolves: optimistic state is reflected in both sections without touching edited agent model
    expect(pendingSyncs).toHaveLength(1);
    expect(getButtonByText(providersSec, /Unstar mock-vision-model/i).getAttribute('aria-pressed')).toBe('true');
    expect(modelsSec.textContent).toContain('mock-vision-model');
    expect(agentModelInput.value).toBe('custom-edited-agent');

    saveBtn.click();
    await flushMicrotasks(6);

    expect(pendingSyncs).toHaveLength(2);
    const secondPayloadRoles = pendingSyncs[1]?.payload.roles as {
      favorites: Array<{ providerId: string; modelId: string }>;
      agent: { modelId: string };
    };
    expect(secondPayloadRoles.favorites).toEqual([{ providerId: 'openai', modelId: 'mock-vision-model' }]);
    expect(secondPayloadRoles.agent.modelId).toBe('custom-edited-agent');

    // Resolve both deferred IPCs in FIFO order (matching SW handling)
    pendingSyncs[0]?.resolve(pendingSyncs[0].applyDefault());
    pendingSyncs[1]?.resolve(pendingSyncs[1].applyDefault());
    await flushMicrotasks(12);

    expect(env.getConfig().roles.favorites).toEqual([{ providerId: 'openai', modelId: 'mock-vision-model' }]);
    expect(env.getConfig().roles.agent).toEqual({ providerId: 'openai', modelId: 'custom-edited-agent' });
  });

  it('[CHAL3-1] Test B: rapid back-to-back Star clicks guard against stale in-flight responses and roll back cleanly with alert on failure', async () => {
    interface DeferredSync {
      readonly payload: Record<string, unknown>;
      readonly applyDefault: () => { success: true; data: PublicConfigSnapshot };
      readonly resolve: (res: { success: boolean; data?: PublicConfigSnapshot; error?: string }) => void;
    }
    const pendingSyncs: DeferredSync[] = [];

    const env = await mountSettingsEnv({
      config: {
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      },
      modelsByProvider: {
        openai: {
          models: [{ id: 'gpt-4o-mini' }, { id: 'mock-vision-model' }, { id: 'mock-text-only-model' }]
        }
      },
      updateSyncConfigHandler: (payload, applyDefault) =>
        new Promise(resolve => {
          pendingSyncs.push({ payload: structuredClone(payload), applyDefault, resolve });
        })
    });
    cleanups.push(env.cleanup);

    const providersSec = mustById(env.doc, 'section-providers');
    const modelsSec = mustById(env.doc, 'section-models');

    getButtonByText(providersSec, /Refresh models/i).click();
    await flushMicrotasks(10);

    // Click Star gpt-4o-mini then immediately click Star mock-vision-model while both IPCs are in-flight
    getButtonByText(providersSec, /^Star gpt-4o-mini$/i).click();
    getButtonByText(providersSec, /^Star mock-vision-model$/i).click();

    expect(pendingSyncs).toHaveLength(2);
    const firstRoles = pendingSyncs[0]?.payload.roles as { favorites: Array<{ providerId: string; modelId: string }> } | undefined;
    const secondRoles = pendingSyncs[1]?.payload.roles as { favorites: Array<{ providerId: string; modelId: string }> } | undefined;
    expect(firstRoles?.favorites).toEqual([{ providerId: 'openai', modelId: 'gpt-4o-mini' }]);
    expect(secondRoles?.favorites).toEqual([
      { providerId: 'openai', modelId: 'gpt-4o-mini' },
      { providerId: 'openai', modelId: 'mock-vision-model' }
    ]);

    // Resolve IPC #1 first (stale snapshot containing only gpt-4o-mini) -> MUST NOT clobber mock-vision-model
    pendingSyncs[0]?.resolve(pendingSyncs[0].applyDefault());
    await flushMicrotasks(10);

    expect(getButtonByText(providersSec, /^Unstar gpt-4o-mini$/i).getAttribute('aria-pressed')).toBe('true');
    expect(getButtonByText(providersSec, /^Unstar mock-vision-model$/i).getAttribute('aria-pressed')).toBe('true');
    expect(modelsSec.textContent).toContain('gpt-4o-mini');
    expect(modelsSec.textContent).toContain('mock-vision-model');

    // Resolve IPC #2 -> both favorites persisted and preserved
    pendingSyncs[1]?.resolve(pendingSyncs[1].applyDefault());
    await flushMicrotasks(10);

    expect(env.getConfig().roles.favorites).toEqual([
      { providerId: 'openai', modelId: 'gpt-4o-mini' },
      { providerId: 'openai', modelId: 'mock-vision-model' }
    ]);

    // Failure rollback: click Star mock-text-only-model, observe optimistic flip, then fail IPC #3
    getButtonByText(providersSec, /^Star mock-text-only-model$/i).click();
    expect(pendingSyncs).toHaveLength(3);
    expect(getButtonByText(providersSec, /^Unstar mock-text-only-model$/i).getAttribute('aria-pressed')).toBe('true');
    expect(modelsSec.textContent).toContain('mock-text-only-model');

    pendingSyncs[2]?.resolve({ success: false, error: 'Sync storage quota exceeded.' });
    await flushMicrotasks(10);

    // Rolled back cleanly to prevConfig (two favorites preserved, failed third removed) + assertive alert announced
    expect(getButtonByText(providersSec, /^Star mock-text-only-model$/i).getAttribute('aria-pressed')).toBe('false');
    expect(getButtonByText(providersSec, /^Unstar gpt-4o-mini$/i).getAttribute('aria-pressed')).toBe('true');
    expect(getButtonByText(providersSec, /^Unstar mock-vision-model$/i).getAttribute('aria-pressed')).toBe('true');
    expect(modelsSec.textContent).not.toContain('mock-text-only-model');
    expect(env.doc.getElementById('settings-live-alert')?.textContent).toBe('Sync storage quota exceeded.');
    expect(env.getConfig().roles.favorites).toEqual([
      { providerId: 'openai', modelId: 'gpt-4o-mini' },
      { providerId: 'openai', modelId: 'mock-vision-model' }
    ]);
  });

  it('lists every provider with a status seal in text and Add key / Edit / Remove actions', async () => {
    const env = await mountSettingsEnv({
      config: {
        providers: { openai: { hasApiKey: true } },
        consent: { providers: { openai: { status: 'allowed', timestamp: '2026-12-01T00:00:00.000Z' } }, voice: {} }
      },
      modelsByProvider: { openai: { models: [], error: '401 Unauthorized' } }
    });
    cleanups.push(env.cleanup);
    const row = (pid: string) => mustQuery<HTMLElement>(env.doc, `[data-testid="provider-row"][data-provider-id="${pid}"]`);
    expect(env.doc.querySelectorAll('[data-testid="provider-row"]')).toHaveLength(12);

    const openai = row('openai');
    expect(mustQuery(openai, '[data-testid="provider-status"]').textContent).toBe('Key not checked');
    expect(getButtonByText(openai, /^Edit$/).getAttribute('aria-label')).toBe('Edit OpenAI');
    // Visible text is part of the accessible name (WCAG 2.5.3); Remove says what goes, since it can't be undone.
    expect(getButtonByText(openai, /^Remove key$/).getAttribute('aria-label')).toBe('Remove key for OpenAI');
    const ollamaAdd = mustQuery<HTMLButtonElement>(row('ollama'), '[data-testid="provider-add-key"]');
    expect(ollamaAdd.textContent).toBe('Add server');
    expect(ollamaAdd.getAttribute('aria-label')).toBe('Add server for Ollama');
    expect(openai.querySelector('[data-testid="provider-add-key"]')).toBeNull();

    const groq = row('groq');
    expect(mustQuery(groq, '[data-testid="provider-status"]').textContent).toBe('Not added');
    expect(groq.querySelector('[data-testid="provider-remove"]')).toBeNull();
    const addKey = mustQuery<HTMLButtonElement>(groq, '[data-testid="provider-add-key"]');
    expect(addKey.textContent).toBe('Add key');
    addKey.click();
    await flushMicrotasks();
    expect(mustQuery(groq, '[data-testid="provider-radio"]').getAttribute('aria-checked')).toBe('true');
    expect(env.doc.activeElement?.getAttribute('data-testid')).toBe('api-key-input');

    // A failed check shows Error and its reason as text.
    mustQuery<HTMLButtonElement>(openai, '[data-testid="provider-radio"]').click();
    getButtonByText(mustById(env.doc, 'section-providers'), /Refresh models/).click();
    await flushMicrotasks(20);
    expect(mustQuery(openai, '[data-testid="provider-status"]').textContent).toBe('Error');
    expect(mustQuery(openai, '[data-testid="provider-status-reason"]').textContent).toContain('401 Unauthorized');

    // Remove clears the saved key.
    mustQuery<HTMLButtonElement>(openai, '[data-testid="provider-remove"]').click();
    await flushMicrotasks(20);
    expect(env.calls).toContainEqual({ action: 'updateLocalSecrets', payload: { providerId: 'openai', secret: { apiKey: '' } } });
    expect(mustQuery(openai, '[data-testid="provider-status"]').textContent).toBe('Not added');
  });

  it("Refresh with a typed, unsaved key does not change the saved key's status", async () => {
    const env = await mountSettingsEnv({
      config: {
        providers: { openai: { hasApiKey: true } },
        consent: { providers: { openai: { status: 'allowed', timestamp: '2026-12-01T00:00:00.000Z' } }, voice: {} }
      },
      modelsByProvider: { openai: { models: [{ id: 'gpt-4o-mini' }] } }
    });
    cleanups.push(env.cleanup);
    const status = () =>
      mustQuery(env.doc, '[data-testid="provider-row"][data-provider-id="openai"] [data-testid="provider-status"]').textContent;
    const refresh = getButtonByText(mustById(env.doc, 'section-providers'), /Refresh models/);
    const keyInput = mustQuery<HTMLInputElement>(env.doc, '[data-testid="api-key-input"]');

    keyInput.value = 'sk-typed-not-saved';
    refresh.click();
    await flushMicrotasks(20);
    const typedCall = env.calls.filter(c => c.action === 'listModels').at(-1);
    expect((typedCall?.payload as { credentials?: { apiKey?: string } } | undefined)?.credentials?.apiKey).toBe('sk-typed-not-saved');
    expect(status()).toBe('Key not checked');

    keyInput.value = '';
    refresh.click();
    await flushMicrotasks(20);
    expect(status()).toBe('Connected');
  });

  it('a provider whose key lists models live is Connected', async () => {
    const env = await mountSettingsEnv({
      config: {
        providers: { openai: { hasApiKey: true } },
        consent: { providers: { openai: { status: 'allowed', timestamp: '2026-12-01T00:00:00.000Z' } }, voice: {} }
      },
      modelsByProvider: { openai: { models: [{ id: 'gpt-4o-mini' }] } }
    });
    cleanups.push(env.cleanup);
    getButtonByText(mustById(env.doc, 'section-providers'), /Refresh models/).click();
    await flushMicrotasks(20);
    const openai = mustQuery<HTMLElement>(env.doc, '[data-testid="provider-row"][data-provider-id="openai"]');
    expect(mustQuery(openai, '[data-testid="provider-status"]').textContent).toBe('Connected');
  });

  it('model pickers offer only connected providers; a role on a missing provider shows as unavailable with a fix', async () => {
    const env = await mountSettingsEnv({
      config: {
        providers: { openai: { hasApiKey: true } },
        consent: { providers: { openai: { status: 'allowed', timestamp: '2026-12-01T00:00:00.000Z' } }, voice: {} },
        roles: { ...DEFAULT_SYNC_ROLES_CONFIG, agent: { providerId: 'openai', modelId: 'gpt-4o-mini' }, favorites: [], customModels: {} }
      }
    });
    cleanups.push(env.cleanup);
    const values = (id: string) => Array.from(mustById<HTMLSelectElement>(env.doc, id).options).map(o => o.value);
    expect(values('wk-agent-provider')).toEqual(['', 'openai']);
    expect(values('wk-custom-model-provider')).toEqual(['openai']);
    // Summaries default to OpenRouter, which has no key: kept as the value, marked, with a fix.
    expect(values('wk-summary-provider')).toEqual(['openai', 'openrouter']);
    const summarySelect = mustById<HTMLSelectElement>(env.doc, 'wk-summary-provider');
    expect(summarySelect.value).toBe('openrouter');
    expect(summarySelect.selectedOptions[0]?.textContent).toBe('OpenRouter (not connected)');
    const notice = mustQuery<HTMLElement>(env.doc, '[data-testid="model-role-unavailable"][data-role="summary"]');
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toContain("OpenRouter isn't connected, so this model can't run.");
    expect(env.doc.querySelector('[data-testid="model-role-unavailable"][data-role="agent"]')?.hasAttribute('hidden')).toBe(true);
    expect(mustQuery<HTMLElement>(env.doc, '[data-testid="models-empty"]').hidden).toBe(true);

    mustQuery<HTMLButtonElement>(notice, 'button').click();
    await flushMicrotasks();
    const openrouterRadio = mustQuery(env.doc, '[data-testid="provider-radio"][data-provider-id="openrouter"]');
    expect(openrouterRadio.getAttribute('aria-checked')).toBe('true');
    expect(env.doc.activeElement?.getAttribute('data-testid')).toBe('api-key-input');

    // Removing OpenAI takes it out of the pickers; the agent role now shows as unavailable.
    mustQuery<HTMLButtonElement>(
      env.doc,
      '[data-testid="provider-row"][data-provider-id="openai"] [data-testid="provider-remove"]'
    ).click();
    await flushMicrotasks(20);
    expect(values('wk-agent-provider')).toEqual(['', 'openai']);
    expect(mustById<HTMLSelectElement>(env.doc, 'wk-agent-provider').selectedOptions[0]?.textContent).toBe('OpenAI (not connected)');
    expect(values('wk-custom-model-provider')).toEqual([]);
    expect(mustById<HTMLSelectElement>(env.doc, 'wk-custom-model-provider').disabled).toBe(true);
    expect(mustQuery<HTMLElement>(env.doc, '[data-testid="model-role-unavailable"][data-role="agent"]').hidden).toBe(false);
  });

  it('with no connected provider, Models says so and Add a provider opens Providers', async () => {
    const env = await mountSettingsEnv();
    cleanups.push(env.cleanup);
    const empty = mustQuery<HTMLElement>(env.doc, '[data-testid="models-empty"]');
    expect(empty.hidden).toBe(false);
    expect(empty.textContent).toContain('No AI provider is connected yet.');
    getButtonByText(empty, /^Add a provider$/).click();
    await flushMicrotasks();
    expect(env.doc.activeElement?.getAttribute('data-testid')).toBe('provider-radio');
  });
});
