// The service worker's Chrome event listeners, registered synchronously in the first turn (MV3 delivers an event
// to a woken worker only through listeners added then). Each listener asks `getHandlers()` for the handlers, which
// may load the background core synchronously (service-worker.ts), so return values, user gestures (sidePanel.open)
// and the router's sender checks behave as if the handlers were registered directly.
// Layer: background (zero DOM, zero .then() chains). Keep imports tiny: this module is part of the entry script.

import { LOCAL_STORAGE_KEYS, SYNC_STORAGE_KEYS } from '@/shared/types/config';
import type { RuntimeMessageListener } from './message-router';

export interface BackgroundEventHandlers {
  readonly router: RuntimeMessageListener;
  handleInstalled(details: chrome.runtime.InstalledDetails): Promise<void>;
  createEntryMenus(): Promise<void>;
  handleStartup(): Promise<void>;
  handlePermissionsChanged(change: 'added' | 'removed'): Promise<void>;
  handleStorageChanged(changes: Record<string, unknown>, areaName: string): Promise<void>;
  handleAlarm(alarm: chrome.alarms.Alarm): Promise<void>;
  handleNotificationClicked(notificationId: string): Promise<void>;
  handleUserScriptMessage(
    message: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void
  ): boolean | undefined;
  handleEntryCommand(command: string, tab?: chrome.tabs.Tab): void;
  handleEntryMenuClick(info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab): void;
}

type AddListener<T extends (...args: never[]) => unknown> = { addListener: (cb: T) => void };

export interface BackgroundListenersChromeLike {
  runtime?: {
    onInstalled?: AddListener<(details: chrome.runtime.InstalledDetails) => void>;
    onStartup?: AddListener<() => void>;
    onMessage?: AddListener<RuntimeMessageListener>;
    onUserScriptMessage?: AddListener<
      (message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (response?: unknown) => void) => boolean | undefined
    >;
  };
  permissions?: { onAdded?: AddListener<() => void>; onRemoved?: AddListener<() => void> };
  storage?: { onChanged?: AddListener<(changes: Record<string, unknown>, areaName: string) => void> };
  alarms?: { onAlarm?: AddListener<(alarm: chrome.alarms.Alarm) => void> };
  notifications?: { onClicked?: AddListener<(notificationId: string) => void> };
  contextMenus?: { onClicked?: AddListener<(info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) => void> };
  commands?: { onCommand?: AddListener<(command: string, tab?: chrome.tabs.Tab) => void> };
}

/** Storage changes the background acts on even when nothing is loaded yet (secrets, Developer Mode, kill switch). */
export function isBackgroundStorageChange(changes: Record<string, unknown>, areaName: string): boolean {
  if (areaName === 'local') {
    return Object.hasOwn(changes, LOCAL_STORAGE_KEYS.secrets);
  }
  return areaName === 'sync' && (Object.hasOwn(changes, SYNC_STORAGE_KEYS.general) || Object.hasOwn(changes, SYNC_STORAGE_KEYS.safety));
}

/**
 * `isLoaded` says whether the handlers already exist; until then, storage changes the background does not act on
 * (UI preferences and the like) are skipped instead of loading the handlers just to drop them.
 */
export function registerBackgroundListeners(
  api: BackgroundListenersChromeLike,
  getHandlers: () => BackgroundEventHandlers,
  isLoaded: () => boolean = () => true
): void {
  api.runtime?.onInstalled?.addListener(details => {
    const handlers = getHandlers();
    void handlers.handleInstalled(details);
    void handlers.createEntryMenus();
  });
  api.runtime?.onStartup?.addListener(() => {
    void getHandlers().handleStartup();
  });
  api.permissions?.onAdded?.addListener(() => {
    void getHandlers().handlePermissionsChanged('added');
  });
  api.permissions?.onRemoved?.addListener(() => {
    void getHandlers().handlePermissionsChanged('removed');
  });
  api.storage?.onChanged?.addListener((changes, areaName) => {
    if (isLoaded() || isBackgroundStorageChange(changes, areaName)) {
      void getHandlers().handleStorageChanged(changes, areaName);
    }
  });
  api.runtime?.onMessage?.addListener((request, sender, sendResponse) => getHandlers().router(request, sender, sendResponse));
  api.alarms?.onAlarm?.addListener(alarm => {
    void getHandlers().handleAlarm(alarm);
  });
  api.notifications?.onClicked?.addListener(notificationId => {
    void getHandlers().handleNotificationClicked(notificationId);
  });
  api.runtime?.onUserScriptMessage?.addListener((message, sender, sendResponse) =>
    getHandlers().handleUserScriptMessage(message, sender, sendResponse)
  );
  api.contextMenus?.onClicked?.addListener((info, tab) => getHandlers().handleEntryMenuClick(info, tab));
  api.commands?.onCommand?.addListener((command, tab) => getHandlers().handleEntryCommand(command, tab));
}
