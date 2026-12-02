// Visible tab microphone permission bootstrapper for MV3 Side Panel voice capture.
// Layer: permissions (imports ONLY permissions & shared; ZERO .then() chains).
// CRITICAL CONTRACT: NEVER auto-call getUserMedia() on load and NEVER alter #mic-status
// away from micPermission.status.idle before an explicit user click on #mic-grant-btn.

import '../shared/design/tokens.css';
import '../shared/design/base.css';
import './mic-permission.css';
import { hydrateSurfaceThemeAndLocale } from '@/shared/design/theme';
import { localizeDocument, t } from '@/shared/locales/i18n';

export const MIC_PERMISSION_BROADCAST_CHANNEL = 'wukongmind-mic-permission';

export interface MicPermissionTrackLike {
  stop(): void;
}

export interface MicPermissionStreamLike {
  getTracks(): readonly MicPermissionTrackLike[];
}

export interface MicPermissionDeps {
  readonly getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MicPermissionStreamLike>;
  readonly sendMessage?: (message: unknown) => Promise<unknown>;
  readonly postBroadcast?: (message: {
    readonly action: 'micPermissionResult';
    readonly granted: boolean;
    readonly error?: string;
  }) => void;
  readonly closeTab?: () => Promise<void> | void;
  readonly search?: string;
}

export interface MicPermissionController {
  readonly requestPermission: () => Promise<boolean>;
  readonly destroy: () => void;
}

function defaultGetUserMedia(constraints: MediaStreamConstraints): Promise<MicPermissionStreamLike> {
  try {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      return Promise.reject(new DOMException('Microphone API is unavailable.', 'NotSupportedError'));
    }
    return navigator.mediaDevices.getUserMedia(constraints);
  } catch (error: unknown) {
    return Promise.reject(error);
  }
}

async function defaultSendMessage(message: unknown): Promise<void> {
  try {
    const runtime = (globalThis as unknown as { chrome?: { runtime?: { sendMessage?: (msg: unknown) => Promise<unknown> } } }).chrome
      ?.runtime;
    if (!runtime || typeof runtime.sendMessage !== 'function') {
      return;
    }
    await runtime.sendMessage(message);
  } catch {
    // No active receiver or invalidated context is expected when opened directly or in standalone tab tests.
  }
}

function defaultPostBroadcast(message: {
  readonly action: 'micPermissionResult';
  readonly granted: boolean;
  readonly error?: string;
}): void {
  try {
    if (typeof BroadcastChannel !== 'function') {
      return;
    }
    const channel = new BroadcastChannel(MIC_PERMISSION_BROADCAST_CHANNEL);
    channel.postMessage(message);
    channel.close();
  } catch {
    // Ignore restricted BroadcastChannel environments.
  }
}

async function defaultCloseTab(): Promise<void> {
  try {
    const tabsApi = (
      globalThis as unknown as {
        chrome?: {
          tabs?: {
            getCurrent?: () => Promise<{ id?: number } | undefined>;
            remove?: (tabId: number) => Promise<void>;
          };
        };
      }
    ).chrome?.tabs;

    if (tabsApi && typeof tabsApi.getCurrent === 'function' && typeof tabsApi.remove === 'function') {
      const current = await tabsApi.getCurrent();
      if (current?.id !== undefined) {
        await tabsApi.remove(current.id);
        return;
      }
    }
  } catch {
    // Fall back to globalThis.close() below when the extension context is invalidated.
  }

  try {
    if (typeof globalThis.close === 'function') {
      globalThis.close();
    }
  } catch {
    // Ignore restricted window.close() environments.
  }
}

function extractErrorName(error: unknown): string {
  if (error instanceof DOMException) {
    return error.name || 'NotAllowedError';
  }
  if (error instanceof Error) {
    return error.name || 'Error';
  }
  return 'NotAllowedError';
}

export function initMicPermission(doc: Document = document, deps: MicPermissionDeps = {}): MicPermissionController {
  doc.documentElement.dataset.surface = 'mic-permission';

  localizeDocument(doc);

  const abortController = new AbortController();
  let destroyed = false;
  let disposeTheme: (() => void) | null = null;

  const startHydration = async (): Promise<void> => {
    try {
      const dispose = await hydrateSurfaceThemeAndLocale({
        search: deps.search,
        doc,
        signal: abortController.signal
      });
      if (destroyed) {
        dispose();
        return;
      }
      disposeTheme = dispose;
    } catch {
      // Ignore theme/locale hydration errors in invalidated MV3 contexts.
    }
  };
  void startHydration();

  const statusEl = doc.getElementById('mic-status');
  const grantBtn = doc.getElementById('mic-grant-btn') as HTMLButtonElement | null;
  const closeBtn = doc.getElementById('mic-close-btn') as HTMLButtonElement | null;
  const ringEl = doc.querySelector<HTMLElement>('[data-testid="gold-ring"]');

  const getUserMedia = deps.getUserMedia ?? defaultGetUserMedia;
  const sendMessage = deps.sendMessage ?? defaultSendMessage;
  const postBroadcast = deps.postBroadcast ?? defaultPostBroadcast;
  const closeTab = deps.closeTab ?? defaultCloseTab;

  let requesting = false;

  const setRingState = (state: 'idle' | 'working' | 'done' | 'failed'): void => {
    if (ringEl) {
      ringEl.dataset.state = state;
    }
  };

  const stopStreamTracks = (target: MicPermissionStreamLike | null): void => {
    if (!target) {
      return;
    }
    for (const track of target.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore track stop failures.
      }
    }
  };

  const notifyResult = async (granted: boolean, error?: string): Promise<void> => {
    const payload = {
      action: 'micPermissionResult' as const,
      granted,
      ...(error ? { error } : {})
    };
    try {
      postBroadcast(payload);
    } catch {
      // Never allow BroadcastChannel errors to corrupt permission state or skip sendMessage.
    }
    try {
      await sendMessage(payload);
    } catch {
      // Never surface unhandled messaging errors in the permission tab.
    }
  };

  const requestPermission = async (): Promise<boolean> => {
    if (requesting) {
      return false;
    }
    requesting = true;

    if (grantBtn) {
      grantBtn.disabled = true;
    }
    if (statusEl) {
      statusEl.dataset.state = 'requesting';
      statusEl.setAttribute('data-i18n', 'common.loading');
      statusEl.textContent = t('common.loading');
    }
    setRingState('working');

    let stream: MicPermissionStreamLike | null = null;
    try {
      stream = await getUserMedia({ audio: true });
      // Release microphone hardware before notifying the Side Panel so capture starts cleanly.
      stopStreamTracks(stream);
      stream = null;
      if (statusEl) {
        statusEl.dataset.state = 'granted';
        statusEl.setAttribute('data-i18n', 'micPermission.granted');
        statusEl.textContent = t('micPermission.granted');
      }
      if (grantBtn) {
        grantBtn.hidden = true;
        grantBtn.disabled = false;
      }
      if (closeBtn) {
        closeBtn.hidden = false;
      }
      setRingState('done');
      await notifyResult(true);
      return true;
    } catch (error: unknown) {
      const errorName = extractErrorName(error);
      if (statusEl) {
        statusEl.dataset.state = 'denied';
        statusEl.setAttribute('data-i18n', 'micPermission.denied');
        statusEl.textContent = t('micPermission.denied');
      }
      if (grantBtn) {
        grantBtn.hidden = false;
        grantBtn.disabled = false;
        grantBtn.setAttribute('data-i18n', 'common.retry');
        grantBtn.textContent = t('common.retry');
      }
      setRingState('failed');
      await notifyResult(false, errorName);
      return false;
    } finally {
      stopStreamTracks(stream);
      requesting = false;
    }
  };

  const onGrantClick = (): void => {
    void (async (): Promise<void> => {
      try {
        await requestPermission();
      } catch {
        // requestPermission handles expected errors internally.
      }
    })();
  };

  const onCloseClick = (): void => {
    void (async (): Promise<void> => {
      try {
        await closeTab();
      } catch {
        // Never surface unhandled rejections from custom or invalidated closeTab().
      }
    })();
  };

  grantBtn?.addEventListener('click', onGrantClick);
  closeBtn?.addEventListener('click', onCloseClick);

  const destroy = (): void => {
    destroyed = true;
    abortController.abort();
    grantBtn?.removeEventListener('click', onGrantClick);
    closeBtn?.removeEventListener('click', onCloseClick);
    if (disposeTheme) {
      disposeTheme();
      disposeTheme = null;
    }
  };

  return { requestPermission, destroy };
}

if (typeof document !== 'undefined' && document.querySelector('[data-testid="mic-permission-root"]') !== null) {
  initMicPermission();
}
