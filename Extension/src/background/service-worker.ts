// MV3 service worker entry (a classic script, so Chrome keeps its compiled code between wakes). It registers every
// Chrome event listener synchronously and loads the background core (background-core.js) only when an event needs
// a handler; see installed-scripts.ts for why and how scripts are loaded on demand.
// Layer: background (zero DOM, zero .then() chains). Import only tiny modules here: types are erased, and anything
// else is parsed on every wake.

import type { BackgroundCoreApi } from './background-core';
import { type BackgroundListenersChromeLike, type BackgroundEventHandlers, registerBackgroundListeners } from './background-listeners';
import { BACKGROUND_CORE_SCRIPT, installScripts, loadInstalledScript } from './installed-scripts';

export interface LazyBackground {
  readonly getHandlers: () => BackgroundEventHandlers;
  readonly isLoaded: () => boolean;
}

/** Loads and initializes the core once, on the first call to `getHandlers`. */
export function createLazyBackground(
  loadCore: () => BackgroundCoreApi = () => loadInstalledScript(BACKGROUND_CORE_SCRIPT)
): LazyBackground {
  let handlers: BackgroundEventHandlers | undefined;
  return {
    getHandlers: () => {
      handlers ??= loadCore().initBackground({ registerListeners: false });
      return handlers;
    },
    isLoaded: () => handlers !== undefined
  };
}

type RemovableEvent = { addListener?: (cb: () => void) => void; removeListener?: (cb: () => void) => void };

/**
 * The background adds tab listeners only while it has per-tab state (GM menu commands, click ref scopes, navigation
 * waits). Chrome keeps such a listener registered after the worker stops and wakes the next worker for every tab
 * close or load, which never re-adds it. Adding and removing one at startup drops that stale registration.
 */
export function clearStaleTabListeners(tabs: { onRemoved?: RemovableEvent; onUpdated?: RemovableEvent } | undefined): void {
  for (const event of [tabs?.onRemoved, tabs?.onUpdated]) {
    if (typeof event?.addListener !== 'function' || typeof event.removeListener !== 'function') {
      continue;
    }
    const noop = (): void => undefined;
    event.addListener(noop);
    event.removeListener(noop);
  }
}

export function startServiceWorker(
  api: BackgroundListenersChromeLike & { tabs?: Parameters<typeof clearStaleTabListeners>[0] },
  lazy: LazyBackground = createLazyBackground()
): LazyBackground {
  installScripts();
  clearStaleTabListeners(api.tabs);
  registerBackgroundListeners(api, lazy.getHandlers, lazy.isLoaded);
  return lazy;
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  startServiceWorker(chrome as unknown as Parameters<typeof startServiceWorker>[0]);
}
