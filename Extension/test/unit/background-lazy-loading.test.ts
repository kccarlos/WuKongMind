import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as meriyah from 'meriyah';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundCoreApi } from '@/background/background-core';
import { type BackgroundEventHandlers, isBackgroundStorageChange, registerBackgroundListeners } from '@/background/background-listeners';
import {
  BACKGROUND_CORE_SCRIPT,
  INSTALLED_SCRIPTS,
  installScripts,
  isFirstEvaluation,
  JS_PARSER_SCRIPT,
  loadInstalledScript
} from '@/background/installed-scripts';
import { parseModule, parseScript } from '@/background/js-parser-on-demand';
import { clearStaleTabListeners, createLazyBackground } from '@/background/service-worker';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('installed scripts (on-demand service-worker scripts)', () => {
  it('treats only an activated worker as a later wake', () => {
    expect(isFirstEvaluation({ serviceWorker: { state: 'parsed' } })).toBe(true);
    expect(isFirstEvaluation({ serviceWorker: { state: 'installing' } })).toBe(true);
    // Without the property (not a service worker, or an old browser) everything is imported up front.
    expect(isFirstEvaluation({})).toBe(true);
    expect(isFirstEvaluation({ serviceWorker: { state: 'activated' } })).toBe(false);
  });

  it('imports every on-demand script on install and update, and none on a wake', () => {
    const importScripts = vi.fn();
    installScripts({ serviceWorker: { state: 'parsed' }, importScripts });
    expect(importScripts.mock.calls).toEqual(INSTALLED_SCRIPTS.map(script => [script.url]));
    expect(importScripts.mock.calls.flat()).toEqual(['/src/background/background-core.js', '/src/background/js-parser.js']);

    importScripts.mockClear();
    installScripts({ serviceWorker: { state: 'activated' }, importScripts });
    expect(importScripts).not.toHaveBeenCalled();
  });

  it('keeps going when an install-time import fails, so the listeners still register', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const importScripts = vi.fn((url: string) => {
      if (url === BACKGROUND_CORE_SCRIPT.url) throw new Error("Failed to execute 'importScripts'");
    });
    expect(() => installScripts({ serviceWorker: { state: 'parsed' }, importScripts })).not.toThrow();
    expect(importScripts.mock.calls.flat()).toEqual(['/src/background/background-core.js', '/src/background/js-parser.js']);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('background-core.js'), expect.any(Error));
  });

  it('lists each script once, with a built path that matches its source, and the source defines its global', () => {
    const root = resolve(import.meta.dirname, '../..');
    expect(new Set(INSTALLED_SCRIPTS.map(script => script.global)).size).toBe(INSTALLED_SCRIPTS.length);
    for (const script of INSTALLED_SCRIPTS) {
      expect(script.url).toBe(`/${script.source.replace(/\.ts$/, '.js')}`);
      expect(existsSync(join(root, script.source))).toBe(true);
    }
    // Each source assigns its API to the global the entry reads (through the constant naming it).
    expect(readFileSync(join(root, 'src/background/background-core.ts'), 'utf8')).toContain('[BACKGROUND_CORE_SCRIPT.global]');
    expect(readFileSync(join(root, 'src/background/js-parser.ts'), 'utf8')).toContain('[JS_PARSER_SCRIPT.global]');
    // The build and the package read the same list.
    expect(readFileSync(join(root, 'vite.config.ts'), 'utf8')).toContain('...installedScripts.map(script => script.source)');
    expect(readFileSync(join(root, 'tools/package-zip.mjs'), 'utf8')).toContain("'src/background/installed-scripts.json'");
  });

  it('loads a script once, on first use, and returns the API it defines', () => {
    const api = { parseScript: vi.fn(), parseModule: vi.fn() };
    const importScripts = vi.fn(() => vi.stubGlobal(JS_PARSER_SCRIPT.global, api));
    vi.stubGlobal('importScripts', importScripts);
    expect(loadInstalledScript(JS_PARSER_SCRIPT)).toBe(api);
    expect(loadInstalledScript(JS_PARSER_SCRIPT)).toBe(api);
    expect(importScripts).toHaveBeenCalledTimes(1);
    expect(importScripts).toHaveBeenCalledWith('/src/background/js-parser.js');
  });

  it('throws when the script cannot be loaded or defines nothing', () => {
    expect(() => loadInstalledScript(BACKGROUND_CORE_SCRIPT)).toThrow(/only be loaded in the service worker/);
    vi.stubGlobal('importScripts', () => {
      throw new Error("Failed to execute 'importScripts'");
    });
    expect(() => loadInstalledScript(BACKGROUND_CORE_SCRIPT)).toThrow(/importScripts/);
    vi.stubGlobal('importScripts', () => undefined);
    expect(() => loadInstalledScript(BACKGROUND_CORE_SCRIPT)).toThrow(/did not define wukongBackgroundCore/);
  });
});

describe('on-demand JavaScript parser', () => {
  it('parses with the real parser once js-parser.js is loaded', () => {
    vi.stubGlobal('importScripts', () =>
      vi.stubGlobal(JS_PARSER_SCRIPT.global, { parseModule: meriyah.parseModule, parseScript: meriyah.parseScript })
    );
    expect(parseScript('fetch("https://a.example/")').type).toBe('Program');
    expect(parseModule('export const a = 1;').body).toHaveLength(1);
  });

  it('throws like a parse error when the parser cannot load (callers fail closed)', () => {
    vi.stubGlobal('importScripts', () => {
      throw new Error("Failed to execute 'importScripts'");
    });
    expect(() => parseScript('void 0')).toThrow();
    expect(() => parseModule('void 0')).toThrow();
  });
});

function fakeHandlers(): BackgroundEventHandlers & { calls: string[] } {
  const calls: string[] = [];
  const record =
    (name: string, result?: unknown) =>
    (...args: unknown[]) => {
      calls.push(`${name}:${JSON.stringify(args.filter(arg => typeof arg !== 'function'))}`);
      return result;
    };
  return {
    calls,
    router: record('router', true) as BackgroundEventHandlers['router'],
    handleInstalled: record('installed', Promise.resolve()) as BackgroundEventHandlers['handleInstalled'],
    createEntryMenus: record('menus', Promise.resolve()) as BackgroundEventHandlers['createEntryMenus'],
    handleStartup: record('startup', Promise.resolve()) as BackgroundEventHandlers['handleStartup'],
    handlePermissionsChanged: record('permissions', Promise.resolve()) as BackgroundEventHandlers['handlePermissionsChanged'],
    handleStorageChanged: record('storage', Promise.resolve()) as BackgroundEventHandlers['handleStorageChanged'],
    handleAlarm: record('alarm', Promise.resolve()) as BackgroundEventHandlers['handleAlarm'],
    handleNotificationClicked: record('notification', Promise.resolve()) as BackgroundEventHandlers['handleNotificationClicked'],
    handleUserScriptMessage: record('userScript', true) as BackgroundEventHandlers['handleUserScriptMessage'],
    handleEntryCommand: record('command') as BackgroundEventHandlers['handleEntryCommand'],
    handleEntryMenuClick: record('menuClick') as BackgroundEventHandlers['handleEntryMenuClick']
  };
}

function fakeEvents() {
  const listeners = new Map<string, (...args: never[]) => unknown>();
  const event = (name: string) => ({ addListener: (cb: (...args: never[]) => unknown) => listeners.set(name, cb) });
  const api = {
    runtime: {
      onInstalled: event('installed'),
      onStartup: event('startup'),
      onMessage: event('message'),
      onUserScriptMessage: event('userScript')
    },
    permissions: { onAdded: event('permAdded'), onRemoved: event('permRemoved') },
    storage: { onChanged: event('storage') },
    alarms: { onAlarm: event('alarm') },
    notifications: { onClicked: event('notification') },
    contextMenus: { onClicked: event('menuClick') },
    commands: { onCommand: event('command') }
  };
  const fire = (name: string, ...args: unknown[]) => (listeners.get(name) as (...a: unknown[]) => unknown)(...args);
  return { api, listeners, fire };
}

describe('lazy background', () => {
  it('initializes the core once, on the first event that needs it, without registering its own listeners', () => {
    const handlers = fakeHandlers();
    const initBackground = vi.fn(() => handlers);
    const loadCore = vi.fn((): BackgroundCoreApi => ({ initBackground: initBackground as unknown as BackgroundCoreApi['initBackground'] }));
    const lazy = createLazyBackground(loadCore);
    expect(lazy.isLoaded()).toBe(false);
    expect(loadCore).not.toHaveBeenCalled();

    expect(lazy.getHandlers()).toBe(handlers);
    expect(lazy.getHandlers()).toBe(handlers);
    expect(lazy.isLoaded()).toBe(true);
    expect(loadCore).toHaveBeenCalledTimes(1);
    expect(initBackground).toHaveBeenCalledWith({ registerListeners: false });
  });

  it('registers all 11 listeners synchronously and forwards each event, keeping synchronous return values', () => {
    const handlers = fakeHandlers();
    const { api, listeners, fire } = fakeEvents();
    registerBackgroundListeners(api, () => handlers);
    expect([...listeners.keys()].sort()).toEqual(
      [
        'alarm',
        'command',
        'installed',
        'menuClick',
        'message',
        'notification',
        'permAdded',
        'permRemoved',
        'startup',
        'storage',
        'userScript'
      ].sort()
    );

    expect(fire('message', { action: 'ping' }, { id: 'x' }, () => undefined)).toBe(true);
    expect(fire('userScript', { type: 'gm' }, { id: 'x' }, () => undefined)).toBe(true);
    fire('installed', { reason: 'update' });
    fire('startup');
    fire('permAdded');
    fire('permRemoved');
    fire('alarm', { name: 'a' });
    fire('notification', 'n1');
    fire('command', 'open-side-panel', { id: 1, windowId: 2 });
    fire('menuClick', { menuItemId: 'ask' }, { id: 1 });
    expect(handlers.calls).toEqual([
      'router:[{"action":"ping"},{"id":"x"}]',
      'userScript:[{"type":"gm"},{"id":"x"}]',
      'installed:[{"reason":"update"}]',
      'menus:[]',
      'startup:[]',
      'permissions:["added"]',
      'permissions:["removed"]',
      'alarm:[{"name":"a"}]',
      'notification:["n1"]',
      'command:["open-side-panel",{"id":1,"windowId":2}]',
      'menuClick:[{"menuItemId":"ask"},{"id":1}]'
    ]);
  });

  it('skips storage changes the background does not act on until it is loaded', () => {
    const handlers = fakeHandlers();
    const { api, fire } = fakeEvents();
    let loaded = false;
    const getHandlers = vi.fn(() => {
      loaded = true;
      return handlers;
    });
    registerBackgroundListeners(api, getHandlers, () => loaded);

    fire('storage', { wk_local_flags: {} }, 'local');
    fire('storage', { wk_sync_roles: {} }, 'sync');
    fire('storage', { wk_session_userscripts_available: {} }, 'session');
    expect(getHandlers).not.toHaveBeenCalled();

    // The kill switch (safety), Developer Mode (general) and secrets always reach the background.
    fire('storage', { wk_sync_safety: {} }, 'sync');
    expect(getHandlers).toHaveBeenCalledTimes(1);
    // Once loaded, every change reaches it (the config cache must see them).
    fire('storage', { wk_local_flags: {} }, 'local');
    expect(handlers.calls).toEqual(['storage:[{"wk_sync_safety":{}},"sync"]', 'storage:[{"wk_local_flags":{}},"local"]']);
  });

  it('names the storage changes the background acts on', () => {
    expect(isBackgroundStorageChange({ wk_local_secrets: {} }, 'local')).toBe(true);
    expect(isBackgroundStorageChange({ wk_sync_general: {} }, 'sync')).toBe(true);
    expect(isBackgroundStorageChange({ wk_sync_safety: {} }, 'sync')).toBe(true);
    expect(isBackgroundStorageChange({ wk_local_flags: {} }, 'local')).toBe(false);
    expect(isBackgroundStorageChange({ wk_sync_voice: {} }, 'sync')).toBe(false);
    expect(isBackgroundStorageChange({ wk_local_secrets: {} }, 'session')).toBe(false);
  });
});

describe('stale tab listeners', () => {
  it('adds and removes one listener per tab event at startup, leaving none registered', () => {
    const calls: string[] = [];
    const event = (name: string) => {
      const registered = new Set<() => void>();
      return {
        registered,
        addListener: (cb: () => void) => {
          calls.push(`add:${name}`);
          registered.add(cb);
        },
        removeListener: (cb: () => void) => {
          calls.push(`remove:${name}`);
          registered.delete(cb);
        }
      };
    };
    const tabs = { onRemoved: event('onRemoved'), onUpdated: event('onUpdated') };
    clearStaleTabListeners(tabs);
    expect(calls).toEqual(['add:onRemoved', 'remove:onRemoved', 'add:onUpdated', 'remove:onUpdated']);
    expect(tabs.onRemoved.registered.size + tabs.onUpdated.registered.size).toBe(0);
    expect(() => clearStaleTabListeners(undefined)).not.toThrow();
  });
});
