import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initOnboarding } from '@/onboarding/onboarding';
import { initMicPermission } from '@/permissions/mic-permission';
import { applyThemeToDocument, hydrateSurfaceThemeAndLocale, normalizeStoredTheme, parseThemeParam } from '@/shared/design/theme';
import { en } from '@/shared/locales/en';
import { getLocale, LOCALES, localizeDocument, resolveLocale, setLocale } from '@/shared/locales/i18n';
import { zhCN } from '@/shared/locales/zh-CN';
import { zhTW } from '@/shared/locales/zh-TW';

const EXTENSION_ROOT = resolve(import.meta.dirname, '..', '..');
const ONBOARDING_HTML = readFileSync(resolve(EXTENSION_ROOT, 'src', 'onboarding', 'onboarding.html'), 'utf8');
const MIC_PERMISSION_HTML = readFileSync(resolve(EXTENSION_ROOT, 'src', 'permissions', 'mic-permission.html'), 'utf8');
const TOKENS_CSS = readFileSync(resolve(EXTENSION_ROOT, 'src', 'shared', 'design', 'tokens.css'), 'utf8');
const BASE_CSS = readFileSync(resolve(EXTENSION_ROOT, 'src', 'shared', 'design', 'base.css'), 'utf8');
const ONBOARDING_CSS = readFileSync(resolve(EXTENSION_ROOT, 'src', 'onboarding', 'onboarding.css'), 'utf8');

type StorageListener = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void;

function createMockChromeStorage(initialSync: Record<string, unknown> = {}, initialLocal: Record<string, unknown> = {}) {
  const syncStore: Record<string, unknown> = { ...initialSync };
  const localStore: Record<string, unknown> = { ...initialLocal };
  const listeners = new Set<StorageListener>();

  const emitChange = (areaName: 'sync' | 'local', key: string, oldValue: unknown, newValue: unknown): void => {
    for (const listener of [...listeners]) {
      listener({ [key]: { oldValue, newValue } }, areaName);
    }
  };

  const storage = {
    sync: {
      get: vi.fn(async (keys?: string | readonly string[]) => {
        if (typeof keys === 'string') {
          return Object.hasOwn(syncStore, keys) ? { [keys]: syncStore[keys] } : {};
        }
        return { ...syncStore };
      }),
      set: vi.fn(async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) {
          const prev = syncStore[k];
          syncStore[k] = v;
          emitChange('sync', k, prev, v);
        }
      })
    },
    local: {
      get: vi.fn(async (keys?: string | readonly string[]) => {
        if (typeof keys === 'string') {
          return Object.hasOwn(localStore, keys) ? { [keys]: localStore[keys] } : {};
        }
        return { ...localStore };
      }),
      set: vi.fn(async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) {
          const prev = localStore[k];
          localStore[k] = v;
          emitChange('local', k, prev, v);
        }
      })
    },
    onChanged: {
      addListener: vi.fn((listener: StorageListener) => {
        listeners.add(listener);
      }),
      removeListener: vi.fn((listener: StorageListener) => {
        listeners.delete(listener);
      })
    }
  };

  return { storage, syncStore, localStore, listeners, emitChange };
}

function createDocFromHtml(html: string): { win: Window; doc: Document } {
  const win = new Window();
  win.document.write(html);
  return { win, doc: win.document as unknown as Document };
}

afterEach(() => {
  setLocale('auto');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('M6a shared/design/theme.ts — theme & locale hydration', () => {
  it('parses only exact light/dark ?theme= values and rejects unknown or XSS payloads', () => {
    expect(parseThemeParam('?theme=light')).toBe('light');
    expect(parseThemeParam('?foo=1&theme=dark')).toBe('dark');
    expect(parseThemeParam('')).toBeNull();
    expect(parseThemeParam('?theme=')).toBeNull();
    expect(parseThemeParam('?theme=system')).toBeNull();
    expect(parseThemeParam('?theme=neon-invalid')).toBeNull();
    expect(parseThemeParam('?theme=<img src=x onerror=alert(1)>')).toBeNull();
    expect(parseThemeParam('?theme=DARK')).toBeNull();

    expect(normalizeStoredTheme('light')).toBe('light');
    expect(normalizeStoredTheme('dark')).toBe('dark');
    expect(normalizeStoredTheme('system')).toBe('system');
    expect(normalizeStoredTheme('neon-invalid')).toBe('system');
    expect(normalizeStoredTheme(null)).toBe('system');
    expect(normalizeStoredTheme(42)).toBe('system');
    expect(normalizeStoredTheme({})).toBe('system');
  });

  it('applies light/dark and deletes data-theme for system', () => {
    const { win, doc } = createDocFromHtml(ONBOARDING_HTML);
    applyThemeToDocument('dark', doc);
    expect(doc.documentElement.dataset.theme).toBe('dark');

    applyThemeToDocument('light', doc);
    expect(doc.documentElement.dataset.theme).toBe('light');

    applyThemeToDocument('system', doc);
    expect(doc.documentElement.dataset.theme).toBeUndefined();
    void win.close();
  });

  it('hydrates persisted theme & locale, respects ?theme= precedence, reacts to storage.onChanged, and disposes cleanly', async () => {
    const { win, doc } = createDocFromHtml(ONBOARDING_HTML);
    const mock = createMockChromeStorage({
      wk_sync_general: { theme: 'dark', locale: 'zh-TW' }
    });
    vi.stubGlobal('chrome', {
      storage: mock.storage,
      i18n: { getUILanguage: () => 'en-US' }
    });

    const seenLocales: string[] = [];
    const dispose = await hydrateSurfaceThemeAndLocale({
      search: '',
      doc,
      onLocaleChange: locale => seenLocales.push(locale)
    });

    expect(doc.documentElement.dataset.theme).toBe('dark');
    expect(doc.documentElement.lang).toBe('zh-TW');
    expect(doc.querySelector('h1')?.textContent).toBe('歡迎使用 WukongMind');
    expect(seenLocales).toEqual(['zh-TW']);

    // Reactive storage.onChanged updates both theme ('system' unsets data-theme) and locale.
    mock.emitChange('sync', 'wk_sync_general', { theme: 'dark', locale: 'zh-TW' }, { theme: 'system', locale: 'zh-CN' });
    expect(doc.documentElement.dataset.theme).toBeUndefined();
    expect(doc.documentElement.lang).toBe('zh-CN');
    expect(doc.querySelector('h1')?.textContent).toBe('欢迎使用 WukongMind');
    expect(seenLocales).toEqual(['zh-TW', 'zh-CN']);

    // Dispose unsubscribes from storage.onChanged.
    dispose();
    expect(mock.listeners.size).toBe(0);
    mock.emitChange('sync', 'wk_sync_general', { theme: 'system', locale: 'zh-CN' }, { theme: 'dark', locale: 'en' });
    expect(doc.documentElement.lang).toBe('zh-CN');

    // Explicit ?theme=light takes precedence over persisted dark theme and subsequent changes.
    const disposeLocked = await hydrateSurfaceThemeAndLocale({
      search: '?theme=light',
      doc
    });
    expect(doc.documentElement.dataset.theme).toBe('light');
    mock.emitChange('sync', 'wk_sync_general', { theme: 'dark', locale: 'en' }, { theme: 'dark', locale: 'zh-TW' });
    expect(doc.documentElement.dataset.theme).toBe('light');
    expect(doc.documentElement.lang).toBe('zh-TW');
    disposeLocked();

    void win.close();
  });

  it('falls back cleanly to en on corrupt or unknown stored locale values', async () => {
    const corruptValues: unknown[] = ['', 'xx-ZZ', null, 12345, { bad: 'obj' }];

    for (const corrupt of corruptValues) {
      expect(resolveLocale(corrupt)).toBe('en');

      const { win, doc } = createDocFromHtml(ONBOARDING_HTML);
      const mock = createMockChromeStorage({
        wk_sync_general: { theme: 'system', locale: corrupt }
      });
      vi.stubGlobal('chrome', {
        storage: mock.storage,
        i18n: { getUILanguage: () => 'zh-CN' }
      });

      const dispose = await hydrateSurfaceThemeAndLocale({ search: '', doc });
      expect(doc.documentElement.lang).toBe('en');
      expect(doc.querySelector('h1')?.textContent).toBe('Welcome to WukongMind');
      dispose();
      void win.close();
    }
  });

  it('ignores prototype-inherited theme/locale and wk_sync_general properties via Object.hasOwn', async () => {
    const inheritedGeneral = Object.create({ theme: 'dark', locale: 'zh-TW' }) as Record<string, unknown>;
    const mock1 = createMockChromeStorage({ wk_sync_general: inheritedGeneral });
    vi.stubGlobal('chrome', {
      storage: mock1.storage,
      i18n: { getUILanguage: () => 'en-US' }
    });

    const first = createDocFromHtml(ONBOARDING_HTML);
    const dispose1 = await hydrateSurfaceThemeAndLocale({ search: '', doc: first.doc });
    expect(first.doc.documentElement.dataset.theme).toBeUndefined();
    expect(first.doc.documentElement.lang).toBe('en');
    dispose1();
    void first.win.close();

    // Also guard when storage.sync.get returns an object with wk_sync_general only on its prototype.
    const inheritedResult = Object.create({
      wk_sync_general: { theme: 'dark', locale: 'zh-TW' }
    }) as Record<string, unknown>;
    vi.stubGlobal('chrome', {
      storage: {
        sync: {
          get: vi.fn(async () => inheritedResult)
        }
      },
      i18n: { getUILanguage: () => 'en-US' }
    });

    const second = createDocFromHtml(ONBOARDING_HTML);
    const dispose2 = await hydrateSurfaceThemeAndLocale({ search: '', doc: second.doc });
    expect(second.doc.documentElement.dataset.theme).toBeUndefined();
    expect(second.doc.documentElement.lang).toBe('en');
    dispose2();
    void second.win.close();
  });

  it('handles globalThis.location === null and throwing location.search getters safely', async () => {
    const mock = createMockChromeStorage({
      wk_sync_general: { theme: 'dark', locale: 'zh-CN' }
    });
    vi.stubGlobal('chrome', {
      storage: mock.storage,
      i18n: { getUILanguage: () => 'en-US' }
    });

    // Case 1: globalThis.location === null
    vi.stubGlobal('location', null);
    const first = createDocFromHtml(ONBOARDING_HTML);
    const dispose1 = await hydrateSurfaceThemeAndLocale({ doc: first.doc });
    expect(first.doc.documentElement.dataset.theme).toBe('dark');
    expect(first.doc.documentElement.lang).toBe('zh-CN');
    dispose1();
    void first.win.close();

    // Case 2: globalThis.location.search getter throws
    vi.stubGlobal('location', {
      get search(): string {
        throw new Error('SecurityError');
      }
    });
    const second = createDocFromHtml(ONBOARDING_HTML);
    const dispose2 = await hydrateSurfaceThemeAndLocale({ doc: second.doc });
    expect(second.doc.documentElement.dataset.theme).toBe('dark');
    expect(second.doc.documentElement.lang).toBe('zh-CN');
    dispose2();
    void second.win.close();
  });
});

describe('M6a Onboarding — Terms v1 gate, synchronous Side Panel opener, localization & mascot contract', () => {
  it('enforces mascot <= 1 with >= 40x40 dimensions and inline mark without data-mascot', () => {
    const { win, doc } = createDocFromHtml(ONBOARDING_HTML);
    const brandMatches = doc.querySelectorAll('img[src*="brand/"], [data-mascot]');
    expect(brandMatches.length).toBe(1);
    const mascot = brandMatches[0] as HTMLImageElement;
    expect(Number(mascot.getAttribute('width'))).toBeGreaterThanOrEqual(40);
    expect(Number(mascot.getAttribute('height'))).toBeGreaterThanOrEqual(40);
    const inlineSvg = doc.querySelector('svg.wk-onboarding-mark');
    expect(inlineSvg).not.toBeNull();
    expect(inlineSvg?.hasAttribute('data-mascot')).toBe(false);
    void win.close();
  });

  it('gates open-sidepanel-btn behind Terms v1, persists acceptance, and survives reload', async () => {
    const mock = createMockChromeStorage({
      wk_sync_general: { locale: 'en', theme: 'light', termsVersionAccepted: 0 }
    });
    vi.stubGlobal('chrome', {
      storage: mock.storage,
      i18n: { getUILanguage: () => 'en-US' }
    });

    let storedVersion = 0;
    let onboardingCompleted = false;
    const sendMessage = vi.fn(async (msg: unknown) => {
      const m = msg as { action?: string; payload?: { general?: { termsVersionAccepted?: number }; onboardingCompleted?: boolean } };
      if (m.action === 'getConfig') {
        return { success: true, data: { general: { termsVersionAccepted: storedVersion } } };
      }
      if (m.action === 'updateSyncConfig') {
        storedVersion = m.payload?.general?.termsVersionAccepted ?? storedVersion;
        return { success: true, data: { general: { termsVersionAccepted: storedVersion } } };
      }
      if (m.action === 'updateFlags') {
        onboardingCompleted = m.payload?.onboardingCompleted ?? onboardingCompleted;
        return { success: true, data: { flags: { onboardingCompleted } } };
      }
      return { success: false };
    });

    // First load: termsVersionAccepted = 0 -> terms-accept-btn enabled, open-sidepanel-btn disabled.
    const first = createDocFromHtml(ONBOARDING_HTML);
    const ctrl1 = initOnboarding(first.doc, {
      sendMessage,
      getCurrentWindowId: async () => 77
    });
    await ctrl1.ready;

    const acceptBtn1 = first.doc.querySelector<HTMLButtonElement>('[data-testid="terms-accept-btn"]');
    const openBtn1 = first.doc.querySelector<HTMLButtonElement>('[data-testid="open-sidepanel-btn"]');
    expect(acceptBtn1?.disabled).toBe(false);
    expect(openBtn1?.disabled).toBe(true);
    ctrl1.destroy();
    void first.win.close();

    // Simulated reload before acceptance: open-sidepanel-btn stays disabled.
    const reloadBefore = createDocFromHtml(ONBOARDING_HTML);
    const ctrl2 = initOnboarding(reloadBefore.doc, {
      sendMessage,
      getCurrentWindowId: async () => 77
    });
    await ctrl2.ready;
    expect(reloadBefore.doc.querySelector<HTMLButtonElement>('[data-testid="open-sidepanel-btn"]')?.disabled).toBe(true);

    // Click terms-accept-btn -> persists termsVersionAccepted: 1 & onboardingCompleted: true, unlocks open-sidepanel-btn.
    const accepted = await ctrl2.acceptTerms();
    expect(accepted).toBe(true);
    expect(storedVersion).toBe(1);
    expect(onboardingCompleted).toBe(true);
    expect(reloadBefore.doc.querySelector<HTMLButtonElement>('[data-testid="open-sidepanel-btn"]')?.disabled).toBe(false);
    expect(reloadBefore.doc.getElementById('onboarding-status')?.hidden).toBe(false);
    ctrl2.destroy();
    void reloadBefore.win.close();

    // Simulated reload after acceptance: open-sidepanel-btn hydrates unlocked.
    const reloadAfter = createDocFromHtml(ONBOARDING_HTML);
    const ctrl3 = initOnboarding(reloadAfter.doc, {
      sendMessage,
      getCurrentWindowId: async () => 77
    });
    await ctrl3.ready;
    expect(reloadAfter.doc.querySelector<HTMLButtonElement>('[data-testid="open-sidepanel-btn"]')?.disabled).toBe(false);
    ctrl3.destroy();
    void reloadAfter.win.close();
  });

  it('calls chrome.sidePanel.open synchronously on user click with pre-cached windowId and handles rejections gracefully', async () => {
    const mock = createMockChromeStorage({
      wk_sync_general: { locale: 'en', theme: 'system', termsVersionAccepted: 1 }
    });
    vi.stubGlobal('chrome', {
      storage: mock.storage,
      i18n: { getUILanguage: () => 'en-US' }
    });

    const events: string[] = [];
    const openSidePanel = vi.fn((opts: { readonly windowId: number }) => {
      events.push(`open:${opts.windowId}`);
      return Promise.resolve();
    });

    const { win, doc } = createDocFromHtml(ONBOARDING_HTML);
    const ctrl = initOnboarding(doc, {
      sendMessage: async () => ({ success: true, data: { general: { termsVersionAccepted: 1 } } }),
      getCurrentWindowId: async () => 42,
      openSidePanel
    });
    await ctrl.ready;

    const openBtn = doc.querySelector<HTMLButtonElement>('[data-testid="open-sidepanel-btn"]');
    expect(openBtn?.disabled).toBe(false);

    // Trigger click and verify openSidePanel ran synchronously BEFORE any microtask!
    openBtn?.click();
    events.push('after-sync-click');
    expect(events).toEqual(['open:42', 'after-sync-click']);

    // Verify rejection is caught cleanly and shows inline status error without unhandled rejection.
    openSidePanel.mockImplementationOnce(() => Promise.reject(new Error('No active browser window')));
    const result = await ctrl.openSidePanel();
    expect(result).toBe(false);
    const statusEl = doc.getElementById('onboarding-status');
    expect(statusEl?.hidden).toBe(false);
    expect(statusEl?.dataset.tone).toBe('error');
    expect(statusEl?.textContent).toContain('Side Panel');

    ctrl.destroy();
    void win.close();
  });

  it('renders exact trilingual headings across en, zh-CN, and zh-TW', async () => {
    const expected: ReadonlyArray<readonly ['en' | 'zh-CN' | 'zh-TW', string]> = [
      ['en', 'Welcome to WukongMind'],
      ['zh-CN', '欢迎使用 WukongMind'],
      ['zh-TW', '歡迎使用 WukongMind']
    ];

    for (const [locale, heading] of expected) {
      const mock = createMockChromeStorage({
        wk_sync_general: { locale, theme: 'system', termsVersionAccepted: 0 }
      });
      vi.stubGlobal('chrome', {
        storage: mock.storage,
        i18n: { getUILanguage: () => 'en-US' }
      });

      const { win, doc } = createDocFromHtml(ONBOARDING_HTML);
      const ctrl = initOnboarding(doc, {
        sendMessage: async () => ({ success: true, data: { general: { termsVersionAccepted: 0 } } }),
        getCurrentWindowId: async () => 1
      });
      await ctrl.ready;

      expect(doc.documentElement.lang).toBe(locale);
      expect(doc.querySelector('h1')?.textContent).toBe(heading);

      ctrl.destroy();
      void win.close();
    }
  });

  it('never lets stale hydrate() clobber completed or mid-flight acceptTerms() state', async () => {
    const mock = createMockChromeStorage({
      wk_sync_general: { locale: 'en', theme: 'light', termsVersionAccepted: 0 }
    });
    vi.stubGlobal('chrome', {
      storage: mock.storage,
      i18n: { getUILanguage: () => 'en-US' }
    });

    // Case A: Post-accept stale getConfig resolution
    const deferredGetConfigA = Promise.withResolvers<{ success: boolean; data: { general: { termsVersionAccepted: number } } }>();
    const openSidePanelA = vi.fn(async () => {});
    const sendMessageA = vi.fn(async (msg: unknown) => {
      const m = msg as { action?: string };
      if (m.action === 'getConfig') {
        return deferredGetConfigA.promise;
      }
      return { success: true, data: {} };
    });

    const first = createDocFromHtml(ONBOARDING_HTML);
    const ctrlA = initOnboarding(first.doc, {
      sendMessage: sendMessageA,
      getCurrentWindowId: async () => 55,
      openSidePanel: openSidePanelA
    });

    const acceptBtnA = first.doc.querySelector<HTMLButtonElement>('[data-testid="terms-accept-btn"]');
    const openBtnA = first.doc.querySelector<HTMLButtonElement>('[data-testid="open-sidepanel-btn"]');
    expect(acceptBtnA?.disabled).toBe(false);
    expect(openBtnA?.disabled).toBe(true);

    // Accept terms while hydrate()'s getConfig is still pending.
    const acceptedA = await ctrlA.acceptTerms();
    expect(acceptedA).toBe(true);
    expect(acceptBtnA?.disabled).toBe(true);
    expect(openBtnA?.disabled).toBe(false);

    // Resolve stale getConfig with pre-click version = 0; state must NOT revert.
    deferredGetConfigA.resolve({ success: true, data: { general: { termsVersionAccepted: 0 } } });
    await ctrlA.ready;

    expect(acceptBtnA?.disabled).toBe(true);
    expect(openBtnA?.disabled).toBe(false);
    const openedA = await ctrlA.openSidePanel();
    expect(openedA).toBe(true);
    expect(openSidePanelA).toHaveBeenCalledWith({ windowId: 55 });
    ctrlA.destroy();
    void first.win.close();

    // Case B: Mid-flight acceptTerms() (accepting === true) when stale hydrate() resolves
    const deferredGetConfigB = Promise.withResolvers<{ success: boolean; data: { general: { termsVersionAccepted: number } } }>();
    const deferredUpdateSyncB = Promise.withResolvers<{ success: boolean; data: Record<string, unknown> }>();
    const sendMessageB = vi.fn(async (msg: unknown) => {
      const m = msg as { action?: string };
      if (m.action === 'getConfig') {
        return deferredGetConfigB.promise;
      }
      if (m.action === 'updateSyncConfig') {
        return deferredUpdateSyncB.promise;
      }
      return { success: true, data: {} };
    });

    const second = createDocFromHtml(ONBOARDING_HTML);
    const ctrlB = initOnboarding(second.doc, {
      sendMessage: sendMessageB,
      getCurrentWindowId: async () => 66
    });
    const acceptBtnB = second.doc.querySelector<HTMLButtonElement>('[data-testid="terms-accept-btn"]');
    const openBtnB = second.doc.querySelector<HTMLButtonElement>('[data-testid="open-sidepanel-btn"]');

    // Begin acceptTerms() without resolving updateSyncConfig yet.
    const inFlightAccept = ctrlB.acceptTerms();
    expect(acceptBtnB?.disabled).toBe(true);
    expect(openBtnB?.disabled).toBe(true);

    // Resolve stale hydrate() mid-flight: acceptBtn must stay disabled while accepting === true.
    deferredGetConfigB.resolve({ success: true, data: { general: { termsVersionAccepted: 0 } } });
    await ctrlB.ready;
    expect(acceptBtnB?.disabled).toBe(true);
    expect(openBtnB?.disabled).toBe(true);

    // Finish updateSyncConfig: acceptance completes and unlocks open-sidepanel-btn.
    deferredUpdateSyncB.resolve({ success: true, data: {} });
    expect(await inFlightAccept).toBe(true);
    expect(acceptBtnB?.disabled).toBe(true);
    expect(openBtnB?.disabled).toBe(false);

    ctrlB.destroy();
    void second.win.close();
  });

  it('rejects WINDOW_ID_NONE (-1), negative floats, and NaN, never caches or passes them to sidePanel.open, and resolves valid windowId on click', async () => {
    const mock = createMockChromeStorage({
      wk_sync_general: { locale: 'en', theme: 'system', termsVersionAccepted: 1 }
    });

    const windowSequence: Array<{ id?: number }> = [{ id: -1 }, { id: Number.NaN }, { id: 1.5 }, { id: 88 }];
    let callIdx = 0;
    const getCurrent = vi.fn(async () => {
      const next = windowSequence[Math.min(callIdx, windowSequence.length - 1)];
      callIdx += 1;
      return next;
    });
    const openSidePanel = vi.fn(async () => {});

    vi.stubGlobal('chrome', {
      storage: mock.storage,
      i18n: { getUILanguage: () => 'en-US' },
      windows: { getCurrent },
      sidePanel: { open: openSidePanel }
    });

    const { win, doc } = createDocFromHtml(ONBOARDING_HTML);
    const ctrl = initOnboarding(doc, {
      sendMessage: async () => ({ success: true, data: { general: { termsVersionAccepted: 1 } } })
    });
    await ctrl.ready;

    // Initial hydration got { id: -1 } (WINDOW_ID_NONE) and must NOT have cached it.
    // First click gets { id: NaN } -> rejected without calling sidePanel.open.
    expect(await ctrl.openSidePanel()).toBe(false);
    expect(openSidePanel).not.toHaveBeenCalled();

    // Second click gets { id: 1.5 } -> rejected without calling sidePanel.open.
    expect(await ctrl.openSidePanel()).toBe(false);
    expect(openSidePanel).not.toHaveBeenCalled();

    // Third click gets { id: 88 } -> valid integer >= 0 -> opens side panel and caches 88.
    expect(await ctrl.openSidePanel()).toBe(true);
    expect(openSidePanel).toHaveBeenCalledTimes(1);
    expect(openSidePanel).toHaveBeenCalledWith({ windowId: 88 });

    // Fourth click reuses cached 88 without calling windows.getCurrent again.
    const callsBeforeCached = getCurrent.mock.calls.length;
    expect(await ctrl.openSidePanel()).toBe(true);
    expect(getCurrent.mock.calls.length).toBe(callsBeforeCached);
    expect(openSidePanel).toHaveBeenCalledTimes(2);

    ctrl.destroy();
    void win.close();
  });

  it('does not mutate detached status DOM when sidePanel.open rejects after destroy()', async () => {
    const mock = createMockChromeStorage({
      wk_sync_general: { locale: 'en', theme: 'system', termsVersionAccepted: 1 }
    });
    vi.stubGlobal('chrome', {
      storage: mock.storage,
      i18n: { getUILanguage: () => 'en-US' }
    });

    const deferredOpen = Promise.withResolvers<void>();
    const { win, doc } = createDocFromHtml(ONBOARDING_HTML);
    const ctrl = initOnboarding(doc, {
      sendMessage: async () => ({ success: true, data: { general: { termsVersionAccepted: 1 } } }),
      getCurrentWindowId: async () => 99,
      openSidePanel: () => deferredOpen.promise
    });
    await ctrl.ready;

    const statusEl = doc.getElementById('onboarding-status');
    const beforeTone = statusEl?.dataset.tone;
    const beforeText = statusEl?.textContent;

    const openPromise = ctrl.openSidePanel();
    ctrl.destroy();
    deferredOpen.reject(new Error('Window closed'));
    expect(await openPromise).toBe(false);

    expect(statusEl?.dataset.tone).toBe(beforeTone);
    expect(statusEl?.textContent).toBe(beforeText);
    void win.close();
  });
});

describe('M6a Mic Permission — saved locale & safe theme hydration without auto-getUserMedia', () => {
  it('hydrates saved wk_sync_general.locale, rejects XSS ?theme=, preserves idle #mic-status, and never auto-calls getUserMedia', async () => {
    const mock = createMockChromeStorage({
      wk_sync_general: { locale: 'zh-TW', theme: 'dark' }
    });
    vi.stubGlobal('chrome', {
      storage: mock.storage,
      i18n: { getUILanguage: () => 'en-US' }
    });

    const getUserMedia = vi.fn();
    const { win, doc } = createDocFromHtml(MIC_PERMISSION_HTML);

    const ctrl = initMicPermission(doc, {
      getUserMedia,
      search: '?theme=<img src=x onerror=alert(1)>'
    });

    // Wait for async hydration microtasks.
    await vi.waitFor(() => {
      expect(doc.documentElement.lang).toBe('zh-TW');
    });

    expect(doc.documentElement.dataset.surface).toBe('mic-permission');
    // Invalid ?theme= was ignored, so persisted 'dark' theme applied cleanly.
    expect(doc.documentElement.dataset.theme).toBe('dark');
    expect(doc.querySelector('h1')?.textContent).toBe('麥克風權限');
    expect(doc.getElementById('mic-status')?.textContent).toBe('允許麥克風權限即可與 WukongMind 語音對話。');
    expect(getUserMedia).not.toHaveBeenCalled();

    // Reactive storage change updates locale & theme live.
    mock.emitChange('sync', 'wk_sync_general', { locale: 'zh-TW', theme: 'dark' }, { locale: 'zh-CN', theme: 'light' });
    expect(doc.documentElement.dataset.theme).toBe('light');
    expect(doc.documentElement.lang).toBe('zh-CN');
    expect(doc.getElementById('mic-status')?.textContent).toBe('允许麦克风权限即可与 WukongMind 语音对话。');

    ctrl.destroy();
    expect(mock.listeners.size).toBe(0);
    void win.close();
  });
});

describe('M6a CSS & Trilingual Locale Invariants', () => {
  it('sets explicit surface/ink on dialog and [popover], 150ms reduced-motion tokens, ring animation: none, and .wk-* primitives with zero gradients', () => {
    // Explicit dialog & [popover] surface/ink without bare `dialog { display: ... }`
    expect(BASE_CSS).toMatch(/dialog\s*\{[^}]*background-color:\s*var\(--surface\);[^}]*color:\s*var\(--ink\);/s);
    expect(BASE_CSS).toMatch(/\[popover\]\s*\{[^}]*background-color:\s*var\(--surface\);[^}]*color:\s*var\(--ink\);/s);
    expect(BASE_CSS).not.toMatch(/(?:^|\n)\s*dialog\s*\{[^}]*\bdisplay\s*:/);

    // Reduced-motion tokens & ring overrides
    expect(TOKENS_CSS).toMatch(
      /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)\s*\{[\s\S]*--motion-quick:\s*150ms;[\s\S]*--motion-smooth:\s*150ms;/
    );
    expect(BASE_CSS).toMatch(
      /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)\s*\{[\s\S]*--motion-quick:\s*150ms;[\s\S]*--motion-smooth:\s*150ms;/
    );
    expect(BASE_CSS).toMatch(
      /\[data-testid="gold-ring"\],\s*\.wk-ring,\s*\.wk-ring-arc,\s*\.wk-ring-glyph[\s\S]*animation:\s*none;\s*animation-name:\s*none;/
    );

    // Reusable primitives present
    for (const selector of [
      '.wk-seal',
      '.wk-seal-gold',
      '.wk-seal-jade',
      '.wk-seal-ink',
      '.wk-seal-danger',
      '.wk-btn',
      '.wk-btn-primary',
      '.wk-btn-secondary',
      '.wk-btn-quiet',
      '.wk-btn-danger',
      '.wk-card',
      '.wk-switch',
      '.wk-banner',
      '.wk-banner-warning',
      '.wk-banner-danger',
      '.wk-banner-info',
      '.wk-toast'
    ]) {
      expect(BASE_CSS, `Missing primitive ${selector} in base.css`).toContain(selector);
    }

    // Forced-colors rules & zero gradients
    expect(BASE_CSS).toMatch(/@media\s*\(\s*forced-colors:\s*active\s*\)/);
    for (const css of [TOKENS_CSS, BASE_CSS, ONBOARDING_CSS]) {
      expect(css).not.toMatch(/(repeating-)?(linear|radial|conic)-gradient\s*\(/i);
    }
  });

  it('enforces exact EXPECTED_LOCALIZED_COPY, zero sparkle emoji, and zero E2E Simplified substrings in zh-TW', () => {
    // Exact E2E EXPECTED_LOCALIZED_COPY anchors
    expect(en['sidepanel.status.ready']).toBe('Ready.');
    expect(zhCN['sidepanel.status.ready']).toBe('就绪。');
    expect(zhTW['sidepanel.status.ready']).toBe('就緒。');

    expect(en['settings.heading']).toBe('Settings');
    expect(zhCN['settings.heading']).toBe('设置');
    expect(zhTW['settings.heading']).toBe('設定');

    expect(en['settings.navLabel']).toBe('Settings sections');
    expect(zhCN['settings.navLabel']).toBe('设置分区');
    expect(zhTW['settings.navLabel']).toBe('設定分區');

    expect(en['onboarding.heading']).toBe('Welcome to WukongMind');
    expect(zhCN['onboarding.heading']).toBe('欢迎使用 WukongMind');
    expect(zhTW['onboarding.heading']).toBe('歡迎使用 WukongMind');

    expect(en['micPermission.heading']).toBe('Microphone access');
    expect(zhCN['micPermission.heading']).toBe('麦克风权限');
    expect(zhTW['micPermission.heading']).toBe('麥克風權限');

    expect(en['micPermission.status.idle']).toBe('Allow microphone access to talk with WukongMind.');
    expect(zhCN['micPermission.status.idle']).toBe('允许麦克风权限即可与 WukongMind 语音对话。');
    expect(zhTW['micPermission.status.idle']).toBe('允許麥克風權限即可與 WukongMind 語音對話。');

    // Zero sparkle emoji across all 3 locales
    for (const [loc, table] of Object.entries(LOCALES)) {
      for (const [key, value] of Object.entries(table)) {
        expect(value, `Sparkle emoji forbidden in ${loc}.${key}`).not.toContain('✨');
      }
    }

    // Zero E2E forbidden Simplified Chinese substrings in zh-TW
    const forbiddenSubstrings = [
      '设置',
      '侧边',
      '脚本',
      '总结',
      '麦克风',
      '权限',
      '语言',
      '确认',
      '导出',
      '导入',
      '网络',
      '隐私',
      '关闭',
      '开启',
      '历史',
      '错误',
      '加载',
      '继续',
      '切换',
      '允许',
      '拒绝',
      '密钥'
    ];
    for (const [key, value] of Object.entries(zhTW)) {
      for (const sub of forbiddenSubstrings) {
        expect(value, `Simplified substring "${sub}" leaked in zh-TW.${key}: "${value}"`).not.toContain(sub);
      }
    }
  });

  it('enforces a strict SAFE_I18N_ATTRS allowlist in localizeDocument and skips invalid attribute names without throwing', () => {
    const { win, doc } = createDocFromHtml(`
      <!doctype html>
      <html>
        <body>
          <a id="a1" data-i18n-attr="href:javascript:alert(1)">link</a>
          <button id="b1" data-i18n-attr="formaction:javascript:alert(1)">btn</button>
          <form id="f1" data-i18n-attr="action:javascript:alert(1)"></form>
          <iframe id="i1" data-i18n-attr="src:javascript:alert(1);srcdoc:common.save"></iframe>
          <div id="s1" data-i18n-attr="style:background:url(javascript:alert(1));onclick:common.save;ONERROR:common.save"></div>
          <div id="bad" data-i18n-attr="bad attr!:common.save;ARIA-LABEL:common.save;title:common.close"></div>
          <p id="after" data-i18n="common.close">Old</p>
        </body>
      </html>
    `);

    expect(() => localizeDocument(doc, 'en')).not.toThrow();

    expect(doc.getElementById('a1')?.getAttribute('href')).toBeNull();
    expect(doc.getElementById('b1')?.getAttribute('formaction')).toBeNull();
    expect(doc.getElementById('f1')?.getAttribute('action')).toBeNull();
    expect(doc.getElementById('i1')?.getAttribute('src')).toBeNull();
    expect(doc.getElementById('i1')?.getAttribute('srcdoc')).toBeNull();
    expect(doc.getElementById('s1')?.getAttribute('style')).toBeNull();
    expect(doc.getElementById('s1')?.getAttribute('onclick')).toBeNull();
    expect(doc.getElementById('s1')?.getAttribute('onerror')).toBeNull();

    expect(doc.getElementById('bad')?.getAttribute('aria-label')).toBe(en['common.save']);
    expect(doc.getElementById('bad')?.getAttribute('title')).toBe(en['common.close']);
    expect(doc.getElementById('after')?.textContent).toBe(en['common.close']);

    void win.close();
  });
});

describe('M6a Wave 2 regression guards ([CHAL4-1]–[CHAL4-5])', () => {
  it('[CHAL4-1] aborts pending theme/locale hydration on destroy() with zero detached DOM mutations and zero storage.onChanged listeners', async () => {
    // Part A: Onboarding destroy() before deferred storage.sync.get / getCurrentWindowId / getConfig settle.
    const deferredSyncGetA = Promise.withResolvers<Record<string, unknown>>();
    const deferredWindowIdA = Promise.withResolvers<number | undefined>();
    const deferredGetConfigA = Promise.withResolvers<{ success: boolean; data: { general: { termsVersionAccepted: number } } }>();
    const addListenerA = vi.fn();
    const removeListenerA = vi.fn();

    vi.stubGlobal('chrome', {
      storage: {
        sync: { get: vi.fn(() => deferredSyncGetA.promise) },
        onChanged: { addListener: addListenerA, removeListener: removeListenerA }
      },
      i18n: { getUILanguage: () => 'en-US' }
    });

    const first = createDocFromHtml(ONBOARDING_HTML);
    const onboardingCtrl = initOnboarding(first.doc, {
      sendMessage: async () => deferredGetConfigA.promise,
      getCurrentWindowId: () => deferredWindowIdA.promise
    });

    // Destroy immediately before any async task settles.
    onboardingCtrl.destroy();
    const onboardingThemeBefore = first.doc.documentElement.dataset.theme;
    const onboardingLangBefore = first.doc.documentElement.lang;
    const onboardingHtmlBefore = first.doc.documentElement.outerHTML;

    deferredSyncGetA.resolve({
      wk_sync_general: { theme: 'dark', locale: 'zh-TW', termsVersionAccepted: 1 }
    });
    deferredWindowIdA.resolve(77);
    deferredGetConfigA.resolve({ success: true, data: { general: { termsVersionAccepted: 1 } } });
    await onboardingCtrl.ready;

    expect(first.doc.documentElement.dataset.theme).toBe(onboardingThemeBefore);
    expect(first.doc.documentElement.lang).toBe(onboardingLangBefore);
    expect(first.doc.documentElement.outerHTML).toBe(onboardingHtmlBefore);
    expect(addListenerA).not.toHaveBeenCalled();
    expect(removeListenerA).not.toHaveBeenCalled();
    void first.win.close();

    // Part B: Mic Permission destroy() before deferred storage.sync.get settles.
    const deferredSyncGetB = Promise.withResolvers<Record<string, unknown>>();
    const addListenerB = vi.fn();
    const removeListenerB = vi.fn();

    vi.stubGlobal('chrome', {
      storage: {
        sync: { get: vi.fn(() => deferredSyncGetB.promise) },
        onChanged: { addListener: addListenerB, removeListener: removeListenerB }
      },
      i18n: { getUILanguage: () => 'en-US' }
    });

    const second = createDocFromHtml(MIC_PERMISSION_HTML);
    const micCtrl = initMicPermission(second.doc, {
      getUserMedia: vi.fn()
    });

    micCtrl.destroy();
    const micThemeBefore = second.doc.documentElement.dataset.theme;
    const micLangBefore = second.doc.documentElement.lang;
    const micHtmlBefore = second.doc.documentElement.outerHTML;

    deferredSyncGetB.resolve({
      wk_sync_general: { theme: 'dark', locale: 'zh-TW' }
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(second.doc.documentElement.dataset.theme).toBe(micThemeBefore);
    expect(second.doc.documentElement.lang).toBe(micLangBefore);
    expect(second.doc.documentElement.outerHTML).toBe(micHtmlBefore);
    expect(addListenerB).not.toHaveBeenCalled();
    expect(removeListenerB).not.toHaveBeenCalled();
    void second.win.close();

    // Part C: Pre-aborted AbortSignal passed to hydrateSurfaceThemeAndLocale performs zero DOM or storage work.
    const syncGetC = vi.fn(async () => ({ wk_sync_general: { theme: 'dark', locale: 'zh-CN' } }));
    const addListenerC = vi.fn();
    vi.stubGlobal('chrome', {
      storage: {
        sync: { get: syncGetC },
        onChanged: { addListener: addListenerC, removeListener: vi.fn() }
      },
      i18n: { getUILanguage: () => 'en-US' }
    });

    const third = createDocFromHtml(ONBOARDING_HTML);
    const disposeC = await hydrateSurfaceThemeAndLocale({
      search: '?theme=dark',
      doc: third.doc,
      signal: AbortSignal.abort()
    });
    disposeC();
    expect(third.doc.documentElement.dataset.theme).toBeUndefined();
    expect(syncGetC).not.toHaveBeenCalled();
    expect(addListenerC).not.toHaveBeenCalled();
    void third.win.close();
  });

  it('[CHAL4-2] survives throwing chrome.storage.onChanged.addListener without rejecting ctrl.ready or aborting Terms hydration', async () => {
    const syncGet = vi.fn(async () => ({
      wk_sync_general: { theme: 'dark', locale: 'zh-CN', termsVersionAccepted: 1 }
    }));
    const addListener = vi.fn(() => {
      throw new Error('Extension context invalidated');
    });
    const removeListener = vi.fn(() => {
      throw new Error('Extension context invalidated');
    });

    vi.stubGlobal('chrome', {
      storage: {
        sync: { get: syncGet },
        onChanged: { addListener, removeListener }
      },
      i18n: { getUILanguage: () => 'en-US' }
    });

    const { win, doc } = createDocFromHtml(ONBOARDING_HTML);
    const ctrl = initOnboarding(doc, {
      sendMessage: async () => ({ success: true, data: { general: { termsVersionAccepted: 1 } } }),
      getCurrentWindowId: async () => 55
    });

    await expect(ctrl.ready).resolves.toBeUndefined();
    expect(addListener).toHaveBeenCalledTimes(1);
    expect(doc.documentElement.dataset.theme).toBe('dark');
    expect(doc.documentElement.lang).toBe('zh-CN');
    expect(doc.querySelector<HTMLButtonElement>('[data-testid="open-sidepanel-btn"]')?.disabled).toBe(false);
    expect(doc.querySelector<HTMLButtonElement>('[data-testid="terms-accept-btn"]')?.disabled).toBe(true);
    expect(() => ctrl.destroy()).not.toThrow();
    void win.close();
  });

  it('[CHAL4-3] blocks Object.prototype.termsVersionAccepted pollution from bypassing the Terms of Use v1 gate', async () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.termsVersionAccepted = 1;
    proto.general = { termsVersionAccepted: 1 };
    proto.wk_sync_general = { termsVersionAccepted: 1 };

    try {
      // Case A: Service worker getConfig returns { general: {} }
      const mockA = createMockChromeStorage({ wk_sync_general: {} });
      vi.stubGlobal('chrome', {
        storage: mockA.storage,
        i18n: { getUILanguage: () => 'en-US' }
      });

      const first = createDocFromHtml(ONBOARDING_HTML);
      const ctrlA = initOnboarding(first.doc, {
        sendMessage: async () => ({ success: true, data: { general: {} } }),
        getCurrentWindowId: async () => 11
      });
      await ctrlA.ready;

      expect(first.doc.querySelector<HTMLButtonElement>('[data-testid="open-sidepanel-btn"]')?.disabled).toBe(true);
      expect(first.doc.querySelector<HTMLButtonElement>('[data-testid="terms-accept-btn"]')?.disabled).toBe(false);
      ctrlA.destroy();
      void first.win.close();

      // Case B: Direct chrome.storage.sync fallback returns {} without own wk_sync_general
      vi.stubGlobal('chrome', {
        storage: {
          sync: { get: vi.fn(async () => ({})) },
          onChanged: { addListener: vi.fn(), removeListener: vi.fn() }
        },
        i18n: { getUILanguage: () => 'en-US' }
      });

      const second = createDocFromHtml(ONBOARDING_HTML);
      const ctrlB = initOnboarding(second.doc, {
        sendMessage: async () => {
          throw new Error('SW unavailable');
        },
        getCurrentWindowId: async () => 12
      });
      await ctrlB.ready;

      expect(second.doc.querySelector<HTMLButtonElement>('[data-testid="open-sidepanel-btn"]')?.disabled).toBe(true);
      expect(second.doc.querySelector<HTMLButtonElement>('[data-testid="terms-accept-btn"]')?.disabled).toBe(false);
      ctrlB.destroy();
      void second.win.close();
    } finally {
      delete proto.termsVersionAccepted;
      delete proto.general;
      delete proto.wk_sync_general;
    }
  });

  it('[CHAL4-4] initializes mic-permission safely with omitted deps.search when globalThis.location is null or location.search throws', async () => {
    const mock = createMockChromeStorage({
      wk_sync_general: { theme: 'dark', locale: 'zh-CN' }
    });
    vi.stubGlobal('chrome', {
      storage: mock.storage,
      i18n: { getUILanguage: () => 'en-US' }
    });

    // Case 1: globalThis.location === null
    vi.stubGlobal('location', null);
    const getUserMediaNull = vi.fn();
    const first = createDocFromHtml(MIC_PERMISSION_HTML);
    const ctrl1 = initMicPermission(first.doc, { getUserMedia: getUserMediaNull });
    await vi.waitFor(() => {
      expect(first.doc.documentElement.lang).toBe('zh-CN');
    });
    expect(first.doc.documentElement.dataset.theme).toBe('dark');
    expect(getUserMediaNull).not.toHaveBeenCalled();
    ctrl1.destroy();
    void first.win.close();

    // Case 2: globalThis.location.search getter throws
    vi.stubGlobal('location', {
      get search(): string {
        throw new Error('SecurityError');
      }
    });
    const getUserMediaThrow = vi.fn();
    const second = createDocFromHtml(MIC_PERMISSION_HTML);
    const ctrl2 = initMicPermission(second.doc, { getUserMedia: getUserMediaThrow });
    await vi.waitFor(() => {
      expect(second.doc.documentElement.lang).toBe('zh-CN');
    });
    expect(second.doc.documentElement.dataset.theme).toBe('dark');
    expect(getUserMediaThrow).not.toHaveBeenCalled();
    ctrl2.destroy();
    void second.win.close();
  });

  it('[CHAL4-5] clears stale termsAcceptError when deferred getConfig confirms termsVersionAccepted: 1 while preserving openSidePanelError', async () => {
    const mock = createMockChromeStorage({
      wk_sync_general: { locale: 'en', theme: 'light', termsVersionAccepted: 1 }
    });
    vi.stubGlobal('chrome', {
      storage: mock.storage,
      i18n: { getUILanguage: () => 'en-US' }
    });

    const deferredGetConfig = Promise.withResolvers<{ success: boolean; data: { general: { termsVersionAccepted: number } } }>();
    const openSidePanel = vi.fn(async () => {
      throw new Error('No active browser window');
    });
    const sendMessage = vi.fn(async (msg: unknown) => {
      const m = msg as { action?: string };
      if (m.action === 'getConfig') {
        return deferredGetConfig.promise;
      }
      if (m.action === 'updateSyncConfig') {
        return { success: false };
      }
      return { success: false };
    });

    const { win, doc } = createDocFromHtml(ONBOARDING_HTML);
    const ctrl = initOnboarding(doc, {
      sendMessage,
      getCurrentWindowId: async () => 55,
      openSidePanel
    });

    const acceptBtn = doc.querySelector<HTMLButtonElement>('[data-testid="terms-accept-btn"]');
    const openBtn = doc.querySelector<HTMLButtonElement>('[data-testid="open-sidepanel-btn"]');
    const statusEl = doc.getElementById('onboarding-status');

    // 1. updateSyncConfig fails BEFORE getConfig resolves -> termsAcceptError shown.
    expect(await ctrl.acceptTerms()).toBe(false);
    expect(statusEl?.hidden).toBe(false);
    expect(statusEl?.dataset.tone).toBe('error');
    expect(statusEl?.getAttribute('data-i18n')).toBe('onboarding.termsAcceptError');

    // 2. Deferred getConfig resolves with confirmed termsVersionAccepted: 1 -> clears stale termsAcceptError.
    deferredGetConfig.resolve({ success: true, data: { general: { termsVersionAccepted: 1 } } });
    await ctrl.ready;

    expect(openBtn?.disabled).toBe(false);
    expect(acceptBtn?.disabled).toBe(true);
    expect(statusEl?.hidden).toBe(false);
    expect(statusEl?.dataset.tone).toBe('success');
    expect(statusEl?.getAttribute('data-i18n')).toBe('onboarding.acceptedStatus');
    expect(statusEl?.textContent).toBe(en['onboarding.acceptedStatus']);

    // 3. openSidePanelError is still shown and preserved across live locale updates.
    expect(await ctrl.openSidePanel()).toBe(false);
    expect(statusEl?.dataset.tone).toBe('error');
    expect(statusEl?.getAttribute('data-i18n')).toBe('onboarding.openSidePanelError');

    mock.emitChange(
      'sync',
      'wk_sync_general',
      { locale: 'en', theme: 'light', termsVersionAccepted: 1 },
      { locale: 'zh-CN', theme: 'light', termsVersionAccepted: 1 }
    );
    expect(statusEl?.dataset.tone).toBe('error');
    expect(statusEl?.getAttribute('data-i18n')).toBe('onboarding.openSidePanelError');
    expect(statusEl?.textContent).toBe(zhCN['onboarding.openSidePanelError']);

    ctrl.destroy();
    void win.close();
  });
});

describe('M6a Wave 3 regression guards ([CHAL5-1]–[CHAL5-3])', () => {
  it('[CHAL5-1] survives throwing chrome.storage.sync and chrome.storage.sync.get getters without rejecting hydrateSurfaceThemeAndLocale()', async () => {
    // Case A: chrome.storage.sync getter throws
    const storageThrowingSync: Record<string, unknown> = {
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() }
    };
    Object.defineProperty(storageThrowingSync, 'sync', {
      get() {
        throw new Error('Extension context invalidated on storage.sync');
      }
    });
    vi.stubGlobal('chrome', {
      storage: storageThrowingSync,
      i18n: { getUILanguage: () => 'zh-CN' }
    });

    const first = createDocFromHtml(ONBOARDING_HTML);
    const disposeA = await hydrateSurfaceThemeAndLocale({ search: '', doc: first.doc });
    expect(first.doc.documentElement.dataset.theme).toBeUndefined();
    expect(first.doc.documentElement.lang).toBe('zh-CN');
    expect(first.doc.querySelector('h1')?.textContent).toBe('欢迎使用 WukongMind');
    expect(() => disposeA()).not.toThrow();
    void first.win.close();

    // Case B: chrome.storage.sync.get getter throws
    const syncThrowingGet: Record<string, unknown> = {};
    Object.defineProperty(syncThrowingGet, 'get', {
      get() {
        throw new Error('Extension context invalidated on storage.sync.get');
      }
    });
    vi.stubGlobal('chrome', {
      storage: {
        sync: syncThrowingGet,
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() }
      },
      i18n: { getUILanguage: () => 'zh-TW' }
    });

    const second = createDocFromHtml(ONBOARDING_HTML);
    const disposeB = await hydrateSurfaceThemeAndLocale({ search: '', doc: second.doc });
    expect(second.doc.documentElement.dataset.theme).toBeUndefined();
    expect(second.doc.documentElement.lang).toBe('zh-TW');
    expect(second.doc.querySelector('h1')?.textContent).toBe('歡迎使用 WukongMind');
    expect(() => disposeB()).not.toThrow();
    void second.win.close();
  });

  it('[CHAL5-2] falls back cleanly from throwing chrome.i18n / getUILanguage() to navigator.language and then en', async () => {
    // Case A: throwing chrome.i18n getter falls back to navigator.language ('zh-TW')
    const chromeThrowingI18n: Record<string, unknown> = {
      storage: createMockChromeStorage().storage
    };
    Object.defineProperty(chromeThrowingI18n, 'i18n', {
      get() {
        throw new Error('Extension context invalidated on chrome.i18n');
      }
    });
    vi.stubGlobal('chrome', chromeThrowingI18n);
    vi.stubGlobal('navigator', { language: 'zh-TW' });

    setLocale('auto');
    expect(getLocale()).toBe('zh-TW');

    const first = createDocFromHtml(ONBOARDING_HTML);
    const disposeA = await hydrateSurfaceThemeAndLocale({ search: '', doc: first.doc });
    expect(first.doc.documentElement.lang).toBe('zh-TW');
    expect(first.doc.querySelector('h1')?.textContent).toBe('歡迎使用 WukongMind');
    disposeA();
    void first.win.close();

    // Case B: throwing chrome.i18n.getUILanguage() falls back to navigator.language ('zh-CN')
    vi.stubGlobal('chrome', {
      storage: createMockChromeStorage().storage,
      i18n: {
        getUILanguage: () => {
          throw new Error('Extension context invalidated on i18n.getUILanguage');
        }
      }
    });
    vi.stubGlobal('navigator', { language: 'zh-CN' });

    setLocale('auto');
    expect(getLocale()).toBe('zh-CN');

    const second = createDocFromHtml(ONBOARDING_HTML);
    const disposeB = await hydrateSurfaceThemeAndLocale({ search: '', doc: second.doc });
    expect(second.doc.documentElement.lang).toBe('zh-CN');
    expect(second.doc.querySelector('h1')?.textContent).toBe('欢迎使用 WukongMind');
    disposeB();
    void second.win.close();

    // Case C: both chrome.i18n.getUILanguage() and navigator.language throw -> falls back cleanly to 'en'
    const throwingNavigator: Record<string, unknown> = {};
    Object.defineProperty(throwingNavigator, 'language', {
      get() {
        throw new Error('SecurityError on navigator.language');
      }
    });
    vi.stubGlobal('navigator', throwingNavigator);

    setLocale('auto');
    expect(getLocale()).toBe('en');

    const third = createDocFromHtml(ONBOARDING_HTML);
    const disposeC = await hydrateSurfaceThemeAndLocale({ search: '', doc: third.doc });
    expect(third.doc.documentElement.lang).toBe('en');
    expect(third.doc.querySelector('h1')?.textContent).toBe('Welcome to WukongMind');
    disposeC();
    void third.win.close();
  });

  it('[CHAL5-3] immediately removes storage.onChanged listener on synchronous re-entrant abort during addListener', async () => {
    const controller = new AbortController();
    const listeners = new Set<StorageListener>();
    const registeredListeners: StorageListener[] = [];

    const addListener = vi.fn((listener: StorageListener) => {
      registeredListeners.push(listener);
      listeners.add(listener);
      // Synchronously abort while addListener is executing.
      controller.abort();
    });
    const removeListener = vi.fn((listener: StorageListener) => {
      listeners.delete(listener);
    });

    vi.stubGlobal('chrome', {
      storage: {
        sync: {
          get: vi.fn(async () => ({ wk_sync_general: { theme: 'light', locale: 'en' } }))
        },
        onChanged: { addListener, removeListener }
      },
      i18n: { getUILanguage: () => 'en-US' }
    });

    const { win, doc } = createDocFromHtml(ONBOARDING_HTML);
    const dispose = await hydrateSurfaceThemeAndLocale({
      search: '',
      doc,
      signal: controller.signal
    });

    expect(addListener).toHaveBeenCalledTimes(1);
    expect(removeListener).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);

    // Subsequent manual dispose() is an idempotent no-op.
    dispose();
    expect(removeListener).toHaveBeenCalledTimes(1);

    // Even a forced stale callback invocation is ignored.
    registeredListeners[0]?.({ wk_sync_general: { newValue: { theme: 'dark', locale: 'zh-TW' } } }, 'sync');
    expect(doc.documentElement.dataset.theme).toBe('light');
    expect(doc.documentElement.lang).toBe('en');

    void win.close();
  });
});

describe('M6a Wave 4 regression guards ([CHAL8-1]–[CHAL8-3])', () => {
  it('[CHAL8-1] resolves ctrl.ready and returns false without deadlocking acceptBtn when runtime.sendMessage rejects and chrome.storage.sync getter throws', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const throwingStorage: Record<string, unknown> = {
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() }
      };
      Object.defineProperty(throwingStorage, 'sync', {
        get() {
          throw new Error('Extension context invalidated.');
        }
      });

      vi.stubGlobal('chrome', {
        runtime: {
          sendMessage: vi.fn(async () => {
            throw new Error('Extension context invalidated.');
          })
        },
        storage: throwingStorage,
        i18n: { getUILanguage: () => 'en-US' }
      });

      const { win, doc } = createDocFromHtml(ONBOARDING_HTML);
      const ctrl = initOnboarding(doc, {
        getCurrentWindowId: async () => 101
      });

      await expect(ctrl.ready).resolves.toBeUndefined();

      const acceptBtn = doc.querySelector<HTMLButtonElement>('[data-testid="terms-accept-btn"]');
      const openBtn = doc.querySelector<HTMLButtonElement>('[data-testid="open-sidepanel-btn"]');
      const statusEl = doc.getElementById('onboarding-status');

      expect(acceptBtn?.disabled).toBe(false);
      expect(openBtn?.disabled).toBe(true);

      await expect(ctrl.acceptTerms()).resolves.toBe(false);

      expect(acceptBtn?.disabled).toBe(false);
      expect(openBtn?.disabled).toBe(true);
      expect(statusEl?.hidden).toBe(false);
      expect(statusEl?.dataset.tone).toBe('error');
      expect(statusEl?.getAttribute('data-i18n')).toBe('onboarding.termsAcceptError');
      expect(statusEl?.textContent).toBe(en['onboarding.termsAcceptError']);

      // Clicking acceptBtn in the same invalidated context must also emit zero unhandled rejections.
      acceptBtn?.click();
      await new Promise<void>(resolveTimer => setTimeout(resolveTimer, 10));
      expect(acceptBtn?.disabled).toBe(false);
      expect(openBtn?.disabled).toBe(true);
      expect(unhandled).toEqual([]);

      ctrl.destroy();
      void win.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('[CHAL8-2] survives throwing chrome.runtime.getURL during initOnboarding(), preserves /brand/wave.svg fallback, localizes DOM, attaches listeners, and resolves ctrl.ready', async () => {
    const mock = createMockChromeStorage({
      wk_sync_general: { locale: 'en', theme: 'light', termsVersionAccepted: 0 }
    });
    vi.stubGlobal('chrome', {
      runtime: {
        getURL: vi.fn(() => {
          throw new Error('Extension context invalidated.');
        })
      },
      storage: mock.storage,
      i18n: { getUILanguage: () => 'en-US' }
    });

    const { win, doc } = createDocFromHtml(ONBOARDING_HTML);
    const sendMessage = vi.fn(async (msg: unknown) => {
      const m = msg as { action?: string };
      if (m.action === 'getConfig') {
        return { success: true, data: { general: { termsVersionAccepted: 0 } } };
      }
      return { success: true, data: {} };
    });

    let ctrl: ReturnType<typeof initOnboarding> | undefined;
    expect(() => {
      ctrl = initOnboarding(doc, {
        sendMessage,
        getCurrentWindowId: async () => 202
      });
    }).not.toThrow();

    expect(ctrl).toBeDefined();
    await expect(ctrl?.ready).resolves.toBeUndefined();

    const mascotEl = doc.getElementById('onboarding-mascot') as HTMLImageElement | null;
    expect(mascotEl?.getAttribute('src')).toBe('/brand/wave.svg');
    expect(doc.documentElement.lang).toBe('en');
    expect(doc.querySelector('h1')?.textContent).toBe(en['onboarding.heading']);

    // Verify click listener was attached despite the throwing runtime.getURL.
    const acceptBtn = doc.querySelector<HTMLButtonElement>('[data-testid="terms-accept-btn"]');
    const openBtn = doc.querySelector<HTMLButtonElement>('[data-testid="open-sidepanel-btn"]');
    expect(acceptBtn?.disabled).toBe(false);
    expect(openBtn?.disabled).toBe(true);

    acceptBtn?.click();
    await vi.waitFor(() => {
      expect(openBtn?.disabled).toBe(false);
    });
    expect(acceptBtn?.disabled).toBe(true);

    ctrl?.destroy();
    void win.close();
  });

  it('[CHAL8-3] falls back cleanly to globalThis.close() with zero unhandled rejections when chrome.tabs getter throws on #mic-close-btn click', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const mock = createMockChromeStorage({
        wk_sync_general: { locale: 'en', theme: 'light' }
      });
      const chromeWithThrowingTabs: Record<string, unknown> = {
        storage: mock.storage,
        i18n: { getUILanguage: () => 'en-US' }
      };
      Object.defineProperty(chromeWithThrowingTabs, 'tabs', {
        get() {
          throw new Error('Extension context invalidated.');
        }
      });
      vi.stubGlobal('chrome', chromeWithThrowingTabs);

      const closeSpy = vi.fn();
      vi.stubGlobal('close', closeSpy);

      const stopTrack = vi.fn();
      const { win, doc } = createDocFromHtml(MIC_PERMISSION_HTML);
      const ctrl = initMicPermission(doc, {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: stopTrack }]
        })),
        postBroadcast: vi.fn(),
        sendMessage: vi.fn(async () => undefined)
      });

      await expect(ctrl.requestPermission()).resolves.toBe(true);
      expect(stopTrack).toHaveBeenCalledTimes(1);

      const closeBtn = doc.getElementById('mic-close-btn') as HTMLButtonElement | null;
      expect(closeBtn?.hidden).toBe(false);

      closeBtn?.click();
      await vi.waitFor(() => {
        expect(closeSpy).toHaveBeenCalledTimes(1);
      });
      await new Promise<void>(resolveTimer => setTimeout(resolveTimer, 10));
      expect(unhandled).toEqual([]);

      ctrl.destroy();
      void win.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
