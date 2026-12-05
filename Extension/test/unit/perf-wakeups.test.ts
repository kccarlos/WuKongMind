import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type BackgroundChromeLike, initBackground } from '@/background/background';
import { type ChromeUserScriptsManagerApiLike, SPA_OBSERVER_CONTENT_SCRIPT_ID, ScriptManager } from '@/background/script-manager';
import { createInPageToolGroup } from '@/background/tools/in-page-tools';
import { ConfigStore } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import { GM_LIFECYCLE_MESSAGE_TYPE } from '@/shared/scripts';
import { createFakeStorageHarness } from './_helpers/fake-storage';

// The service worker should only listen to browsing events while it has something in memory to clean up:
// every top-level listener wakes the worker (and parses ~1 MB of background.js) for every tab load.

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  vi.unstubAllGlobals();
});

function makeDb(): WukongDatabase {
  const db = new WukongDatabase({
    dbName: `perf_${Math.random().toString(36).slice(2)}`,
    indexedDB: new IDBFactory(),
    keyRange: IDBKeyRange
  });
  cleanups.push(() => db.close());
  return db;
}

async function makeConfigStore(): Promise<ConfigStore> {
  const storage = createFakeStorageHarness();
  const configStore = new ConfigStore({ sync: storage.sync, local: storage.local, session: storage.session, onChanged: null });
  cleanups.push(() => configStore.dispose());
  await configStore.updateGeneral({ termsVersionAccepted: 1 });
  await configStore.updateSafety({ browserScriptsEnabled: true });
  return configStore;
}

function fakeUserScripts(): ChromeUserScriptsManagerApiLike & { executed: unknown[] } {
  const registered = new Map<string, chrome.userScripts.RegisteredUserScript>();
  const executed: unknown[] = [];
  return {
    executed,
    async getScripts(filter?: chrome.userScripts.UserScriptFilter) {
      const all = [...registered.values()];
      return filter?.ids ? all.filter(s => filter.ids?.includes(s.id)) : all;
    },
    async register(scripts: chrome.userScripts.RegisteredUserScript[]) {
      for (const s of scripts) registered.set(s.id, { ...s });
    },
    async update(scripts: chrome.userScripts.RegisteredUserScript[]) {
      for (const s of scripts) registered.set(s.id, { ...s });
    },
    async unregister(filter?: chrome.userScripts.UserScriptFilter) {
      if (!filter?.ids) {
        registered.clear();
        return;
      }
      for (const id of filter.ids) registered.delete(id);
    },
    async configureWorld() {},
    async execute(injection: unknown) {
      executed.push(injection);
      return [{ frameId: 0, result: true }];
    }
  } as unknown as ChromeUserScriptsManagerApiLike & { executed: unknown[] };
}

function fakeScripting() {
  const registered: chrome.scripting.RegisteredContentScript[] = [];
  return {
    registered,
    api: {
      getRegisteredContentScripts: vi.fn(async (filter?: { ids?: string[] }) =>
        filter?.ids ? registered.filter(s => filter.ids?.includes(s.id)) : [...registered]
      ),
      registerContentScripts: vi.fn(async (list: chrome.scripting.RegisteredContentScript[]) => {
        registered.push(...list.map(s => ({ ...s })));
      }),
      updateContentScripts: vi.fn(async (list: chrome.scripting.RegisteredContentScript[]) => {
        for (const s of list) {
          const i = registered.findIndex(r => r.id === s.id);
          if (i >= 0) registered[i] = { ...registered[i], ...s } as chrome.scripting.RegisteredContentScript;
        }
      }),
      unregisterContentScripts: vi.fn(async (filter?: { ids?: string[] }) => {
        for (let i = registered.length - 1; i >= 0; i -= 1) {
          if (!filter?.ids || filter.ids.includes(registered[i]?.id ?? '')) registered.splice(i, 1);
        }
      })
    }
  };
}

type Listener = (...args: never[]) => void;
function fakeEvent() {
  const listeners = new Set<Listener>();
  return {
    listeners,
    addListener: vi.fn((cb: Listener) => {
      listeners.add(cb);
    }),
    removeListener: vi.fn((cb: Listener) => {
      listeners.delete(cb);
    }),
    fire: (...args: unknown[]) => {
      for (const cb of [...listeners]) (cb as (...a: unknown[]) => void)(...args);
    }
  };
}

describe('tab listeners only while GM menu commands exist', () => {
  it('registers tabs.onUpdated / tabs.onRemoved with the first menu command and removes them with the last', async () => {
    const db = makeDb();
    const onUpdated = fakeEvent();
    const onRemoved = fakeEvent();
    const onActivated = fakeEvent();
    // Tool groups that listen through globalThis.chrome must not add browsing listeners at boot either.
    vi.stubGlobal('chrome', { tabs: { onRemoved, onUpdated, onActivated } });
    const storage = createFakeStorageHarness();
    const chromeMock: BackgroundChromeLike = {
      runtime: {
        id: 'ext-perf',
        getManifest: () => ({ version: '0.1.0' }),
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
        onUserScriptMessage: { addListener: () => {} },
        sendMessage: async () => ({ ok: true })
      },
      storage: { sync: storage.sync, local: storage.local, session: storage.session, onChanged: { addListener: () => {} } },
      tabs: { onRemoved, onUpdated } as unknown as BackgroundChromeLike['tabs'],
      userScripts: fakeUserScripts() as BackgroundChromeLike['userScripts']
    };
    const bg = initBackground({ chrome: chromeMock, db });
    cleanups.push(() => bg.dispose());

    expect(onUpdated.listeners.size).toBe(0);
    expect(onRemoved.listeners.size).toBe(0);
    expect(onActivated.listeners.size).toBe(0);

    await bg.m4.scriptManager.syncKillSwitch(true);
    const saved = await bg.m4.scriptManager.saveScript({
      name: 'Menu Script',
      matchRules: ['https://example.test/*'],
      js: "GM_registerMenuCommand('Open', () => {});",
      grants: ['GM_registerMenuCommand'],
      enabled: true
    });
    const stored = await db.getRecord('scripts', saved.id);
    const register = (tabId: number, commandId: string) =>
      new Promise(resolve => {
        bg.m4.scriptManager.handleUserScriptMessage(
          {
            type: GM_LIFECYCLE_MESSAGE_TYPE,
            scriptId: saved.id,
            worldId: saved.worldId,
            nonce: stored?.rpcNonce,
            event: 'menu_register',
            payload: { commandId, title: 'Open', docToken: `doc-${tabId}` }
          },
          { id: 'ext-perf', frameId: 0, url: 'https://example.test/', tab: { id: tabId } as chrome.tabs.Tab },
          resolve
        );
      });
    await register(7, 'cmd-a');
    await register(8, 'cmd-b');
    expect(onUpdated.listeners.size).toBe(1);
    expect(onRemoved.listeners.size).toBe(1);

    // Status updates other than 'loading' keep the commands; a reload retires them.
    onUpdated.fire(7, { status: 'complete' });
    expect(bg.m4.scriptManager.listMenuCommands(7)).toHaveLength(1);
    onUpdated.fire(7, { status: 'loading' });
    expect(bg.m4.scriptManager.listMenuCommands(7)).toHaveLength(0);
    expect(onUpdated.listeners.size).toBe(1);

    // Closing the last tab with commands removes both listeners.
    onRemoved.fire(8);
    expect(bg.m4.scriptManager.listMenuCommands()).toHaveLength(0);
    expect(onUpdated.listeners.size).toBe(0);
    expect(onRemoved.listeners.size).toBe(0);
  });

  it('in-page tools add their tab-close cleanup only once they hold a ref scope', () => {
    const onRemoved = fakeEvent();
    vi.stubGlobal('chrome', { tabs: { onRemoved } });
    createInPageToolGroup();
    expect(onRemoved.listeners.size).toBe(0);
  });
});

describe('SPA route observer only on sites with scripts', () => {
  const makeManager = async (db = makeDb()) => {
    const configStore = await makeConfigStore();
    const scripting = fakeScripting();
    const userScripts = fakeUserScripts();
    const manager = new ScriptManager({
      db,
      configStore,
      chrome: { scripting: scripting.api, userScripts, tabs: { query: async () => [] } } as never,
      broadcast: () => {}
    });
    return { manager, scripting, userScripts, configStore, db };
  };
  const observer = (scripting: ReturnType<typeof fakeScripting>) => scripting.registered.find(s => s.id === SPA_OBSERVER_CONTENT_SCRIPT_ID);

  it('registers no observer without scripts, and one on the origins of enabled scripts', async () => {
    const { manager, scripting } = await makeManager();
    await manager.syncAllRegisteredScripts();
    expect(observer(scripting)).toBeUndefined();

    const forum = await manager.saveScript({
      name: 'Forum',
      matchRules: ['https://forum.example/t/*'],
      js: 'void 0;',
      enabled: true
    });
    // Origin-wide, so a pushState from the forum's home page into /t/ still reaches the script.
    expect(observer(scripting)?.matches).toEqual(['https://forum.example/*']);
    expect(observer(scripting)?.runAt).toBe('document_start');

    await manager.saveScript({ name: 'Off', matchRules: ['https://off.example/*'], js: 'void 0;', enabled: false });
    await manager.saveScript({ name: 'Docs', matchRules: ['*://docs.example/a/*'], js: 'void 0;', enabled: true });
    expect([...(observer(scripting)?.matches ?? [])].sort()).toEqual(['*://docs.example/*', 'https://forum.example/*']);

    await manager.toggleScript(forum.id, false);
    expect(observer(scripting)?.matches).toEqual(['*://docs.example/*']);

    await manager.syncKillSwitch(false);
    expect(observer(scripting)).toBeUndefined();
    await manager.syncKillSwitch(true);
    expect(observer(scripting)?.matches).toEqual(['*://docs.example/*']);
  });

  it('caches the script list and config for spaNavigated, invalidated by script and config changes', async () => {
    const { manager, configStore, db, userScripts } = await makeManager();
    await manager.saveScript({ name: 'Forum', matchRules: ['https://forum.example/*'], js: 'void 0;', enabled: true });
    const readScripts = vi.spyOn(db, 'getAllRecords');
    const loadConfig = vi.spyOn(configStore, 'loadConfig');
    const nav = (toUrl: string) =>
      manager.handleSpaNavigation(3, { fromUrl: 'https://forum.example/', toUrl, title: '', source: 'pushState', timestamp: 1 });

    expect((await nav('https://forum.example/t/1')).executedScriptIds).toHaveLength(1);
    expect((await nav('https://forum.example/t/2')).executedScriptIds).toHaveLength(1);
    expect((await nav('https://other.example/')).executedScriptIds).toHaveLength(0);
    const scriptReads = () => readScripts.mock.calls.filter(([store]) => store === 'scripts').length;
    expect(scriptReads()).toBeLessThanOrEqual(1);
    expect(loadConfig.mock.calls.length).toBeLessThanOrEqual(1);

    await manager.saveScript({ name: 'Other', matchRules: ['https://other.example/*'], js: 'void 0;', enabled: true });
    expect((await nav('https://other.example/x')).executedScriptIds).toHaveLength(1);

    await configStore.updateSafety({ browserScriptsEnabled: false });
    const executedBefore = userScripts.executed.length;
    expect((await nav('https://forum.example/t/3')).executedScriptIds).toEqual([]);
    expect(userScripts.executed.length).toBe(executedBefore);
  });

  it('falls back to every http(s) site when a stored script has @include globs or regexes Chrome patterns cannot express', async () => {
    const { manager, scripting, db } = await makeManager();
    await manager.saveScript({ name: 'Forum', matchRules: ['https://forum.example/*'], js: 'void 0;', enabled: true });
    expect(observer(scripting)?.matches).toEqual(['https://forum.example/*']);
    // The editor only accepts match patterns; looser @include rules arrive with older records and backup imports
    // (restored through syncAllRegisteredScripts). Next to a valid pattern the script stays registered, and route
    // changes still run it on the glob's or regex's URLs through matchesUrlRules.
    const legacy = await manager.saveScript({ name: 'Legacy', matchRules: ['https://legacy.example/*'], js: 'void 0;', enabled: true });
    const storeWithRules = async (matchRules: string[]) => {
      const row = await db.getRecord('scripts', legacy.id);
      await db.putRecord('scripts', { ...row, matchRules } as NonNullable<typeof row>);
      await manager.syncAllRegisteredScripts();
    };
    const everySite = ['http://*/*', 'https://*/*'];

    await storeWithRules(['https://legacy.example/*', '*example.com/app*']);
    expect([...(observer(scripting)?.matches ?? [])].sort()).toEqual(everySite);
    await storeWithRules(['https://legacy.example/*']);
    expect([...(observer(scripting)?.matches ?? [])].sort()).toEqual(['https://forum.example/*', 'https://legacy.example/*']);
    await storeWithRules(['https://legacy.example/*', '/^https:\\/\\/app\\.example\\.org\\//']);
    expect([...(observer(scripting)?.matches ?? [])].sort()).toEqual(everySite);
  });

  it('skips the observer sync when a write leaves the enabled flag and rules alone', async () => {
    const { manager, scripting, db } = await makeManager();
    const saved = await manager.saveScript({ name: 'Forum', matchRules: ['https://forum.example/*'], js: 'void 0;', enabled: true });
    const reads = vi.spyOn(db, 'getAllRecords');
    const lookups = scripting.api.getRegisteredContentScripts.mock.calls.length;
    await manager.updateScript(saved.id, { name: 'Forum renamed' });
    // Same enabled flag and rules: neither a store read nor a Chrome call.
    expect(reads.mock.calls.filter(([store]) => store === 'scripts')).toHaveLength(0);
    expect(scripting.api.getRegisteredContentScripts.mock.calls.length).toBe(lookups);
    await manager.updateScript(saved.id, { matchRules: ['https://forum.example/*', 'https://two.example/*'] });
    expect([...(observer(scripting)?.matches ?? [])].sort()).toEqual(['https://forum.example/*', 'https://two.example/*']);
  });
});
