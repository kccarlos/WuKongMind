// Site Block rules also cover what the user attaches on send: @ tabs, picked elements, selections and the page context.
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPageContextBlock } from '@/background/agent-loop';
import { initBackground } from '@/background/background';
import type { StartTaskInput } from '@/background/task-service';
import { WukongDatabase } from '@/services/storage/db';
import type { StoredTaskRecord } from '@/shared/types/agent';
import { wrapUntrustedWebContent } from '@/shared/tools/untrusted-content';
import { EXTENSION_PAGE_SENDER } from './_helpers/senders';

const URLS: Record<number, string> = {
  7: 'https://ok.example/page',
  8: 'https://blocked.example/other',
  9: 'https://blocked.example/current',
  10: 'https://ok.example/redirects'
};
// The URL the page bridge reports from inside the page: tab 10 landed on a blocked site, tab 7's selection sits in a blocked frame.
const BRIDGE_URLS: Record<number, string> = { 7: 'https://blocked.example/frame', 10: 'https://blocked.example/landed' };
const NOTE = 'blocked.example is blocked in WukongMind Settings > Sites; its content was not shared.';
const SECRET = 'SECRET BLOCKED SITE TEXT';

function memoryArea(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = { ...initial };
  return {
    get: async (keys?: string | string[] | null) => {
      const list = !keys ? Object.keys(store) : typeof keys === 'string' ? [keys] : keys;
      return Object.fromEntries(list.filter(k => Object.hasOwn(store, k)).map(k => [k, store[k]]));
    },
    set: async (items: Record<string, unknown>) => {
      Object.assign(store, items);
    },
    remove: async (keys: string | string[]) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
    }
  };
}

describe('site Block rules on attached content', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
    vi.restoreAllMocks();
  });

  async function setup() {
    let tab12Gets = 0;
    const sendMessage = vi.fn(async (tabId: number, request: { action: string }) =>
      request.action === 'pageBridge.selection'
        ? { success: true, data: { text: SECRET, url: BRIDGE_URLS[tabId] ?? URLS[tabId] } }
        : { success: true, data: { title: 'Other', url: BRIDGE_URLS[tabId] ?? '', content: SECRET } }
    );
    const listener = { addListener: vi.fn() };
    const fakeChrome = {
      runtime: { id: 'ext', getManifest: () => ({ version: '0.1.0' }), onInstalled: listener, onStartup: listener, onMessage: listener },
      storage: {
        sync: memoryArea({
          wk_sync_general: { termsVersionAccepted: 1, locale: 'en', theme: 'system', readingLanguage: 'auto', developerMode: false },
          wk_sync_safety: { siteRules: { 'blocked.example': 'block' } }
        }),
        local: memoryArea(),
        session: memoryArea(),
        onChanged: listener
      },
      tabs: {
        // Tab 12 is on an allowed site when first asked and on a blocked one afterwards (it navigated during the read).
        get: vi.fn(async (tabId: number) => {
          const url = tabId === 12 ? (tab12Gets++ === 0 ? 'https://ok.example/start' : 'https://blocked.example/moved') : URLS[tabId];
          return { id: tabId, url, title: 'Tab', active: true, status: 'complete' };
        }),
        query: vi.fn(async () => []),
        sendMessage,
        onRemoved: listener
      },
      alarms: { onAlarm: listener, create: vi.fn(), clear: vi.fn() },
      notifications: { onClicked: listener },
      permissions: { onAdded: listener, onRemoved: listener },
      sidePanel: { setPanelBehavior: vi.fn(async () => undefined) }
    };
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const controller = initBackground({ chrome: fakeChrome as never, db });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });
    const startSpy = vi
      .spyOn(controller.taskService, 'startTask')
      .mockResolvedValue({ id: 't1', conversationId: 'c1', status: 'running', summary: {} } as unknown as StoredTaskRecord);
    const start = async (payload: Record<string, unknown>) => {
      const res = await new Promise<{ success: boolean; data?: { blockedSites?: string[] } }>(resolve => {
        controller.router({ action: 'startTask', payload }, EXTENSION_PAGE_SENDER, r => resolve(r as never));
      });
      expect(res.success).toBe(true);
      return { input: startSpy.mock.calls.at(-1)?.[0] as StartTaskInput, data: res.data };
    };
    return { start, sendMessage };
  }

  it('does not read an @ tab on a blocked site and attaches a plain note instead', async () => {
    const { start, sendMessage } = await setup();
    const { input, data } = await start({ prompt: 'Compare', tabId: 7, attachedTabs: [8] });
    expect(sendMessage.mock.calls.some(([tabId]) => tabId === 8)).toBe(false);
    expect(input.attachedContextBlock).toContain(NOTE);
    expect(input.attachedContextBlock).not.toContain(SECRET);
    expect(input.attachedContentSources ?? []).toHaveLength(0);
    expect(data?.blockedSites).toEqual(['blocked.example']);
  });

  it('does not attach an element picked on a blocked page', async () => {
    const { start } = await setup();
    const { input, data } = await start({ prompt: 'What is this?', tabId: 9, pickedElement: `<button>${SECRET}</button>` });
    expect(input.attachedContextBlock).toContain(NOTE);
    expect(input.attachedContextBlock).not.toContain(SECRET);
    expect(data?.blockedSites).toEqual(['blocked.example']);
  });

  it('does not read or attach the selection of a blocked page', async () => {
    const { start, sendMessage } = await setup();
    const { input } = await start({ prompt: 'Explain', tabId: 9, scope: 'selection' });
    expect(sendMessage.mock.calls.some(([, request]) => request.action === 'pageBridge.selection')).toBe(false);
    expect(input.attachedContextBlock).toContain(NOTE);
  });

  it('drops a context-menu selection of a blocked page from the prompt', async () => {
    const { start } = await setup();
    const { input, data } = await start({ prompt: `Explain this:\n\n${wrapUntrustedWebContent('selection', SECRET)}`, tabId: 9 });
    expect(input.prompt).not.toContain(SECRET);
    expect(input.prompt).toContain(NOTE);
    expect(data?.blockedSites).toEqual(['blocked.example']);
  });

  it('still attaches content from sites that are not blocked', async () => {
    const { start } = await setup();
    const { input, data } = await start({ prompt: 'What is this?', tabId: 7, pickedElement: '<b>fine</b>' });
    expect(input.attachedContextBlock).toContain('<b>fine</b>');
    expect(data?.blockedSites).toBeUndefined();
  });

  it('checks an @ tab again on the URL the read reports (the tab moved to a blocked site)', async () => {
    const { start } = await setup();
    const { input, data } = await start({ prompt: 'Compare', tabId: 7, attachedTabs: [10] });
    expect(input.attachedContextBlock).toContain(NOTE);
    expect(input.attachedContextBlock).not.toContain(SECRET);
    expect(input.attachedContentSources ?? []).toHaveLength(0);
    expect(data?.blockedSites).toEqual(['blocked.example']);
  });

  it('checks an @ tab again after the read when the read reports no URL', async () => {
    const { start } = await setup();
    const { input } = await start({ prompt: 'Compare', tabId: 7, attachedTabs: [12] });
    expect(input.attachedContextBlock).toContain(NOTE);
    expect(input.attachedContextBlock).not.toContain(SECRET);
  });

  it('checks the selection on the URL it was read from, not the tab URL', async () => {
    const { start } = await setup();
    const { input } = await start({ prompt: 'Explain', tabId: 7, scope: 'selection' });
    expect(input.attachedContextBlock).toContain(NOTE);
    expect(input.attachedContextBlock).not.toContain(SECRET);
  });

  it('checks a picked element on the page it was picked from, even after the tab moved to an allowed site', async () => {
    const { start } = await setup();
    const { input, data } = await start({
      prompt: 'What is this?',
      tabId: 7,
      pickedElement: `<b>${SECRET}</b>`,
      pickedElementUrl: 'https://mail.blocked.example/inbox'
    });
    expect(input.attachedContextBlock).toContain(NOTE);
    expect(input.attachedContextBlock).not.toContain(SECRET);
    expect(data?.blockedSites).toEqual(['blocked.example']);
  });

  it('drops a context-menu quote from a blocked frame, even when the user edited it', async () => {
    const { start } = await setup();
    const { input, data } = await start({
      prompt: `> ${SECRET} (edited)\n\nWhat does this mean?`,
      tabId: 7,
      entrySourceUrls: ['https://ok.example/page', 'https://blocked.example/frame']
    });
    expect(input.prompt).not.toContain(SECRET);
    expect(input.prompt).toContain('What does this mean?');
    expect(input.prompt).toContain(NOTE);
    expect(data?.blockedSites).toEqual(['blocked.example']);
  });

  it('keeps a context-menu quote from an allowed page when the tab later moved to a blocked site', async () => {
    const { start } = await setup();
    const { input } = await start({
      prompt: `Explain:\n\n${wrapUntrustedWebContent('selection', 'fine words')}`,
      tabId: 9,
      entrySourceUrls: ['https://ok.example/page']
    });
    expect(input.prompt).toContain('fine words');
  });

  it('treats blob: and filesystem: URLs as their inner site', () => {
    for (const url of ['blob:https://blocked.example/0b1c', 'filesystem:https://blocked.example/temporary/a.txt']) {
      const block = buildPageContextBlock({
        pageContext: { url, title: SECRET, host: '', kind: 'ordinaryPage' },
        siteRules: { 'blocked.example': 'block' }
      });
      expect(block).not.toContain(SECRET);
      expect(block).toContain(NOTE);
    }
  });

  it('keeps the title and URL path of a blocked current page out of the page context and says why', () => {
    const block = buildPageContextBlock({
      pageContext: { url: `${URLS[9]}?q=private`, title: SECRET, host: 'blocked.example', kind: 'ordinaryPage' },
      siteRules: { 'blocked.example': 'block' }
    });
    expect(block).not.toContain(SECRET);
    expect(block).toContain(NOTE);
    expect(block).toContain('- Site: blocked.example');
    expect(block).not.toContain('/current');
    expect(block).not.toContain('private');
  });
});
