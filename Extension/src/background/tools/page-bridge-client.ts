// Page-bridge IPC client, script auto-injection, tab loading, snapshot, and screenshot helpers.
// Layer: background (zero DOM globals, zero .then() chains).

import { isRestrictedBrowserUrl } from '@/shared/permissions';
import type { AgentImage, PageBridgeRequest, PageBridgeResponse, PageFactKeys, PageFacts, PageStateSnapshot } from '@/shared/types';

export const PAGE_BRIDGE_SCRIPT_FILE = 'src/content/page-bridge.js';
export const NETWORK_HOOK_SCRIPT_FILE = 'src/content/network-hook.js';
export const SPA_OBSERVER_SCRIPT_FILE = 'src/content/spa-observer.js';

export const DEFAULT_NAV_TIMEOUT_MS = 30_000;

export interface ChromeTabLike {
  id?: number;
  windowId?: number;
  index?: number;
  url?: string;
  pendingUrl?: string;
  title?: string;
  active?: boolean;
  status?: string;
}

export interface ChromeCookieLike {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: string;
  expirationDate?: number;
}

export interface ChromeUserScriptsExecuteResult {
  frameId?: number;
  documentId?: string;
  result?: unknown;
  error?: string;
}

export interface ChromeUserScriptsApiLike {
  getScripts?: () => Promise<unknown[]>;
  configureWorld?: (properties: { worldId?: string; messaging?: boolean; csp?: string }) => Promise<void>;
  getWorldConfigurations?: () => Promise<Array<{ worldId?: string }>>;
  resetWorldConfiguration?: (worldId?: string) => Promise<void>;
  execute?: (injection: {
    target: { tabId: number; allFrames?: boolean; frameIds?: number[] };
    world?: 'MAIN' | 'USER_SCRIPT';
    worldId?: string;
    js?: Array<{ code: string } | { file: string }>;
    injectImmediately?: boolean;
  }) => Promise<ChromeUserScriptsExecuteResult[]>;
}

export interface ChromeScriptingApiLike {
  executeScript?: (injection: {
    target: { tabId: number; allFrames?: boolean };
    files?: string[];
    func?: (...args: unknown[]) => unknown;
    args?: unknown[];
    world?: 'ISOLATED' | 'MAIN';
  }) => Promise<Array<{ frameId?: number; result?: unknown; error?: unknown }>>;
}

export interface ChromeTabsApiLike {
  get?: (tabId: number) => Promise<ChromeTabLike>;
  query?: (queryInfo: chrome.tabs.QueryInfo) => Promise<ChromeTabLike[]>;
  create?: (createProperties: chrome.tabs.CreateProperties) => Promise<ChromeTabLike>;
  update?: (tabId: number, updateProperties: chrome.tabs.UpdateProperties) => Promise<ChromeTabLike>;
  remove?: (tabIds: number | number[]) => Promise<void>;
  goBack?: (tabId: number) => Promise<void>;
  goForward?: (tabId: number) => Promise<void>;
  reload?: (tabId: number, reloadProperties?: chrome.tabs.ReloadProperties) => Promise<void>;
  sendMessage?: (tabId: number, message: unknown) => Promise<unknown>;
  captureVisibleTab?: (windowId?: number, options?: { format?: 'jpeg' | 'png'; quality?: number }) => Promise<string>;
  onUpdated?: {
    addListener: (cb: (tabId: number, changeInfo: { status?: string; url?: string }, tab: ChromeTabLike) => void) => void;
    removeListener: (cb: (tabId: number, changeInfo: { status?: string; url?: string }, tab: ChromeTabLike) => void) => void;
  };
  onRemoved?: {
    addListener: (cb: (tabId: number) => void) => void;
    removeListener: (cb: (tabId: number) => void) => void;
  };
}

export interface ChromeWindowsApiLike {
  update?: (windowId: number, updateInfo: { focused?: boolean }) => Promise<unknown>;
}

export interface ChromePermissionsApiLike {
  contains: (permissions: chrome.permissions.Permissions) => Promise<boolean>;
}

export interface ChromeCookiesApiLike {
  getAll?: (details: { domain?: string; name?: string; url?: string }) => Promise<ChromeCookieLike[]>;
}

export interface ChromeNotificationsApiLike {
  create?: (notificationId: string, options: chrome.notifications.NotificationCreateOptions) => Promise<string> | undefined;
  clear?: (notificationId: string) => Promise<boolean> | undefined;
  onClicked?: { addListener: (cb: (notificationId: string) => void) => void };
}

export interface ChromeRuntimeApiLike {
  id?: string;
  getURL?: (path: string) => string;
  getManifest?: () => { version: string };
  sendMessage?: (message: unknown) => Promise<unknown>;
  onUserScriptMessage?: {
    addListener: (
      cb: (message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (response?: unknown) => void) => boolean | undefined
    ) => void;
  };
}

export interface ChromeToolsApi {
  runtime?: ChromeRuntimeApiLike;
  tabs?: ChromeTabsApiLike;
  windows?: ChromeWindowsApiLike;
  scripting?: ChromeScriptingApiLike;
  permissions?: ChromePermissionsApiLike;
  userScripts?: ChromeUserScriptsApiLike;
  cookies?: ChromeCookiesApiLike;
  notifications?: ChromeNotificationsApiLike;
}

export function resolveChromeToolsApi(override?: ChromeToolsApi): ChromeToolsApi | undefined {
  if (override) {
    return override;
  }
  return (globalThis as unknown as { chrome?: ChromeToolsApi }).chrome;
}

export function createAbortError(message = 'Operation aborted.'): DOMException {
  return new DOMException(message, 'AbortError');
}

export function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return true;
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') {
      return true;
    }
    if ((error as { code?: unknown }).code === 'ABORTED') {
      return true;
    }
  }
  return false;
}

export async function abortableDelay(ms: number, signal?: AbortSignal): Promise<number> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const duration = Math.max(0, Math.trunc(ms));
  const startedAt = Date.now();
  if (duration === 0) {
    return 0;
  }

  const deferred = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    deferred.resolve();
  }, duration);

  const onAbort = (): void => {
    clearTimeout(timer);
    deferred.reject(createAbortError());
  };

  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await deferred.promise;
    return Math.max(0, Date.now() - startedAt);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
  if (signal?.aborted) {
    throw createAbortError();
  }

  const deferred = Promise.withResolvers<never>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const onAbort = (): void => {
    deferred.reject(createAbortError());
  };

  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      const err = new Error(`Timed out after ${timeoutMs} ms.`);
      (err as { code?: string }).code = 'TIMEOUT';
      deferred.reject(err);
    }, timeoutMs);
  }

  try {
    return await Promise.race([promise, deferred.promise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

export function isMissingReceiverError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /receiving end does not exist|could not establish connection|message port closed/i.test(message);
}

export function mapHostAccessError(error: unknown, url?: string): Error {
  const message = error instanceof Error ? error.message : String(error ?? 'Unknown error');
  if (/cannot access|missing host permission|extensions gallery|chrome:\/\/|file:\/\//i.test(message)) {
    const target = url ? ` for ${url}` : '';
    return new Error(
      `Site access permission is required${target}. Grant access to this site in the WukongMind side panel or Settings › Sites.`
    );
  }
  return error instanceof Error ? error : new Error(message);
}

export async function assertTabAccessible(tabId: number, chromeApi?: ChromeToolsApi): Promise<ChromeTabLike> {
  const api = resolveChromeToolsApi(chromeApi);
  if (!api?.tabs?.get) {
    throw new Error('Browser tabs API is unavailable.');
  }
  const tab = await api.tabs.get(tabId);
  const url = tab.url ?? tab.pendingUrl ?? '';
  if (isRestrictedBrowserUrl(url)) {
    throw new Error(`Cannot access restricted browser page (${url || 'unknown URL'}). Open a regular http or https web page first.`);
  }
  return tab;
}

export async function ensurePageBridge(tabId: number, chromeApi?: ChromeToolsApi): Promise<ChromeTabLike> {
  const api = resolveChromeToolsApi(chromeApi);
  const tab = await assertTabAccessible(tabId, api);

  if (!api?.tabs?.sendMessage) {
    throw new Error('Browser tab messaging API is unavailable.');
  }

  try {
    const pingResp = (await api.tabs.sendMessage(tabId, { action: 'pageBridge.ping' })) as
      | PageBridgeResponse<{ ready: boolean }>
      | undefined;
    if (pingResp && pingResp.success === true) {
      return tab;
    }
  } catch (error: unknown) {
    if (!isMissingReceiverError(error)) {
      throw mapHostAccessError(error, tab.url);
    }
  }

  if (!api.scripting?.executeScript) {
    throw new Error('Browser scripting API is unavailable to inject the page bridge.');
  }

  try {
    await api.scripting.executeScript({
      target: { tabId },
      files: [PAGE_BRIDGE_SCRIPT_FILE]
    });
  } catch (error: unknown) {
    throw mapHostAccessError(error, tab.url);
  }

  return tab;
}

export async function ensureNetworkHook(tabId: number, chromeApi?: ChromeToolsApi): Promise<void> {
  const api = resolveChromeToolsApi(chromeApi);
  const tab = await assertTabAccessible(tabId, api);
  if (!api?.scripting?.executeScript) {
    throw new Error('Browser scripting API is unavailable to inject the network hook.');
  }
  try {
    await api.scripting.executeScript({
      target: { tabId },
      files: [NETWORK_HOOK_SCRIPT_FILE],
      world: 'MAIN'
    });
  } catch (error: unknown) {
    throw mapHostAccessError(error, tab.url);
  }
}

// When each tab last answered an action that may have drawn the target outline (shown for 800 ms, TARGET_OUTLINE_MS in
// the page), with slack for a busy page that delays the outline's removal. Forgotten once a clear is sent.
const OUTLINE_ACTIONS = new Set(['pageBridge.click', 'pageBridge.selectOption', 'pageBridge.pressKey', 'pageBridge.hover']);
const OUTLINE_WINDOW_MS = 5_000;
const lastOutlineAction = new Map<number, number>();

// Agent pointer (src/content/agent-cursor.ts): the tabs where a run's actions may have drawn it, each with that run's
// signal, so it is kept out of screenshots and taken away when the run ends.
const CURSOR_ACTIONS = new Set([...OUTLINE_ACTIONS, 'pageBridge.type']);
const cursorTabs = new Map<number, AbortSignal | undefined>();
// A page blocked by its own dialog, or frozen, does not answer: neither a screenshot nor the end of a run waits for it.
const CURSOR_ANSWER_MS = 1_000;

async function sendAgentCursor(tabId: number, payload: { visible: boolean; stop?: true }, api: ChromeToolsApi | undefined): Promise<void> {
  try {
    const answer = api?.tabs?.sendMessage?.(tabId, { action: 'pageBridge.agentCursor', payload });
    await raceWithSignal(Promise.resolve(answer), undefined, CURSOR_ANSWER_MS);
  } catch {
    // A closed tab or a page without the content script has no pointer either.
  }
}

/** The run that `signal` belongs to is over: its pointer leaves every tab it acted in. */
export async function hideAgentCursor(signal: AbortSignal, chromeApi?: ChromeToolsApi): Promise<void> {
  const tabIds = [...cursorTabs].filter(([, run]) => run === signal).map(([tabId]) => tabId);
  for (const tabId of tabIds) cursorTabs.delete(tabId);
  const api = resolveChromeToolsApi(chromeApi);
  await Promise.all(tabIds.map(tabId => sendAgentCursor(tabId, { visible: false }, api)));
}

export async function sendPageBridgeMessage<T>(
  tabId: number,
  request: PageBridgeRequest,
  chromeApi?: ChromeToolsApi,
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const api = resolveChromeToolsApi(chromeApi);
  const tab = await ensurePageBridge(tabId, api);
  if (!api?.tabs?.sendMessage) {
    throw new Error('Browser tab messaging API is unavailable.');
  }

  // Stopped while the page was being reached: nothing is sent.
  if (signal?.aborted) {
    throw createAbortError();
  }
  // An action slides the pointer before it acts: a stop during the slide must reach the page, or the click would follow.
  const slides = CURSOR_ACTIONS.has(request.action) && (request.payload as { ref?: unknown } | undefined)?.ref !== undefined;
  const stopInPage = (): void => void sendAgentCursor(tabId, { visible: false, stop: true }, api);
  if (slides) {
    cursorTabs.set(tabId, signal);
    signal?.addEventListener('abort', stopInPage, { once: true });
  }

  let rawResponse: unknown;
  try {
    rawResponse = await raceWithSignal(api.tabs.sendMessage(tabId, request), signal);
  } catch (error: unknown) {
    if (isAbortLikeError(error, signal)) {
      throw error;
    }
    if (isMissingReceiverError(error) && api.scripting?.executeScript) {
      try {
        await api.scripting.executeScript({
          target: { tabId },
          files: [PAGE_BRIDGE_SCRIPT_FILE]
        });
        if (signal?.aborted) {
          throw createAbortError();
        }
        rawResponse = await raceWithSignal(api.tabs.sendMessage(tabId, request), signal);
      } catch (retryError: unknown) {
        if (isAbortLikeError(retryError, signal)) {
          throw retryError;
        }
        throw mapHostAccessError(retryError, tab.url);
      }
    } else {
      throw mapHostAccessError(error, tab.url);
    }
  } finally {
    signal?.removeEventListener('abort', stopInPage);
  }

  const response = rawResponse as PageBridgeResponse<T> | undefined;
  // Stamped when the page answered, refused or not; a key pressed on the page itself (body or html) draws nothing.
  const tag = (response as { data?: { tag?: unknown } } | undefined)?.data?.tag;
  if (OUTLINE_ACTIONS.has(request.action) && !(request.action === 'pageBridge.pressKey' && (tag === 'body' || tag === 'html'))) {
    lastOutlineAction.set(tabId, Date.now());
  }
  if (!response || typeof response !== 'object') {
    throw new Error(`No response from page bridge for '${request.action}'.`);
  }
  if (response.success !== true) {
    const err = new Error(response.error || `Page bridge error for '${request.action}'.`);
    if (response.code) {
      (err as { code?: string }).code = response.code;
    }
    throw err;
  }
  return response.data;
}

export async function fetchTabPageFacts(tabId: number, keys: PageFactKeys, chromeApi?: ChromeToolsApi): Promise<PageFacts | null> {
  const api = resolveChromeToolsApi(chromeApi);
  if (!api?.tabs?.sendMessage) {
    return null;
  }
  try {
    const raw = (await api.tabs.sendMessage(tabId, {
      action: 'pageBridge.pageFacts',
      payload: keys
    })) as PageBridgeResponse<PageFacts> | undefined;
    if (raw?.success === true && raw.data) {
      return raw.data;
    }
  } catch {
    // Try injecting page bridge once if allowed, otherwise degrade gracefully.
    try {
      const data = await sendPageBridgeMessage<PageFacts>(tabId, { action: 'pageBridge.pageFacts', payload: keys }, api);
      return data;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Page errors and unhandled rejections fire in the page (MAIN) world, where the network hook counts them.
 * The hook is registered at document start only in Developer Mode, so before the agent's page-feedback
 * snapshots attach it on demand to the tab being worked on (idempotent; ordinary tabs are never touched).
 */
async function ensurePageErrorCounter(tabId: number, chromeApi?: ChromeToolsApi): Promise<void> {
  try {
    const status = await sendPageBridgeMessage<{ available?: boolean }>(
      tabId,
      { action: 'pageBridge.networkLog', payload: { limit: 1 } },
      chromeApi
    );
    if (status?.available === false) {
      await ensureNetworkHook(tabId, chromeApi);
    }
  } catch {
    // Best effort: the snapshot falls back to the isolated-world error count.
  }
}

export async function captureTabSnapshot(tabId: number, chromeApi?: ChromeToolsApi): Promise<PageStateSnapshot | null> {
  try {
    await ensurePageErrorCounter(tabId, chromeApi);
    return await sendPageBridgeMessage<PageStateSnapshot>(tabId, { action: 'pageBridge.snapshot' }, chromeApi);
  } catch {
    return null;
  }
}

export function stripDataUrlPrefix(dataUrl: string): { mediaType: string; data: string } {
  const match = /^data:([^;,]+);base64,(.*)$/is.exec(dataUrl.trim());
  if (match?.[1] && match[2] !== undefined) {
    return {
      mediaType: match[1].toLowerCase(),
      data: match[2].replace(/\s+/g, '')
    };
  }
  return {
    mediaType: 'image/jpeg',
    data: dataUrl.replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, '')
  };
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    let chunk = '';
    for (let j = 0; j < slice.length; j += 1) {
      chunk += String.fromCharCode(slice[j] ?? 0);
    }
    parts.push(chunk);
  }
  return btoa(parts.join(''));
}

// Gold edge: tabs the agent is working on. The edge lives in the page, so it is removed around screenshots and
// redrawn after a navigation (a new document starts without it). shortcut: only the run's target tab is marked,
// tabs the agent opens or switches to via tools are not; upgrade when the run card lists its tabs (design section C).
const goldEdgeTabs = new Set<number>();

async function sendGoldEdge(tabId: number, visible: boolean, chromeApi?: ChromeToolsApi): Promise<void> {
  try {
    await sendPageBridgeMessage(tabId, { action: 'pageBridge.goldEdge', payload: { visible } }, chromeApi);
  } catch {
    // Restricted pages, closed tabs and missing host access just go without the edge.
  }
}

const redrawGoldEdgeAfterLoad = (tabId: number, changeInfo: { status?: string }): void => {
  if (changeInfo.status === 'complete' && goldEdgeTabs.has(tabId)) {
    void sendGoldEdge(tabId, true);
  }
};

export async function setGoldEdge(tabId: number, on: boolean, chromeApi?: ChromeToolsApi): Promise<void> {
  const onUpdated = resolveChromeToolsApi(chromeApi)?.tabs?.onUpdated;
  if (on) {
    goldEdgeTabs.add(tabId);
    onUpdated?.addListener(redrawGoldEdgeAfterLoad);
  } else {
    if (!goldEdgeTabs.delete(tabId)) {
      return;
    }
    if (goldEdgeTabs.size === 0) {
      onUpdated?.removeListener(redrawGoldEdgeAfterLoad);
    }
  }
  await sendGoldEdge(tabId, on, chromeApi);
}

// Hides what WukongMind draws in the page around a capture: the target outline, when an action may still show one
// (any tab, the setting does not matter), is cleared and repainted first; the agent's pointer and the gold edge of a
// marked tab are hidden and redrawn after.
export async function withAgentMarksHidden<T>(
  tabId: number | undefined,
  chromeApi: ChromeToolsApi | undefined,
  capture: () => Promise<T> | undefined
): Promise<T | undefined> {
  if (tabId !== undefined && Date.now() - (lastOutlineAction.get(tabId) ?? Number.NEGATIVE_INFINITY) < OUTLINE_WINDOW_MS) {
    lastOutlineAction.delete(tabId);
    try {
      await sendPageBridgeMessage(tabId, { action: 'pageBridge.clearTargetOutline' }, chromeApi);
    } catch {
      // No content script (restricted page, closed tab): nothing was drawn there.
    }
  }
  if (tabId === undefined) {
    return capture();
  }
  const api = resolveChromeToolsApi(chromeApi);
  // Always asked: a service worker that restarted during the run no longer knows which tabs have the pointer.
  await sendAgentCursor(tabId, { visible: false }, api);
  if (goldEdgeTabs.has(tabId)) {
    await sendGoldEdge(tabId, false, chromeApi);
  }
  try {
    return await capture();
  } finally {
    if (goldEdgeTabs.has(tabId)) {
      await sendGoldEdge(tabId, true, chromeApi);
    }
    if (cursorTabs.has(tabId)) {
      await sendAgentCursor(tabId, { visible: true }, api);
    }
  }
}

export async function captureTabVisibleImage(tabId: number, chromeApi?: ChromeToolsApi): Promise<AgentImage | null> {
  const api = resolveChromeToolsApi(chromeApi);
  if (!api?.tabs?.get || !api.tabs.captureVisibleTab) {
    return null;
  }
  try {
    const tab = await api.tabs.get(tabId);
    if (!tab.active || isRestrictedBrowserUrl(tab.url)) {
      return null;
    }
    const dataUrl = await withAgentMarksHidden(tabId, api, () =>
      api.tabs?.captureVisibleTab?.(tab.windowId, { format: 'jpeg', quality: 80 })
    );
    if (typeof dataUrl !== 'string' || !dataUrl.trim()) {
      return null;
    }
    const parsed = stripDataUrlPrefix(dataUrl);
    return {
      mediaType: parsed.mediaType || 'image/jpeg',
      data: parsed.data
    };
  } catch {
    return null;
  }
}

export interface BeginTabLoadWaitOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** When true (e.g., reload_page), never short-circuit on a pre-existing tabs.get() 'complete' status. */
  readonly requireEvent?: boolean;
  /** When set (e.g., navigate), only allow tabs.get() short-circuit if the tab's URL already matches targetUrl. */
  readonly targetUrl?: string;
}

export interface TabLoadWaitResult {
  readonly timedOut: boolean;
  readonly removed: boolean;
  readonly elapsedMs: number;
}

export interface TabLoadWaiter {
  wait(): Promise<TabLoadWaitResult>;
  cancel(): void;
}

/**
 * Registers `tabs.onUpdated` and `tabs.onRemoved` listeners SYNCHRONOUSLY before a navigation or reload
 * begins so rapid `'complete'` transitions are never missed and stale pre-navigation `'complete'` states
 * cannot short-circuit `reload_page` or `navigate`.
 */
export function beginTabLoadWait(tabId: number, chromeApi?: ChromeToolsApi, options: BeginTabLoadWaitOptions = {}): TabLoadWaiter {
  const signal = options.signal;
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_NAV_TIMEOUT_MS);
  const requireEvent = options.requireEvent === true;
  const targetUrl = options.targetUrl;

  if (signal?.aborted) {
    throw createAbortError();
  }

  const api = resolveChromeToolsApi(chromeApi);
  const startedAt = Date.now();

  if (!api?.tabs?.onUpdated) {
    return {
      async wait() {
        if (signal?.aborted) {
          throw createAbortError();
        }
        return { timedOut: false, removed: false, elapsedMs: 0 };
      },
      cancel() {
        // No-op when onUpdated is unavailable.
      }
    };
  }

  const onUpdatedApi = api.tabs.onUpdated;
  const onRemovedApi = api.tabs.onRemoved;
  const deferred = Promise.withResolvers<{ timedOut: boolean; removed: boolean; aborted: boolean }>();
  let settled = false;
  let cleanedUp = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = (): void => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    onUpdatedApi.removeListener(onUpdated);
    onRemovedApi?.removeListener(onRemoved);
    signal?.removeEventListener('abort', onAbort);
  };

  const finish = (outcome: { timedOut: boolean; removed: boolean; aborted: boolean }): void => {
    if (settled) {
      return;
    }
    settled = true;
    cleanup();
    deferred.resolve(outcome);
  };

  const onUpdated = (updatedId: number, changeInfo: { status?: string }): void => {
    if (updatedId === tabId && changeInfo.status === 'complete') {
      finish({ timedOut: false, removed: false, aborted: false });
    }
  };

  const onRemoved = (removedId: number): void => {
    if (removedId === tabId) {
      finish({ timedOut: false, removed: true, aborted: false });
    }
  };

  const onAbort = (): void => {
    // Always resolve (never reject) deferred so aborting while tabs.update/reload is pending
    // never triggers an UnhandledPromiseRejection before wait() runs.
    finish({ timedOut: false, removed: false, aborted: true });
  };

  // Register synchronously BEFORE any async tabs.update / tabs.reload / tabs.get call.
  onUpdatedApi.addListener(onUpdated);
  onRemovedApi?.addListener(onRemoved);
  signal?.addEventListener('abort', onAbort, { once: true });

  return {
    cancel() {
      finish({ timedOut: false, removed: false, aborted: false });
    },
    async wait(): Promise<TabLoadWaitResult> {
      if (signal?.aborted) {
        cleanup();
        throw createAbortError();
      }
      if (!settled && timer === null) {
        timer = setTimeout(() => {
          finish({ timedOut: true, removed: false, aborted: false });
        }, timeoutMs);
      }

      try {
        if (!settled && !requireEvent && api.tabs?.get) {
          try {
            const current = await api.tabs.get(tabId);
            if (!settled && current.status === 'complete') {
              const currentUrl = current.url ?? current.pendingUrl ?? '';
              if (!targetUrl || currentUrl === targetUrl) {
                finish({ timedOut: false, removed: false, aborted: false });
              }
            }
          } catch {
            if (!settled) {
              finish({ timedOut: false, removed: true, aborted: false });
            }
          }
        }

        const outcome = await deferred.promise;
        if (outcome.aborted || signal?.aborted) {
          throw createAbortError();
        }
        return {
          timedOut: outcome.timedOut,
          removed: outcome.removed,
          elapsedMs: Math.max(0, Date.now() - startedAt)
        };
      } finally {
        cleanup();
      }
    }
  };
}

export async function waitForTabLoad(
  tabId: number,
  chromeApi?: ChromeToolsApi,
  timeoutMs: number = DEFAULT_NAV_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<TabLoadWaitResult> {
  const waiter = beginTabLoadWait(tabId, chromeApi, { timeoutMs, signal });
  return await waiter.wait();
}
