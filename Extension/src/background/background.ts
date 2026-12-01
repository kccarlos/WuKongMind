// MV3 Service Worker entrypoint.
// - Registers all 6 Chrome event listeners synchronously at top level (no await before registration).
// - Configures Side Panel with exact `openPanelOnActionClick: true` (chrome-extensions Skill Rule 2).
// - Keeps local-model DNR rule synchronized on boot, install, startup, permission changes, and local secret changes.
// - Opens onboarding page ONLY on fresh install when onboarding has not been completed.
// - Zero DOM globals, zero .then() chains.

import { loadLocalFlags, loadLocalSecrets, loadPublicConfig } from '@/services/storage/config-store';
import { listAuditEntries } from '@/services/storage/db';
import { isUserScriptsAvailable } from '@/shared/permissions';
import type { AuditLogEntry, LocalFlagsState, PublicConfigSnapshot } from '@/shared/types';
import { LOCAL_STORAGE_KEYS } from '@/shared/types';
import {
  type DnrApiLike,
  type LocalSecretsLike,
  type PermissionsApiLike,
  type SyncLocalModelDnrResult,
  syncLocalModelDnrRule
} from './dnr-headers';
import { createMessageRouter, type RuntimeMessageListener } from './message-router';

export const ONBOARDING_PAGE_PATH = 'src/onboarding/onboarding.html';

export const SIDE_PANEL_BEHAVIOR: Readonly<chrome.sidePanel.PanelBehavior> = Object.freeze({
  openPanelOnActionClick: true
});

export interface BackgroundChromeLike {
  runtime?: {
    id?: string;
    getManifest?: () => { version: string };
    getURL?: (path: string) => string;
    onInstalled?: { addListener: (cb: (details: chrome.runtime.InstalledDetails) => void) => void };
    onStartup?: { addListener: (cb: () => void) => void };
    onMessage?: { addListener: (cb: RuntimeMessageListener) => void };
  };
  sidePanel?: {
    setPanelBehavior?: (behavior: chrome.sidePanel.PanelBehavior) => Promise<void>;
  };
  permissions?: PermissionsApiLike & {
    onAdded?: { addListener: (cb: () => void) => void };
    onRemoved?: { addListener: (cb: () => void) => void };
  };
  storage?: {
    onChanged?: { addListener: (cb: (changes: Record<string, unknown>, areaName: string) => void) => void };
  };
  tabs?: {
    create?: (createProperties: chrome.tabs.CreateProperties) => Promise<unknown>;
  };
  declarativeNetRequest?: DnrApiLike;
  userScripts?: {
    getScripts?: () => Promise<unknown[]>;
  };
}

export interface BackgroundDeps {
  chrome?: BackgroundChromeLike;
  loadSecrets?: () => Promise<LocalSecretsLike>;
  loadLocalFlags?: () => Promise<LocalFlagsState>;
  loadPublicConfig?: () => Promise<PublicConfigSnapshot>;
  checkUserScripts?: () => Promise<boolean>;
  listAuditLog?: (limit: number) => Promise<AuditLogEntry[]>;
  syncDnr?: () => Promise<SyncLocalModelDnrResult>;
}

export interface BackgroundController {
  configureSidePanel: () => Promise<void>;
  syncDnr: () => Promise<SyncLocalModelDnrResult>;
  router: RuntimeMessageListener;
  handleInstalled: (details: chrome.runtime.InstalledDetails) => Promise<void>;
  handleStartup: () => Promise<void>;
}

function clampAuditLimit(payload: unknown): number {
  if (typeof payload === 'object' && payload !== null && Object.hasOwn(payload, 'limit')) {
    const raw = (payload as { limit: unknown }).limit;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return Math.min(500, Math.max(1, Math.trunc(raw)));
    }
  }
  return 100;
}

export function initBackground(deps: BackgroundDeps = {}): BackgroundController {
  const api: BackgroundChromeLike | undefined =
    deps.chrome ?? (typeof chrome !== 'undefined' ? (chrome as unknown as BackgroundChromeLike) : undefined);

  const loadSecretsFn = deps.loadSecrets ?? (() => loadLocalSecrets());
  const loadFlagsFn = deps.loadLocalFlags ?? (() => loadLocalFlags());
  const loadPublicConfigFn = deps.loadPublicConfig ?? (() => loadPublicConfig());
  const checkUserScriptsFn = deps.checkUserScripts ?? (() => isUserScriptsAvailable(api));
  const listAuditLogFn = deps.listAuditLog ?? (limit => listAuditEntries(limit));

  const configureSidePanel = async (): Promise<void> => {
    if (!api?.sidePanel?.setPanelBehavior) {
      return;
    }
    try {
      await api.sidePanel.setPanelBehavior({ ...SIDE_PANEL_BEHAVIOR });
    } catch (error: unknown) {
      console.warn('WukongMind: failed to set side panel behavior', error);
    }
  };

  const syncDnr = async (): Promise<SyncLocalModelDnrResult> => {
    if (deps.syncDnr) {
      try {
        return await deps.syncDnr();
      } catch (error: unknown) {
        console.warn('WukongMind: failed to sync local model DNR rule', error);
        return { updated: false, requestDomains: [], rule: null };
      }
    }
    try {
      return await syncLocalModelDnrRule({
        loadSecrets: loadSecretsFn,
        extensionId: api?.runtime?.id,
        dnr: api?.declarativeNetRequest,
        permissions: api?.permissions
      });
    } catch (error: unknown) {
      console.warn('WukongMind: failed to sync local model DNR rule', error);
      return { updated: false, requestDomains: [], rule: null };
    }
  };

  const handleInstalled = async (details: chrome.runtime.InstalledDetails): Promise<void> => {
    await configureSidePanel();
    await syncDnr();

    if (details.reason === 'install') {
      try {
        const flags = await loadFlagsFn();
        if (!flags.onboardingCompleted && api?.tabs?.create && api?.runtime?.getURL) {
          await api.tabs.create({ url: api.runtime.getURL(ONBOARDING_PAGE_PATH) });
        }
      } catch (error: unknown) {
        console.warn('WukongMind: failed to open onboarding tab', error);
      }
    }
  };

  const handleStartup = async (): Promise<void> => {
    await configureSidePanel();
    await syncDnr();
  };

  const router = createMessageRouter({
    ping: () => {
      const manifestVersion = api?.runtime?.getManifest?.().version ?? '0.0.0';
      const extensionId = api?.runtime?.id ?? '';
      return {
        ready: true,
        version: manifestVersion,
        extensionId
      };
    },
    getConfig: async () => {
      return await loadPublicConfigFn();
    },
    checkUserScripts: async () => {
      const available = await checkUserScriptsFn();
      return { available };
    },
    syncDnrRules: async () => {
      const res = await syncDnr();
      return {
        updated: res.updated,
        requestDomains: res.requestDomains
      };
    },
    getAuditLog: async request => {
      const limit = clampAuditLimit(request.payload);
      const entries = await listAuditLogFn(limit);
      return { entries };
    }
  });

  // Register all 6 Chrome event listeners synchronously in the initial turn.
  api?.runtime?.onInstalled?.addListener(details => {
    void handleInstalled(details);
  });
  api?.runtime?.onStartup?.addListener(() => {
    void handleStartup();
  });
  api?.permissions?.onAdded?.addListener(() => {
    void syncDnr();
  });
  api?.permissions?.onRemoved?.addListener(() => {
    void syncDnr();
  });
  api?.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName === 'local' && Object.hasOwn(changes, LOCAL_STORAGE_KEYS.secrets)) {
      void syncDnr();
    }
  });
  api?.runtime?.onMessage?.addListener(router);

  // Kick off idempotent boot configuration without blocking listener registration.
  void configureSidePanel();
  void syncDnr();

  return {
    configureSidePanel,
    syncDnr,
    router,
    handleInstalled,
    handleStartup
  };
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  initBackground();
}
