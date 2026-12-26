// @vitest-environment happy-dom

// What the voice is told when the user stops a hand-off, from end to end: the real page reader and page actions on a real
// page, the real registry, agent loop and task service. Only the model is a script.

import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskService } from '@/background/task-service';
import { ToolRegistry } from '@/background/tool-registry';
import { registerAllM3Tools } from '@/background/tools';
import type { ChromeToolsApi } from '@/background/tools/page-bridge-client';
import { registerM5VoiceExtensions } from '@/background/voice-bridge';
import type { WatchScheduler } from '@/background/watch-scheduler';
import { handlePageBridgeMessage, resetPageBridgeState } from '@/content/page-bridge-core';
import type { ProviderRegistry } from '@/services/ai/provider-registry';
import { createSiteRegistry } from '@/services/sites/site-registry';
import { ConfigStore } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import { WorkspaceStore } from '@/services/storage/workspace-store';
import type { AgentMode, AIRequest, AIStreamEvent, PageContext } from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';

const TAB = 42;
const ROW = 50;

/** The number the page reader gave this button, from what the model was sent. */
function refOf(request: AIRequest, label: string): number {
  const lines = request.messages
    .flatMap(message => (Array.isArray(message.content) ? message.content : []))
    .flatMap(part => (part.type === 'tool_result' ? String(part.content).split('\n') : []));
  const ref = lines.findLast(line => line.includes(label) && /\[\d+\]/.test(line))?.match(/\[(\d+)\]/)?.[1];
  if (!ref) {
    throw new Error(`No ref for ${label} in:\n${lines.join('\n')}`);
  }
  return Number(ref);
}

describe('the report of a stopped hand-off', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    document.body.innerHTML =
      '<h1>Newsletter</h1><button id="weekly">Weekly</button><button id="monthly">Monthly</button><button id="save">Save choice</button><p id="out"></p>';
    const out = document.getElementById('out') as HTMLElement;
    const buttons = [...document.querySelectorAll('button')];
    for (const button of buttons) {
      button.addEventListener('click', () => {
        out.append(` ${button.id}`);
      });
    }
    // One button per row, so that each is hit at its own centre.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const row = Math.max(0, buttons.indexOf(this as HTMLButtonElement));
      return new DOMRect(0, row * ROW, 100, 40);
    });
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: (_x: number, y: number) => buttons[Math.floor(y / ROW)] ?? null
    });
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
    resetPageBridgeState(document);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** Each hand-off reads the page, clicks these buttons one after the other, and then the model thinks until it is stopped. */
  async function setup(options: { clicks: readonly (readonly string[])[]; mode?: AgentMode; answerLost?: string }) {
    const thinking = options.clicks.map(() => Promise.withResolvers<void>());
    const answerLost = Promise.withResolvers<void>();
    const tab = { id: TAB, url: location.href, title: 'Newsletter', active: true };
    const chromeApi = {
      dom: { openOrClosedShadowRoot: (el: Element) => el.shadowRoot },
      tabs: {
        get: async () => tab,
        query: async () => [tab],
        sendMessage: async (_tabId: number, message: unknown) => {
          const before = document.getElementById('out')?.textContent;
          const answer = await handlePageBridgeMessage(message);
          const clicked = document.getElementById('out')?.textContent?.slice(before?.length ?? 0).trim();
          if (options.answerLost && clicked === options.answerLost) {
            answerLost.resolve();
            return new Promise<never>(() => undefined);
          }
          return answer;
        }
      }
    };
    vi.stubGlobal('chrome', chromeApi);

    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({ ...storage, debounceMs: 0 });
    await configStore.updateGeneral({ termsVersionAccepted: 1 });
    await configStore.updateSafety({ agentMode: options.mode ?? 'auto' });
    await configStore.setProviderSecret('openai', { apiKey: 'sk-test-key-123456789012345678901234' });
    const db = new WukongDatabase({ dbName: `voice_cancel_${crypto.randomUUID()}` });
    cleanups.push(() => db.delete());
    await db.open();
    const workspace = new WorkspaceStore({ db });
    const sites = createSiteRegistry();
    const registry = new ToolRegistry();
    registerAllM3Tools(registry, { chrome: chromeApi as unknown as ChromeToolsApi, watchScheduler: {} as WatchScheduler });

    const turns = new Map<string, number>();
    const providers = {
      resolveRole: async () => ({
        role: 'agent',
        selection: { providerId: 'openai', modelId: 'gpt-4o' },
        fallbackFromSummary: false,
        supportsToolCalling: true,
        supportsImageInput: false,
        ready: true
      }),
      supportsImageInput: () => false,
      async *streamChat(request: AIRequest): AsyncGenerator<AIStreamEvent> {
        const id = request.taskId ?? '';
        const turn = turns.get(id) ?? 0;
        turns.set(id, turn + 1);
        const run = [...turns.keys()].indexOf(id);
        const label = options.clicks[run]?.[turn - 1];
        if (turn > 0 && label === undefined) {
          thinking[run]?.resolve();
          await new Promise<never>((_resolve, reject) => {
            request.signal?.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')), { once: true });
          });
        }
        yield {
          type: 'tool_call',
          call:
            label === undefined
              ? { id: `${id}-read`, name: 'read_page', arguments: { mode: 'interactive' } }
              : { id: `${id}-${turn}`, name: 'click', arguments: { ref: refOf(request, label) } }
        };
        yield { type: 'done' };
      }
    } as unknown as ProviderRegistry;

    const pageContext: PageContext = {
      tabId: TAB,
      url: location.href,
      title: 'Newsletter',
      host: location.host,
      kind: 'ordinaryPage'
    };
    const taskService = new TaskService({
      db,
      configStore,
      workspace,
      providers,
      sites,
      toolRegistry: registry,
      resolvePageContext: async () => pageContext
    });
    const ext = registerM5VoiceExtensions({
      chrome: chromeApi as unknown as ChromeToolsApi,
      db,
      configStore,
      workspace,
      providers,
      sites,
      toolRegistry: registry,
      taskService,
      broadcast: async () => undefined,
      sendVoiceEvent: async () => undefined,
      resolvePageContext: async () => pageContext,
      collectKnownCookies: async () => []
    });
    cleanups.push(async () => {
      ext.dispose();
      await taskService.waitForIdle();
    });

    const voice = async (args: Record<string, unknown>): Promise<string> => {
      const signal = new AbortController().signal;
      const ctx = { sessionId: 'sess-stop', tabId: TAB, pageContext, signal, taskService, registry };
      return (await registry.dispatchVoice('hand_off_to_agent', args, ctx)).spokenResult;
    };
    return {
      handOff: (request: string) => voice({ request }),
      cancel: () => voice({ action: 'cancel' }),
      thinking: (run: number) => thinking[run]?.promise,
      answerLost: answerLost.promise,
      taskService
    };
  }

  it('names what was clicked, so the voice can tell which part of the request is left', async () => {
    const t = await setup({ clicks: [['Weekly']] });
    await t.handOff('Choose weekly and save it');
    await t.thinking(0);
    const report = await t.cancel();
    expect(document.getElementById('out')?.textContent).toBe(' weekly');
    expect(report).toContain('- click: Click “Weekly”: Clicked');
    expect(report).not.toContain('Save choice');
    expect(report).not.toContain('may or may not have taken effect');
  });

  it('says that a click under way may have taken effect, by name', async () => {
    const t = await setup({ clicks: [['Weekly', 'Save choice']], answerLost: 'save' });
    await t.handOff('Choose weekly and save it');
    await t.answerLost;
    const report = await t.cancel();
    expect(document.getElementById('out')?.textContent).toBe(' weekly save');
    expect(report).toContain('may or may not have taken effect:\n- Click “Save choice”\n');
    expect(report).toContain('- click: Click “Weekly”: Clicked');
  });

  it('includes what the hand-off it replaced had already done', async () => {
    const t = await setup({ clicks: [['Weekly', 'Save choice'], []] });
    await t.handOff('Choose weekly, save it and tell me the price');
    await t.thinking(0);
    await t.handOff('In euros');
    await t.thinking(1);
    expect(await t.cancel()).toContain('- click: Click “Save choice”: Clicked');
  });

  it('says that a step waiting for permission was not done', async () => {
    const t = await setup({ clicks: [['Save choice']], mode: 'ask' });
    await t.handOff('Save it');
    await vi.waitFor(async () => expect((await t.taskService.listTasks())[0]?.status).toBe('waiting_user_action'));
    const report = await t.cancel();
    expect(document.getElementById('out')?.textContent).toBe('');
    expect(report).toContain('It was waiting for the user at a card ("Click “Save choice”"); the Agent had not done that.');
    expect(report).not.toContain('may or may not have taken effect');
  });
});
