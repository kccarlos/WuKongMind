import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window } from 'happy-dom';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOCAL_CONSENT_STATE,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG
} from '@/shared/types/config';
import { LOCALES } from '@/shared/locales/i18n';
import type { SidePanelChromeApiLike } from '@/sidepanel/rpc';
import { initSidePanel } from '@/sidepanel/sidepanel';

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

const mount = async () => {
  const win = new Window();
  win.document.write(HTML);
  const doc = win.document as unknown as Document;
  const chromeMock: SidePanelChromeApiLike = {
    runtime: {
      id: 'ext-new-convo',
      sendMessage: vi.fn(async (msg: unknown) => {
        const { action } = msg as { action: string };
        if (action === 'getConfig') {
          return { success: true, data: config };
        }
        const lists: Record<string, unknown> = {
          listScripts: { scripts: [] },
          listMenuCommands: { commands: [] },
          listTasks: { tasks: [] },
          listConversations: { conversations: [] },
          listPendingConfirmations: { confirmations: [] },
          listPendingScriptApprovals: { approvals: [] },
          checkUserScripts: { available: true }
        };
        if (action === 'getPageContext') {
          return {
            success: true,
            data: { url: 'https://example.com', title: 'Ex', host: 'example.com', kind: 'ordinaryPage', adapter: null }
          };
        }
        return { success: true, data: lists[action] ?? {} };
      }),
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
    }
  };
  const handle = initSidePanel({ doc, search: '?tabId=5', chrome: chromeMock, hasHostPermissionFn: async () => true });
  await handle.ready;
  return { win, doc, handle };
};

const altN = (doc: Document, init: Record<string, unknown> = {}) => {
  const event = new (doc.defaultView as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent('keydown', {
    key: 'n',
    code: 'KeyN',
    altKey: true,
    bubbles: true,
    cancelable: true,
    ...init
  });
  doc.dispatchEvent(event);
  return event;
};

describe('new conversation in the header', () => {
  it('has a labelled icon button before History that exposes its shortcut', async () => {
    const { doc, handle, win } = await mount();
    const btn = doc.querySelector<HTMLButtonElement>('[data-testid="new-conversation-btn"]');
    expect(btn).not.toBeNull();
    expect(btn?.getAttribute('aria-label')).toBe('New conversation');
    expect(btn?.getAttribute('aria-keyshortcuts')).toBe('Alt+N');
    expect(btn?.title).toMatch(/^New conversation \((Alt\+N|⌥N)\)$/);
    expect(btn?.querySelector('svg')).not.toBeNull();
    const history = doc.querySelector('[data-testid="history-btn"]') as Node;
    expect((btn as Node).compareDocumentPosition(history) & 4).toBeTruthy(); // history follows
    expect(btn?.nextElementSibling).toBe(history);
    handle.dispose();
    void win.close();
  });

  it('keeps the item in the … menu', async () => {
    const { doc, handle, win } = await mount();
    (doc.getElementById('overflow-menu-btn') as HTMLButtonElement).click();
    const labels = Array.from(doc.querySelectorAll('#overflow-menu button')).map(b => b.textContent);
    expect(labels).toContain('New conversation');
    handle.dispose();
    void win.close();
  });

  it('click focuses the composer', async () => {
    const { doc, handle, win } = await mount();
    const input = doc.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]') as HTMLTextAreaElement;
    (doc.querySelector('[data-testid="history-btn"]') as HTMLButtonElement).focus();
    expect(doc.activeElement).not.toBe(input);
    (doc.querySelector('[data-testid="new-conversation-btn"]') as HTMLButtonElement).click();
    expect(doc.activeElement).toBe(input);
    handle.dispose();
    void win.close();
  });

  it('Alt+N starts one, focuses the composer and is swallowed; other chords and IME are ignored', async () => {
    const { doc, handle, win } = await mount();
    const input = doc.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]') as HTMLTextAreaElement;
    (doc.querySelector('[data-testid="history-btn"]') as HTMLButtonElement).focus();
    expect(altN(doc, { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(altN(doc, { shiftKey: true }).defaultPrevented).toBe(false);
    expect(altN(doc, { isComposing: true }).defaultPrevented).toBe(false);
    expect(doc.activeElement).not.toBe(input);
    expect(altN(doc).defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(input);
    handle.dispose();
    expect(altN(doc).defaultPrevented).toBe(false); // listener removed on dispose
    void win.close();
  });

  it('has the label in en, zh-CN and zh-TW', () => {
    for (const locale of ['en', 'zh-CN', 'zh-TW'] as const) {
      expect(LOCALES[locale]['sidepanel.newConversation'], locale).toBeTruthy();
      expect(LOCALES[locale]['sidepanel.newConversationHover'], locale).toContain('{shortcut}');
    }
  });
});
