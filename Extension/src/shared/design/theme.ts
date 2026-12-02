// Pure shared theme and locale hydration helpers for all extension UI surfaces.
// Layer: shared (imports ONLY shared; ZERO DOM or chrome.* calls at import time; ZERO .then() chains).

import { getLocale, localizeDocument, resolveLocale, setLocale } from '../locales/i18n';
import { SYNC_STORAGE_KEYS, type SupportedLocale, type ThemePreference } from '../types/config';

export type LocaleCode = SupportedLocale;

export interface HydrateSurfaceOptions {
  readonly search?: string;
  readonly doc?: Document;
  readonly onLocaleChange?: (locale: LocaleCode) => void;
  readonly signal?: AbortSignal;
}

interface StorageChangeLike {
  readonly oldValue?: unknown;
  readonly newValue?: unknown;
}

interface ChromeStorageLike {
  readonly sync?: {
    readonly get?: (keys?: string | readonly string[]) => Promise<Record<string, unknown>>;
  };
  readonly onChanged?: {
    readonly addListener?: (listener: (changes: Record<string, StorageChangeLike>, areaName: string) => void) => void;
    readonly removeListener?: (listener: (changes: Record<string, StorageChangeLike>, areaName: string) => void) => void;
  };
}

function getChromeStorage(): ChromeStorageLike | undefined {
  try {
    return (globalThis as unknown as { chrome?: { storage?: ChromeStorageLike } }).chrome?.storage;
  } catch {
    return undefined;
  }
}

export function parseThemeParam(search: string): 'light' | 'dark' | null {
  if (typeof search !== 'string' || search.length === 0) {
    return null;
  }
  const params = new URLSearchParams(search);
  const raw = params.get('theme');
  if (raw === 'light' || raw === 'dark') {
    return raw;
  }
  return null;
}

export function normalizeStoredTheme(value: unknown): ThemePreference {
  if (value === 'light' || value === 'dark') {
    return value;
  }
  return 'system';
}

export function applyThemeToDocument(theme: ThemePreference, doc?: Document): void {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  const root = targetDoc?.documentElement;
  if (!root) {
    return;
  }
  if (theme === 'light' || theme === 'dark') {
    root.dataset.theme = theme;
  } else {
    delete root.dataset.theme;
  }
}

function isSupportedLocale(value: unknown): value is LocaleCode {
  return value === 'en' || value === 'zh-CN' || value === 'zh-TW';
}

function resolveAndApplyLocale(rawLocale: unknown, doc?: Document): LocaleCode {
  let resolved: LocaleCode;
  if (isSupportedLocale(rawLocale)) {
    setLocale(rawLocale);
    resolved = rawLocale;
  } else if (rawLocale === 'auto' || rawLocale === undefined) {
    setLocale('auto');
    resolved = getLocale();
  } else {
    // Explicitly stored corrupt/unknown locale values fall back cleanly via resolveLocale -> 'en'.
    resolved = resolveLocale(rawLocale);
    setLocale(resolved);
  }

  if (doc) {
    localizeDocument(doc, resolved);
  }
  return resolved;
}

function readGeneralRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function readDefaultSearch(): string {
  try {
    const search = globalThis.location?.search;
    return typeof search === 'string' ? search : '';
  } catch {
    return '';
  }
}

export async function hydrateSurfaceThemeAndLocale(options: HydrateSurfaceOptions = {}): Promise<() => void> {
  if (options.signal?.aborted) {
    return () => {};
  }

  const targetDoc = options.doc ?? (typeof document !== 'undefined' ? document : undefined);
  const search = options.search ?? readDefaultSearch();

  // 1. Synchronously lock explicit ?theme=light|dark before any async storage read.
  const queryTheme = parseThemeParam(search);
  if (queryTheme !== null) {
    applyThemeToDocument(queryTheme, targetDoc);
  }

  const applyGeneralConfig = (generalValue: unknown): void => {
    const general = readGeneralRecord(generalValue);
    if (queryTheme === null) {
      const rawTheme = general !== null && Object.hasOwn(general, 'theme') ? general.theme : undefined;
      applyThemeToDocument(normalizeStoredTheme(rawTheme), targetDoc);
    }
    const hasExplicitLocaleProp = general !== null && Object.hasOwn(general, 'locale');
    const resolvedLocale = resolveAndApplyLocale(hasExplicitLocaleProp ? general.locale : 'auto', targetDoc);
    options.onLocaleChange?.(resolvedLocale);
  };

  // 2. Hydrate persisted wk_sync_general from chrome.storage.sync if available.
  const storage = getChromeStorage();
  let hydrated = false;
  let fetchedGeneralValue: unknown;
  try {
    const syncArea = storage?.sync;
    if (syncArea && typeof syncArea.get === 'function') {
      const result = await syncArea.get(SYNC_STORAGE_KEYS.general);
      if (options.signal?.aborted) {
        return () => {};
      }
      fetchedGeneralValue =
        result && typeof result === 'object' && !Array.isArray(result) && Object.hasOwn(result, SYNC_STORAGE_KEYS.general)
          ? result[SYNC_STORAGE_KEYS.general]
          : undefined;
      hydrated = true;
    }
  } catch {
    if (options.signal?.aborted) {
      return () => {};
    }
    // Fall through to browser-locale default below.
  }

  if (options.signal?.aborted) {
    return () => {};
  }

  applyGeneralConfig(hydrated ? fetchedGeneralValue : undefined);

  if (options.signal?.aborted) {
    return () => {};
  }

  // 3. Subscribe to reactive wk_sync_general updates in chrome.storage.sync.
  let disposed = false;
  const onStorageChanged = (changes: Record<string, StorageChangeLike>, areaName: string): void => {
    if (disposed || options.signal?.aborted || areaName !== 'sync') {
      return;
    }
    if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.hasOwn(changes, SYNC_STORAGE_KEYS.general)) {
      return;
    }
    const change = changes[SYNC_STORAGE_KEYS.general];
    const newValue =
      change && typeof change === 'object' && !Array.isArray(change) && Object.hasOwn(change, 'newValue') ? change.newValue : undefined;
    applyGeneralConfig(newValue);
  };

  let listenerRegistered = false;
  try {
    const onChanged = storage?.onChanged;
    if (onChanged !== undefined && typeof onChanged.addListener === 'function' && typeof onChanged.removeListener === 'function') {
      onChanged.addListener(onStorageChanged);
      listenerRegistered = true;
    }
  } catch {
    // Ignore invalidated MV3 extension context errors.
  }

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    options.signal?.removeEventListener('abort', dispose);
    if (listenerRegistered) {
      listenerRegistered = false;
      try {
        storage?.onChanged?.removeListener?.(onStorageChanged);
      } catch {
        // Ignore invalidated MV3 extension context errors.
      }
    }
  };

  if (listenerRegistered && options.signal) {
    if (options.signal.aborted) {
      dispose();
    } else {
      options.signal.addEventListener('abort', dispose, { once: true });
    }
  }

  return dispose;
}
