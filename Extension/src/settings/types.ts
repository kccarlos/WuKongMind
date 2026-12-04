// Internal types, messaging wrapper, validation helpers, and section contracts for Settings.
// Layer: settings (imports ONLY settings, services, shared; zero background/sidepanel imports; zero .then() chains).

import type { MessageAction, ModelInfo, ProviderId, PublicConfigSnapshot, ResponseEnvelope, ScriptImportPreview } from '@/shared/types';
import type { ChromePermissionsLike } from '@/shared/permissions';
import type { MessageKey } from '@/shared/locales/en';

export type SettingsSectionId =
  | 'models'
  | 'providers'
  | 'safety'
  | 'scripts'
  | 'voice'
  | 'sites'
  | 'audit'
  | 'sync-export'
  | 'appearance'
  | 'developer';

export interface SettingsSectionSpec {
  readonly id: SettingsSectionId;
  readonly navKey: MessageKey;
}

// DOM order MUST place Models BEFORE Providers so first provider/model label matches Agent role controls.
export const SETTINGS_SECTIONS: readonly SettingsSectionSpec[] = Object.freeze([
  { id: 'models', navKey: 'settings.section.models' },
  { id: 'providers', navKey: 'settings.section.providers' },
  { id: 'safety', navKey: 'settings.section.safety' },
  { id: 'scripts', navKey: 'settings.section.scripts' },
  { id: 'voice', navKey: 'settings.section.voice' },
  { id: 'sites', navKey: 'settings.section.sites' },
  { id: 'audit', navKey: 'settings.section.audit' },
  { id: 'sync-export', navKey: 'settings.section.syncExport' },
  { id: 'appearance', navKey: 'settings.section.appearance' },
  { id: 'developer', navKey: 'settings.section.developer' }
]);

export interface PermissionsChangeEventLike {
  addListener(callback: (permissions: chrome.permissions.Permissions) => void): void;
  removeListener(callback: (permissions: chrome.permissions.Permissions) => void): void;
}

export interface SettingsChromeApi {
  readonly runtime?: {
    readonly id?: string;
    readonly sendMessage?: (message: unknown) => Promise<unknown>;
    readonly getURL?: (path: string) => string;
  };
  readonly permissions?: ChromePermissionsLike & {
    readonly onAdded?: PermissionsChangeEventLike;
    readonly onRemoved?: PermissionsChangeEventLike;
  };
  readonly storage?: {
    readonly sync?: {
      readonly get?: (keys?: string | readonly string[]) => Promise<Record<string, unknown>>;
    };
    readonly local?: {
      readonly get?: (keys?: string | readonly string[]) => Promise<Record<string, unknown>>;
    };
    readonly onChanged?: {
      readonly addListener?: (
        listener: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void
      ) => void;
      readonly removeListener?: (
        listener: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void
      ) => void;
    };
  };
}

export interface SettingsSectionHandle {
  readonly id: SettingsSectionId;
  readonly element: HTMLElement;
  hydrate(config: PublicConfigSnapshot): void | Promise<void>;
  updateLabels(): void;
  dispose?(): void;
}

export interface SettingsContext {
  readonly doc: Document;
  readonly chromeApi: SettingsChromeApi | undefined;
  readonly getConfig: () => PublicConfigSnapshot;
  readonly setConfig: (next: PublicConfigSnapshot) => void;
  readonly sendMessage: <T = unknown>(action: MessageAction, payload?: unknown) => Promise<ResponseEnvelope<T>>;
  readonly reloadAll: () => Promise<void>;
  readonly saveAllSettings: () => Promise<boolean>;
  readonly openScriptReview: (preview: ScriptImportPreview, onApproved: (enable: boolean) => Promise<void>) => void;
  readonly showUndoToast: (message: string, onUndo: () => Promise<void> | void) => void;
  readonly announceStatus: (message: string) => void;
  readonly announceAlert: (message: string) => void;
  readonly notifyModelsDiscovered: (providerId: ProviderId, models: readonly ModelInfo[]) => void;
  readonly getDiscoveredModels: (providerId: ProviderId) => readonly ModelInfo[];
  readonly notifyFavoritesChanged: () => void;
  /** Providers the model pickers may offer: added (or built-in AI available) and not failing their check. */
  readonly getUsableProviders: () => readonly ProviderId[];
  readonly notifyProvidersChanged: () => void;
  /** Goes to Providers; with an id, selects it and focuses its key or server field. */
  readonly openProvider: (providerId: ProviderId | null) => void;
  readonly onLocaleUpdatedLocally: () => void;
}

export function getSettingsChrome(override?: SettingsChromeApi): SettingsChromeApi | undefined {
  if (override) {
    return override;
  }
  try {
    return (globalThis as unknown as { chrome?: SettingsChromeApi }).chrome;
  } catch {
    return undefined;
  }
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function readOwnProp(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return undefined;
  }
  return Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
}

export async function sendSettingsMessage<T = unknown>(
  action: MessageAction,
  payload: unknown,
  chromeApi?: SettingsChromeApi
): Promise<ResponseEnvelope<T>> {
  const api = getSettingsChrome(chromeApi);
  let runtime: SettingsChromeApi['runtime'];
  try {
    runtime = api?.runtime;
  } catch {
    return { success: false, error: 'Extension runtime is unavailable.' };
  }
  if (!runtime || typeof runtime.sendMessage !== 'function') {
    return { success: false, error: 'Extension runtime messaging is unavailable.' };
  }
  try {
    const raw = await runtime.sendMessage(payload === undefined ? { action } : { action, payload });
    if (isPlainRecord(raw) && readOwnProp(raw, 'success') === true) {
      return { success: true, data: readOwnProp(raw, 'data') as T };
    }
    if (isPlainRecord(raw) && readOwnProp(raw, 'success') === false) {
      const errorText = typeof readOwnProp(raw, 'error') === 'string' ? String(readOwnProp(raw, 'error')) : 'Request failed.';
      const code = typeof readOwnProp(raw, 'code') === 'string' ? String(readOwnProp(raw, 'code')) : undefined;
      return code ? { success: false, error: errorText, code } : { success: false, error: errorText };
    }
    return { success: false, error: 'Unexpected response from extension background.' };
  } catch (error: unknown) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export interface BaseUrlValidationResult {
  readonly valid: boolean;
  readonly normalized: string;
}

/**
 * Validates optional HTTP/HTTPS provider Base URL.
 * Blank string is valid (means use provider default).
 * Rejects non-HTTP(S) schemes (javascript:, ftp:, file:, ws:, data:), whitespace inside URL,
 * missing/empty hostnames, and malformed URLs.
 */
export function validateHttpBaseUrl(raw: string): BaseUrlValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true, normalized: '' };
  }
  if (/\s/.test(trimmed)) {
    return { valid: false, normalized: '' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, normalized: '' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, normalized: '' };
  }
  const hostname = parsed.hostname.trim();
  if (!hostname || /\s/.test(hostname)) {
    return { valid: false, normalized: '' };
  }
  return { valid: true, normalized: trimmed };
}

export function validateHttpsUserscriptUrl(raw: string): { readonly valid: boolean; readonly url: string } {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    return { valid: false, url: '' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, url: '' };
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    return { valid: false, url: '' };
  }
  return { valid: true, url: parsed.toString() };
}

export function clampInteger(raw: string | number, min: number, max: number, fallback: number): number {
  if (typeof raw === 'string' && raw.trim().length === 0) {
    return fallback;
  }
  const num = typeof raw === 'number' ? raw : Number(raw.trim());
  if (!Number.isFinite(num)) {
    return fallback;
  }
  const rounded = Math.round(num);
  return Math.min(max, Math.max(min, rounded));
}

export function triggerTextDownload(doc: Document, filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const urlApi = globalThis.URL;
  if (!urlApi || typeof urlApi.createObjectURL !== 'function') {
    return;
  }
  const href = urlApi.createObjectURL(blob);
  const anchor = doc.createElement('a');
  anchor.href = href;
  anchor.download = filename;
  anchor.style.display = 'none';
  doc.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    if (typeof urlApi.revokeObjectURL === 'function') {
      setTimeout(() => {
        try {
          urlApi.revokeObjectURL(href);
        } catch {
          // Ignore revoke failures in synthetic environments.
        }
      }, 0);
    }
  }
}

export function triggerJsonDownload(doc: Document, filename: string, payload: unknown): void {
  const json = `${JSON.stringify(payload, null, 2)}\n`;
  triggerTextDownload(doc, filename, json, 'application/json');
}

export function getExtensionId(chromeApi?: SettingsChromeApi): string {
  try {
    const id = getSettingsChrome(chromeApi)?.runtime?.id;
    return typeof id === 'string' ? id : '';
  } catch {
    return '';
  }
}

export function copyTextToClipboard(text: string): Promise<boolean> {
  return (async () => {
    try {
      const clipboard = globalThis.navigator?.clipboard;
      if (clipboard && typeof clipboard.writeText === 'function') {
        await clipboard.writeText(text);
        return true;
      }
    } catch {
      // Clipboard API may be blocked in headless/unfocused contexts.
    }
    return false;
  })();
}
