import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOCAL_CONSENT_STATE,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG
} from '@/shared/types/config';
import type { SidePanelChromeApiLike } from '@/sidepanel/rpc';
import { initSidePanel } from '@/sidepanel/sidepanel';

// Following the active tab must stay cheap: every message wakes the service worker.

const ROOT = resolve(import.meta.dirname, '..', '..');
const HTML = readFileSync(resolve(ROOT, 'src/sidepanel/sidepanel.html'), 'utf8');

const config = {
  general: { ...DEFAULT_SYNC_GENERAL_CONFIG, termsVersionAccepted: 1 },
  roles: { ...DEFAULT_SYNC_ROLES_CONFIG, agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } },
  safety: { ...DEFAULT_SYNC_SAFETY_CONFIG },
  voice: { ...DEFAULT_SYNC_VOICE_CONFIG },
  consent: { ...DEFAULT_LOCAL_CONSENT_STATE },
  flags: { ...DEFAULT_LOCAL_FLAGS_STATE, onboardingCompleted: true },
  providers: { openai: { hasApiKey: true } }
};

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const mount = async (scripts: unknown[] = []) => {
  const win = new Window();
  win.document.write(HTML);
  const doc = win.document as unknown as Document;
  const sent: string[] = [];
  let activeTab = { id: 1, url: 'https://one.example/', title: 'One' };
  let onActivated: (() => void) | undefined;
  let onUpdated: ((tabId: number, info: { status?: string; title?: string }) => void) | undefined;
  let selectionWords = 0;
  let broadcast: ((msg: unknown) => void) | undefined;
  const chromeMock: SidePanelChromeApiLike = {
    runtime: {
      id: 'ext-perf-panel',
      sendMessage: vi.fn(async (msg: unknown) => {
        const { action } = msg as { action: string };
        sent.push(action);
        switch (action) {
          case 'getConfig':
            return { success: true, data: config };
          case 'getPageContext':
            return {
              success: true,
              data: {
                tabId: activeTab.id,
                url: activeTab.url,
                title: activeTab.title,
                host: new URL(activeTab.url).host,
                kind: 'ordinaryPage',
                adapter: null
              }
            };
          case 'listScripts':
            return { success: true, data: { scripts } };
          case 'listMenuCommands':
            return { success: true, data: { commands: [] } };
          case 'checkUserScripts':
            return { success: true, data: { available: true } };
          case 'getPageSelection':
            return { success: true, data: { words: selectionWords } };
          default:
            return { success: true, data: {} };
        }
      }),
      onMessage: {
        addListener: vi.fn((fn: (msg: unknown) => void) => {
          broadcast = fn;
        }),
        removeListener: vi.fn()
      }
    } as unknown as SidePanelChromeApiLike['runtime'],
    tabs: {
      query: vi.fn(async () => [{ ...activeTab, active: true } as unknown as chrome.tabs.Tab]),
      onActivated: {
        addListener: (fn: () => void) => {
          onActivated = fn;
        },
        removeListener: vi.fn()
      },
      onUpdated: {
        addListener: (fn: typeof onUpdated) => {
          onUpdated = fn;
        },
        removeListener: vi.fn()
      }
    } as unknown as SidePanelChromeApiLike['tabs']
  };
  const handle = initSidePanel({ doc, search: '', chrome: chromeMock, hasHostPermissionFn: async () => true });
  await handle.ready;
  cleanups.push(() => {
    handle.dispose();
    void win.close();
  });
  return {
    doc,
    sent,
    switchTo: (id: number) => {
      activeTab = { id, url: `https://tab${id}.example/`, title: `Tab ${id}` };
      onActivated?.();
    },
    update: (tabId: number, info: { status?: string; title?: string }) => onUpdated?.(tabId, info),
    setSelectionWords: (n: number) => {
      selectionWords = n;
    },
    broadcast: (msg: unknown) => broadcast?.(msg)
  };
};

const count = (sent: string[], action: string) => sent.filter(a => a === action).length;

describe('side panel page refresh', () => {
  it('coalesces rapid tab switches into one refresh without re-reading scripts or the selection', async () => {
    const env = await mount();
    const before = env.sent.length;
    for (let id = 2; id <= 6; id += 1) env.switchTo(id);
    await new Promise(r => setTimeout(r, 400));
    const after = env.sent.slice(before);
    expect(count(after, 'getPageContext')).toBe(1);
    expect(count(after, 'listScripts')).toBe(0);
    // No scripts at all, so no tab can have menu commands.
    expect(count(after, 'listMenuCommands')).toBe(0);
    expect(count(after, 'getPageSelection')).toBe(0);
    expect(env.doc.getElementById('site-name')?.textContent).toBe('tab6.example');

    // A finished load on the panel's tab refreshes once, too.
    const beforeLoad = env.sent.length;
    env.update(6, { status: 'complete' });
    env.update(6, { status: 'complete' });
    await new Promise(r => setTimeout(r, 400));
    expect(count(env.sent.slice(beforeLoad), 'getPageContext')).toBe(1);
    expect(count(env.sent.slice(beforeLoad), 'listScripts')).toBe(0);
  });

  it('re-reads scripts when they change and the selection when the composer gets focus', async () => {
    const env = await mount([
      {
        id: 's1',
        name: 'S',
        matchRules: ['https://tab2.example/*'],
        enabled: true,
        errors: [],
        metadata: { grants: [], excludePatterns: [] }
      }
    ]);
    const before = env.sent.length;
    env.switchTo(2);
    await new Promise(r => setTimeout(r, 400));
    expect(count(env.sent.slice(before), 'listScripts')).toBe(0);
    expect(count(env.sent.slice(before), 'listMenuCommands')).toBe(1);

    const beforeBroadcast = env.sent.length;
    env.broadcast({ action: 'userScriptsUpdated' });
    await vi.waitFor(() => expect(count(env.sent.slice(beforeBroadcast), 'listScripts')).toBeGreaterThanOrEqual(1));

    env.setSelectionWords(6);
    const input = env.doc.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]') as HTMLTextAreaElement;
    input.focus();
    const seal = env.doc.querySelector('[data-testid="composer-scope-seal"]');
    await vi.waitFor(() => expect(seal?.textContent).toMatch(/Selection \(6 words\)/));
  });
});
