// SPA route observer core: Chrome 138+ Navigation API + history/popstate/hashchange fallback with strict deduplication and clean teardown.

import type { SpaNavigationEvent, SpaNavigationSource } from '../shared/types/messages';

export interface NavigationHistoryEntryLike {
  readonly url?: string | null;
}

export interface NavigationLike {
  readonly currentEntry?: NavigationHistoryEntryLike | null;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

export interface SpaObserverWindowLike {
  readonly location?: { readonly href?: string };
  readonly document?: { readonly title?: string };
  readonly history?: {
    pushState: (data: unknown, unused: string, url?: string | URL | null) => void;
    replaceState: (data: unknown, unused: string, url?: string | URL | null) => void;
  };
  readonly navigation?: NavigationLike;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

export interface SpaObserverOptions {
  win?: SpaObserverWindowLike;
  onNavigate?: (event: SpaNavigationEvent) => void;
  notifyRuntime?: boolean;
  sendMessage?: (message: { action: 'spaNavigated'; payload: SpaNavigationEvent }) => Promise<unknown> | unknown;
  wrapHistory?: boolean;
  nowImpl?: () => number;
}

export interface SpaObserverHandle {
  readonly currentUrl: string;
  readonly isDisposed: boolean;
  readonly usingNavigationApi: boolean;
  checkNow(source?: SpaNavigationSource): boolean;
  dispose(): void;
}

const SPA_OBSERVER_SYMBOL = Symbol.for('wukongmind.spaObserver.v1');

function getInstalledSpaObserver(win: SpaObserverWindowLike): SpaObserverHandle | undefined {
  if (!Object.hasOwn(win, SPA_OBSERVER_SYMBOL)) {
    return undefined;
  }
  const value = (win as unknown as Record<symbol, unknown>)[SPA_OBSERVER_SYMBOL];
  return typeof value === 'object' && value !== null ? (value as SpaObserverHandle) : undefined;
}

async function dispatchRuntimeNavigation(
  message: { action: 'spaNavigated'; payload: SpaNavigationEvent },
  customSend?: (message: { action: 'spaNavigated'; payload: SpaNavigationEvent }) => Promise<unknown> | unknown
): Promise<void> {
  try {
    if (customSend) {
      await customSend(message);
      return;
    }
    if (typeof chrome !== 'undefined' && typeof chrome.runtime?.sendMessage === 'function') {
      await chrome.runtime.sendMessage(message);
    }
  } catch {
    // Swallow disconnected Service Worker / invalidated extension context errors cleanly.
  }
}

export function createSpaObserver(options: SpaObserverOptions = {}): SpaObserverHandle {
  const win = options.win ?? (globalThis as unknown as SpaObserverWindowLike);
  const nowImpl = options.nowImpl ?? (() => Date.now());
  const nav = win.navigation;
  const usingNavigationApi = Boolean(nav && typeof nav.addEventListener === 'function' && typeof nav.removeEventListener === 'function');

  const readCurrentUrl = (preferNavEntry: boolean): string => {
    if (preferNavEntry) {
      const navUrl = nav?.currentEntry?.url;
      if (typeof navUrl === 'string' && navUrl.length > 0) {
        return navUrl;
      }
    }
    const locUrl = win.location?.href;
    if (typeof locUrl === 'string' && locUrl.length > 0) {
      return locUrl;
    }
    const navUrl = nav?.currentEntry?.url;
    return typeof navUrl === 'string' ? navUrl : '';
  };

  let disposed = false;
  let lastUrl = readCurrentUrl(false);

  const emitIfChanged = (source: SpaNavigationSource, preferNavEntry = false): boolean => {
    if (disposed) {
      return false;
    }
    const nextUrl = readCurrentUrl(preferNavEntry);
    if (!nextUrl || nextUrl === lastUrl) {
      return false;
    }
    const fromUrl = lastUrl;
    lastUrl = nextUrl;

    const event: SpaNavigationEvent = {
      fromUrl,
      toUrl: nextUrl,
      title: String(win.document?.title ?? ''),
      source,
      timestamp: nowImpl()
    };

    try {
      options.onNavigate?.(event);
    } catch {
      // Never allow observer callback failures to break page history calls.
    }

    if (options.notifyRuntime !== false) {
      void dispatchRuntimeNavigation({ action: 'spaNavigated', payload: event }, options.sendMessage);
    }

    return true;
  };

  const onNavigationEvent = (): void => {
    emitIfChanged('navigation', true);
  };
  const onPopState = (): void => {
    emitIfChanged('popstate');
  };
  const onHashChange = (): void => {
    emitIfChanged('hashchange');
  };

  if (usingNavigationApi && nav) {
    nav.addEventListener('currententrychange', onNavigationEvent);
    nav.addEventListener('navigatesuccess', onNavigationEvent);
  }

  win.addEventListener('popstate', onPopState);
  win.addEventListener('hashchange', onHashChange);

  const historyObj = options.wrapHistory !== false ? win.history : undefined;
  const origPushState = historyObj?.pushState;
  const origReplaceState = historyObj?.replaceState;
  let wrappedPushState: typeof origPushState;
  let wrappedReplaceState: typeof origReplaceState;

  if (historyObj && typeof origPushState === 'function') {
    wrappedPushState = function wukongWrappedPushState(
      this: typeof historyObj,
      data: unknown,
      unused: string,
      url?: string | URL | null
    ): void {
      origPushState.call(this, data, unused, url);
      emitIfChanged('pushState');
    };
    historyObj.pushState = wrappedPushState;
  }

  if (historyObj && typeof origReplaceState === 'function') {
    wrappedReplaceState = function wukongWrappedReplaceState(
      this: typeof historyObj,
      data: unknown,
      unused: string,
      url?: string | URL | null
    ): void {
      origReplaceState.call(this, data, unused, url);
      emitIfChanged('replaceState');
    };
    historyObj.replaceState = wrappedReplaceState;
  }

  const handle: SpaObserverHandle = {
    get currentUrl(): string {
      return lastUrl;
    },
    get isDisposed(): boolean {
      return disposed;
    },
    get usingNavigationApi(): boolean {
      return usingNavigationApi;
    },
    checkNow(source: SpaNavigationSource = usingNavigationApi ? 'navigation' : 'popstate'): boolean {
      return emitIfChanged(source);
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      if (usingNavigationApi && nav) {
        nav.removeEventListener('currententrychange', onNavigationEvent);
        nav.removeEventListener('navigatesuccess', onNavigationEvent);
      }
      win.removeEventListener('popstate', onPopState);
      win.removeEventListener('hashchange', onHashChange);
      if (historyObj && origPushState && historyObj.pushState === wrappedPushState) {
        historyObj.pushState = origPushState;
      }
      if (historyObj && origReplaceState && historyObj.replaceState === wrappedReplaceState) {
        historyObj.replaceState = origReplaceState;
      }
      if (getInstalledSpaObserver(win) === handle) {
        Reflect.deleteProperty(win, SPA_OBSERVER_SYMBOL);
      }
    }
  };

  return handle;
}

export function installSpaObserver(win: SpaObserverWindowLike = globalThis as unknown as SpaObserverWindowLike): SpaObserverHandle {
  const existing = getInstalledSpaObserver(win);
  if (existing && !existing.isDisposed) {
    return existing;
  }
  const handle = createSpaObserver({ win });
  Object.defineProperty(win, SPA_OBSERVER_SYMBOL, {
    value: handle,
    enumerable: false,
    configurable: true,
    writable: true
  });
  return handle;
}
