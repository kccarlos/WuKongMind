// Typed MV3 messaging helper and target tabId resolution for Side Panel.
// Layer: sidepanel (zero background imports, zero .then() chains).

import type { MessageAction, ResponseEnvelope } from '@/shared/types';

export interface SidePanelChromeRuntimeLike {
  readonly id?: string;
  readonly getURL?: (path: string) => string;
  readonly sendMessage?: (message: unknown) => Promise<unknown>;
  readonly onMessage?: {
    addListener: (listener: (message: unknown, sender: unknown, sendResponse: (response?: unknown) => void) => boolean | undefined) => void;
    removeListener: (
      listener: (message: unknown, sender: unknown, sendResponse: (response?: unknown) => void) => boolean | undefined
    ) => void;
  };
}

export interface SidePanelChromeTabsLike {
  readonly query?: (queryInfo: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>;
  readonly create?: (createProperties: chrome.tabs.CreateProperties) => Promise<chrome.tabs.Tab>;
  readonly update?: (tabId: number, updateProperties: chrome.tabs.UpdateProperties) => Promise<chrome.tabs.Tab | undefined>;
  readonly onActivated?: typeof chrome.tabs.onActivated;
  readonly onUpdated?: typeof chrome.tabs.onUpdated;
}

export interface SidePanelChromeApiLike {
  readonly runtime?: SidePanelChromeRuntimeLike;
  readonly tabs?: SidePanelChromeTabsLike;
  readonly windows?: { update?: (windowId: number, updateInfo: chrome.windows.UpdateInfo) => Promise<unknown> };
  readonly permissions?: {
    contains: (permissions: chrome.permissions.Permissions) => Promise<boolean>;
    request: (permissions: chrome.permissions.Permissions) => Promise<boolean>;
    remove: (permissions: chrome.permissions.Permissions) => Promise<boolean>;
  };
}

export function getSidePanelChrome(override?: SidePanelChromeApiLike): SidePanelChromeApiLike | undefined {
  if (override) {
    return override;
  }
  try {
    return (globalThis as unknown as { chrome?: SidePanelChromeApiLike }).chrome;
  } catch {
    return undefined;
  }
}

/**
 * Parses a strictly positive integer `?tabId=<n>` query parameter.
 * Rejects non-numeric, zero, negative, floating-point, or non-safe integer values.
 */
export function parseTargetTabId(search: string): number | undefined {
  if (typeof search !== 'string' || search.length === 0) {
    return undefined;
  }
  const params = new URLSearchParams(search);
  const raw = params.get('tabId')?.trim() ?? '';
  if (!/^[1-9]\d*$/.test(raw)) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return undefined;
  }
  return parsed;
}

export function getExtensionId(chromeApi?: SidePanelChromeApiLike): string {
  try {
    const api = getSidePanelChrome(chromeApi);
    return typeof api?.runtime?.id === 'string' ? api.runtime.id : '';
  } catch {
    return '';
  }
}

export async function resolveEffectiveTabId(explicitTabId?: number, chromeApi?: SidePanelChromeApiLike): Promise<number | undefined> {
  if (typeof explicitTabId === 'number' && Number.isSafeInteger(explicitTabId) && explicitTabId > 0) {
    return explicitTabId;
  }
  try {
    const api = getSidePanelChrome(chromeApi);
    if (typeof api?.tabs?.query !== 'function') {
      return undefined;
    }
    const tabs = await api.tabs.query({ active: true, currentWindow: true });
    const id = tabs[0]?.id;
    return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

function readOwnProp(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return undefined;
  }
  return Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
}

export async function sendSidePanelMessage<T = unknown>(
  action: MessageAction,
  payload?: unknown,
  chromeApi?: SidePanelChromeApiLike
): Promise<ResponseEnvelope<T>> {
  try {
    const api = getSidePanelChrome(chromeApi);
    const sendFn = api?.runtime?.sendMessage;
    if (typeof sendFn !== 'function') {
      return { success: false, error: 'Extension runtime messaging is unavailable.', code: 'RUNTIME_UNAVAILABLE' };
    }
    const raw = await sendFn(payload === undefined ? { action } : { action, payload });
    const success = readOwnProp(raw, 'success');
    if (success === true) {
      return { success: true, data: readOwnProp(raw, 'data') as T };
    }
    if (success === false) {
      const error = readOwnProp(raw, 'error');
      const code = readOwnProp(raw, 'code');
      return {
        success: false,
        error: typeof error === 'string' && error.trim().length > 0 ? error : 'Request failed.',
        ...(typeof code === 'string' ? { code } : {})
      };
    }
    return { success: false, error: 'Unexpected response from background service worker.', code: 'INVALID_RESPONSE' };
  } catch (error: unknown) {
    const message = error instanceof Error && error.message.trim().length > 0 ? error.message.trim() : 'Background communication failed.';
    return { success: false, error: message, code: 'RUNTIME_ERROR' };
  }
}
