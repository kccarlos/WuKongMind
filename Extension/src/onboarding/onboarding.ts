// Onboarding entrypoint with Terms of Use v1 gate and synchronous MV3 Side Panel opener.
// Layer: onboarding (imports ONLY onboarding, services, shared; ZERO .then() chains).

import '../shared/design/tokens.css';
import '../shared/design/base.css';
import './onboarding.css';
import { resolveMascotUrl } from '@/shared/design/mascot';
import { hydrateSurfaceThemeAndLocale } from '@/shared/design/theme';
import { openShortcutSettings } from '@/shared/entry-requests';
import { localizeDocument, t } from '@/shared/locales/i18n';
import { needsTermsAcceptance, TERMS_VERSION } from '@/shared/safety/terms';
import { LOCAL_STORAGE_KEYS, SYNC_STORAGE_KEYS } from '@/shared/types/config';

export interface OnboardingMessageResponse {
  readonly success?: boolean;
  readonly data?: Record<string, unknown>;
  readonly error?: string;
}

export interface OnboardingDeps {
  readonly search?: string;
  readonly sendMessage?: (message: unknown) => Promise<OnboardingMessageResponse | undefined>;
  readonly getCurrentWindowId?: () => Promise<number | undefined>;
  readonly openSidePanel?: (options: { readonly windowId: number }) => Promise<void>;
}

export interface OnboardingController {
  readonly ready: Promise<void>;
  readonly acceptTerms: () => Promise<boolean>;
  readonly openSidePanel: () => Promise<boolean>;
  readonly destroy: () => void;
}

interface ChromeRuntimeLike {
  readonly sendMessage?: (message: unknown) => Promise<OnboardingMessageResponse | undefined>;
}

interface ChromeStorageAreaLike {
  readonly get?: (keys?: string | readonly string[]) => Promise<Record<string, unknown>>;
  readonly set?: (items: Record<string, unknown>) => Promise<void>;
}

interface ChromeLike {
  readonly runtime?: ChromeRuntimeLike;
  readonly storage?: {
    readonly sync?: ChromeStorageAreaLike;
    readonly local?: ChromeStorageAreaLike;
  };
  readonly windows?: {
    readonly getCurrent?: () => Promise<{ readonly id?: number } | undefined>;
  };
  readonly sidePanel?: {
    readonly open?: (options: { readonly windowId: number }) => Promise<void>;
  };
}

function getChrome(): ChromeLike | undefined {
  try {
    return (globalThis as unknown as { chrome?: ChromeLike }).chrome;
  } catch {
    return undefined;
  }
}

async function defaultSendMessage(message: unknown): Promise<OnboardingMessageResponse | undefined> {
  let runtime: ChromeRuntimeLike | undefined;
  let sendMessageFn: ChromeRuntimeLike['sendMessage'];
  try {
    runtime = getChrome()?.runtime;
    sendMessageFn = runtime?.sendMessage;
    if (!runtime || typeof sendMessageFn !== 'function') {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return await sendMessageFn.call(runtime, message);
}

function isValidWindowId(id: unknown): id is number {
  return typeof id === 'number' && Number.isInteger(id) && id >= 0;
}

async function defaultGetCurrentWindowId(): Promise<number | undefined> {
  try {
    const windowsApi = getChrome()?.windows;
    if (!windowsApi || typeof windowsApi.getCurrent !== 'function') {
      return undefined;
    }
    const win = await windowsApi.getCurrent();
    return isValidWindowId(win?.id) ? win.id : undefined;
  } catch {
    return undefined;
  }
}

function defaultOpenSidePanel(options: { readonly windowId: number }): Promise<void> {
  try {
    const sidePanelApi = getChrome()?.sidePanel;
    if (!sidePanelApi || typeof sidePanelApi.open !== 'function') {
      return Promise.reject(new Error('chrome.sidePanel.open is unavailable.'));
    }
    return sidePanelApi.open(options);
  } catch (error: unknown) {
    return Promise.reject(error instanceof Error ? error : new Error('chrome.sidePanel.open failed.'));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readOwnProp(record: unknown, key: string): unknown {
  if (!isRecord(record) || !Object.hasOwn(record, key)) {
    return undefined;
  }
  return record[key];
}

function extractTermsVersion(generalValue: unknown): number {
  if (!isRecord(generalValue) || !Object.hasOwn(generalValue, 'termsVersionAccepted')) {
    return 0;
  }
  const version = generalValue.termsVersionAccepted;
  return typeof version === 'number' && Number.isFinite(version) ? version : 0;
}

async function readTermsVersionFromStorage(): Promise<number> {
  try {
    const syncStorage = getChrome()?.storage?.sync;
    if (!syncStorage || typeof syncStorage.get !== 'function') {
      return 0;
    }
    const data = await syncStorage.get(SYNC_STORAGE_KEYS.general);
    return extractTermsVersion(readOwnProp(data, SYNC_STORAGE_KEYS.general));
  } catch {
    return 0;
  }
}

async function persistTermsDirectlyToStorage(): Promise<boolean> {
  try {
    const storage = getChrome()?.storage;
    const syncArea = storage?.sync;
    const localArea = storage?.local;
    if (!syncArea || typeof syncArea.set !== 'function') {
      return false;
    }
    const existingSync = typeof syncArea.get === 'function' ? await syncArea.get(SYNC_STORAGE_KEYS.general) : {};
    const rawGeneral = readOwnProp(existingSync, SYNC_STORAGE_KEYS.general);
    const prevGeneral = isRecord(rawGeneral) ? rawGeneral : {};
    await syncArea.set({
      [SYNC_STORAGE_KEYS.general]: {
        ...prevGeneral,
        termsVersionAccepted: TERMS_VERSION
      }
    });

    if (localArea && typeof localArea.set === 'function') {
      const existingLocal = typeof localArea.get === 'function' ? await localArea.get(LOCAL_STORAGE_KEYS.flags) : {};
      const rawFlags = readOwnProp(existingLocal, LOCAL_STORAGE_KEYS.flags);
      const prevFlags = isRecord(rawFlags) ? rawFlags : {};
      await localArea.set({
        [LOCAL_STORAGE_KEYS.flags]: {
          ...prevFlags,
          onboardingCompleted: true
        }
      });
    }
    return true;
  } catch {
    return false;
  }
}

export function initOnboarding(doc: Document = document, deps: OnboardingDeps = {}): OnboardingController {
  doc.documentElement.dataset.surface = 'onboarding';

  const mascotEl = doc.getElementById('onboarding-mascot') as HTMLImageElement | null;
  if (mascotEl) {
    try {
      mascotEl.src = resolveMascotUrl('wave');
    } catch {
      // Keep static /brand/wave.svg fallback when the extension context is invalidated.
    }
  }

  const acceptBtn = doc.querySelector<HTMLButtonElement>('[data-testid="terms-accept-btn"]');
  const openBtn = doc.querySelector<HTMLButtonElement>('[data-testid="open-sidepanel-btn"]');
  const statusEl = doc.getElementById('onboarding-status');
  const shortcutBtn = doc.querySelector<HTMLButtonElement>('[data-testid="shortcut-settings-btn"]');

  localizeDocument(doc);

  const sendMessage = deps.sendMessage ?? defaultSendMessage;
  const getCurrentWindowId = deps.getCurrentWindowId ?? defaultGetCurrentWindowId;
  const openSidePanelApi = deps.openSidePanel ?? defaultOpenSidePanel;

  const abortController = new AbortController();
  let cachedWindowId: number | undefined;
  let accepted = false;
  let accepting = false;
  let destroyed = false;
  let disposeTheme: (() => void) | null = null;
  let activeStatusKey: string | null = null;
  let activeStatusTone: 'success' | 'error' | null = null;

  const setStatus = (key: string | null, tone: 'success' | 'error' | null = null): void => {
    activeStatusKey = key;
    activeStatusTone = tone;
    if (!statusEl) {
      return;
    }
    if (!key) {
      statusEl.hidden = true;
      statusEl.removeAttribute('data-i18n');
      delete statusEl.dataset.tone;
      statusEl.textContent = '';
      return;
    }
    statusEl.hidden = false;
    statusEl.setAttribute('data-i18n', key);
    if (tone) {
      statusEl.dataset.tone = tone;
    } else {
      delete statusEl.dataset.tone;
    }
    statusEl.textContent = t(key);
  };

  const applyAcceptanceUi = (isAccepted: boolean): void => {
    accepted = isAccepted;
    if (openBtn) {
      openBtn.disabled = !isAccepted;
    }
    if (acceptBtn) {
      acceptBtn.disabled = isAccepted;
      const labelKey = isAccepted ? 'onboarding.termsAccepted' : 'onboarding.termsAccept';
      acceptBtn.setAttribute('data-i18n', labelKey);
      acceptBtn.textContent = t(labelKey);
    }
    if (isAccepted && activeStatusKey !== 'onboarding.openSidePanelError') {
      setStatus('onboarding.acceptedStatus', 'success');
    }
  };

  // Start locked until hydrated config confirms Terms v1 acceptance.
  applyAcceptanceUi(false);

  const hydrate = async (): Promise<void> => {
    const hydrateThemeTask = async (): Promise<void> => {
      try {
        const dispose = await hydrateSurfaceThemeAndLocale({
          search: deps.search,
          doc,
          signal: abortController.signal,
          onLocaleChange: () => {
            if (!destroyed && activeStatusKey) {
              setStatus(activeStatusKey, activeStatusTone);
            }
          }
        });
        if (destroyed) {
          dispose();
          return;
        }
        disposeTheme = dispose;
      } catch {
        // Ignore theme/locale hydration errors so Terms hydration and ctrl.ready never reject.
      }
    };

    // Pre-cache current windowId in parallel so clicking Open Side Panel calls chrome.sidePanel.open synchronously.
    const hydrateWindowIdTask = async (): Promise<void> => {
      try {
        const winId = await getCurrentWindowId();
        if (!destroyed && isValidWindowId(winId)) {
          cachedWindowId = winId;
        }
      } catch {
        // Ignore window lookup errors outside standard browser windows.
      }
    };

    // Hydrate Terms v1 acceptance state (SW getConfig first, direct storage fallback).
    const hydrateTermsTask = async (): Promise<number> => {
      let version = 0;
      let resolvedViaSw = false;
      try {
        const response = await sendMessage({ action: 'getConfig' });
        if (isRecord(response) && readOwnProp(response, 'success') === true) {
          const data = readOwnProp(response, 'data');
          if (isRecord(data)) {
            version = extractTermsVersion(readOwnProp(data, 'general'));
            resolvedViaSw = true;
          }
        }
      } catch {
        // Fall back to direct chrome.storage.sync read below.
      }

      if (!resolvedViaSw) {
        version = await readTermsVersionFromStorage();
      }
      return version;
    };

    const [, , version] = await Promise.all([hydrateThemeTask(), hydrateWindowIdTask(), hydrateTermsTask()]);

    if (!destroyed && !accepted && !accepting) {
      applyAcceptanceUi(!needsTermsAcceptance(version));
    }
  };

  const ready = hydrate();

  const acceptTerms = async (): Promise<boolean> => {
    if (accepted) {
      return true;
    }
    if (accepting) {
      return false;
    }
    accepting = true;
    if (acceptBtn) {
      acceptBtn.disabled = true;
    }
    setStatus(null);

    try {
      let persisted = false;
      let swRejected = false;

      try {
        const syncResp = await sendMessage({
          action: 'updateSyncConfig',
          payload: {
            general: {
              termsVersionAccepted: TERMS_VERSION
            }
          }
        });
        if (syncResp !== undefined) {
          if (readOwnProp(syncResp, 'success') === true) {
            const flagsResp = await sendMessage({
              action: 'updateFlags',
              payload: {
                onboardingCompleted: true
              }
            });
            persisted = flagsResp === undefined || readOwnProp(flagsResp, 'success') === true;
            if (!persisted) {
              swRejected = true;
            }
          } else {
            swRejected = true;
          }
        }
      } catch {
        // Service worker unavailable; fall back to direct chrome.storage write below.
      }

      if (!persisted && !swRejected) {
        persisted = await persistTermsDirectlyToStorage();
      }

      if (!persisted) {
        if (!destroyed) {
          if (acceptBtn) {
            acceptBtn.disabled = false;
          }
          setStatus('onboarding.termsAcceptError', 'error');
        }
        return false;
      }

      if (!destroyed) {
        applyAcceptanceUi(true);
      } else {
        accepted = true;
      }
      return true;
    } finally {
      accepting = false;
    }
  };

  const awaitSidePanelPromise = async (openPromise: Promise<void>): Promise<boolean> => {
    try {
      await openPromise;
      return true;
    } catch {
      if (!destroyed) {
        setStatus('onboarding.openSidePanelError', 'error');
      }
      return false;
    }
  };

  const triggerOpenSidePanel = (): Promise<boolean> => {
    if (!accepted || openBtn?.disabled) {
      return Promise.resolve(false);
    }

    // MV3 Rule 2: invoke chrome.sidePanel.open synchronously on the user click turn before any await.
    if (isValidWindowId(cachedWindowId)) {
      try {
        const openPromise = openSidePanelApi({ windowId: cachedWindowId });
        return awaitSidePanelPromise(openPromise);
      } catch {
        if (!destroyed) {
          setStatus('onboarding.openSidePanelError', 'error');
        }
        return Promise.resolve(false);
      }
    }

    return (async (): Promise<boolean> => {
      try {
        const winId = await getCurrentWindowId();
        if (!isValidWindowId(winId)) {
          if (!destroyed) {
            setStatus('onboarding.openSidePanelError', 'error');
          }
          return false;
        }
        if (destroyed) {
          return false;
        }
        cachedWindowId = winId;
        await openSidePanelApi({ windowId: winId });
        return true;
      } catch {
        if (!destroyed) {
          setStatus('onboarding.openSidePanelError', 'error');
        }
        return false;
      }
    })();
  };

  const onAcceptClick = (): void => {
    void (async (): Promise<void> => {
      try {
        await acceptTerms();
      } catch {
        // acceptTerms handles all expected errors internally.
      }
    })();
  };

  const onOpenClick = (): void => {
    void (async (): Promise<void> => {
      try {
        await triggerOpenSidePanel();
      } catch {
        // triggerOpenSidePanel handles all expected errors internally.
      }
    })();
  };

  acceptBtn?.addEventListener('click', onAcceptClick);
  openBtn?.addEventListener('click', onOpenClick);
  shortcutBtn?.addEventListener('click', openShortcutSettings);

  const destroy = (): void => {
    destroyed = true;
    abortController.abort();
    acceptBtn?.removeEventListener('click', onAcceptClick);
    openBtn?.removeEventListener('click', onOpenClick);
    shortcutBtn?.removeEventListener('click', openShortcutSettings);
    if (disposeTheme) {
      disposeTheme();
      disposeTheme = null;
    }
  };

  return {
    ready,
    acceptTerms,
    openSidePanel: triggerOpenSidePanel,
    destroy
  };
}

if (typeof document !== 'undefined' && document.querySelector('[data-testid="onboarding-root"]') !== null) {
  initOnboarding();
}
