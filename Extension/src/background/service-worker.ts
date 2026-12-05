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

export function startServiceWorker(api: BackgroundListenersChromeLike, lazy: LazyBackground = createLazyBackground()): LazyBackground {
  installScripts();
  registerBackgroundListeners(api, lazy.getHandlers, lazy.isLoaded);
  return lazy;
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  startServiceWorker(chrome as unknown as BackgroundListenersChromeLike);
}
