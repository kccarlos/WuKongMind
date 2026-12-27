// @vitest-environment happy-dom

// What the voice is told when the user stops a hand-off, from end to end: the real page reader and page actions on a real
// page, the real registry, agent loop and task service. Only the model is a script.

import 'fake-indexeddb/auto';
import { runInThisContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskService } from '@/background/task-service';
import { ToolRegistry } from '@/background/tool-registry';
import { registerAllM3Tools } from '@/background/tools';
import type { ChromeToolsApi } from '@/background/tools/page-bridge-client';
import { createPageToolsGroup, type PageToolClientLike } from '@/background/tools/page-tools';
import { registerM5VoiceExtensions } from '@/background/voice-bridge';
import type { WatchScheduler } from '@/background/watch-scheduler';
import { handlePageBridgeMessage, resetPageBridgeState } from '@/content/page-bridge-core';
import type { ProviderRegistry } from '@/services/ai/provider-registry';
import { createSiteRegistry } from '@/services/sites/site-registry';
import { ConfigStore } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import { WorkspaceStore } from '@/services/storage/workspace-store';
import type { AIRequest, AIStreamEvent, PageContext } from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';

const TAB = 42;
const ROW = 50;

/** A step of the scripted model: a click on the button with this text, or another tool call. */
type Step = string | { name: string; arguments: Record<string, unknown> };
const SITE_TOOL: Step = { name: 'page_tool_call', arguments: { name: 'site.subscribe', arguments: {} } };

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
      '<h1>Newsletter</h1><button id="weekly">Weekly</button><button id="monthly">Monthly</button><button id="save">Save choice</button><input id="email"><p id="out"></p>';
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

  /** Each hand-off reads the page, takes these steps one after the other, and then the model thinks until it is stopped. */
  async function setup(options: { steps: readonly (readonly Step[])[]; answerLost?: string }) {
    const thinking = options.steps.map(() => Promise.withResolvers<void>());
    const cards = options.steps.map(() => Promise.withResolvers<string>());
    let cardsShown = 0;
    const answerLost = Promise.withResolvers<void>();
    const tab = { id: TAB, url: location.href, title: 'Newsletter', active: true };
    const updated = new Set<(tabId: number, change: { status: string }) => void>();
    const loaded = () => {
      for (const listener of updated) {
        listener(TAB, { status: 'complete' });
      }
    };
    const chromeApi = {
      userScripts: {
        getScripts: async () => [],
        execute: async ({ js }: { js: { code: string }[] }) => [{ frameId: 0, result: await runInThisContext(js[0]?.code ?? '') }]
      },
      dom: { openOrClosedShadowRoot: (el: Element) => el.shadowRoot },
      tabs: {
        get: async () => tab,
        query: async () => [tab],
        onUpdated: {
          addListener: (listener: (tabId: number, change: { status: string }) => void) => updated.add(listener),
          removeListener: (listener: (tabId: number, change: { status: string }) => void) => updated.delete(listener)
        },
        update: async (_tabId: number, { url }: { url: string }) => {
          tab.url = url;
          loaded();
        },
        reload: async () => loaded(),
        sendMessage: async (_tabId: number, message: unknown) => {
          const answer = await handlePageBridgeMessage(message);
          const isClick = (message as { action?: string }).action === 'pageBridge.click';
          if (isClick && options.answerLost && document.getElementById('out')?.textContent?.endsWith(options.answerLost)) {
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
    await configStore.updateSafety({ agentMode: 'auto' });
    await configStore.setProviderSecret('openai', { apiKey: 'sk-test-key-123456789012345678901234' });
    const db = new WukongDatabase({ dbName: `voice_cancel_${crypto.randomUUID()}` });
    cleanups.push(() => db.delete());
    await db.open();
    const workspace = new WorkspaceStore({ db });
    const sites = createSiteRegistry();
    const registry = new ToolRegistry();
    registerAllM3Tools(registry, { chrome: chromeApi as unknown as ChromeToolsApi, watchScheduler: {} as WatchScheduler });

    // The page's own tool: once called, it never answers.
    const siteToolCalled = Promise.withResolvers<void>();
    const siteTool = {
      prefixedName: 'site.subscribe',
      source: 'site',
      ownerId: null,
      name: 'subscribe',
      description: 'Subscribes',
      schemaCoverage: 'noSchema',
      annotations: { readOnlyHint: false, untrustedContentHint: false, consequentialHint: false }
    };
    const pageToolClient = {
      getTabMeta: async () => tab,
      collectTools: async () => ({ tools: [siteTool], droppedCount: 0, nativeModelContextDetected: true, siteCount: 1, scriptCount: 0 }),
      callTool: (_tabId: number, _target: unknown, _args: unknown, { signal }: { signal?: AbortSignal } = {}) => {
        siteToolCalled.resolve();
        return new Promise<never>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')), { once: true });
        });
      }
    } as unknown as PageToolClientLike;
    registry.registerGroup(
      createPageToolsGroup({
        pageToolClient,
        listMatchingScripts: async () => [],
        reportLearningOutcome: async () => ({ ok: false, error: 'unused', summary: 'unused' })
      })
    );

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
        const step = options.steps[run]?.[turn - 1];
        if (turn > 0 && step === undefined) {
          thinking[run]?.resolve();
          await new Promise<never>((_resolve, reject) => {
            request.signal?.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')), { once: true });
          });
        }
        const call =
          step === undefined
            ? { name: 'read_page', arguments: { mode: 'interactive' } }
            : typeof step === 'string'
              ? { name: 'click', arguments: { ref: refOf(request, step) } }
              : step;
        yield { type: 'tool_call', call: { id: `${id}-${turn}`, ...call } };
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
      resolvePageContext: async () => pageContext,
      broadcast: async event => {
        if (event.action === 'confirmationRequested') {
          cards[cardsShown]?.resolve(event.request.requestId);
          cardsShown += 1;
        }
      }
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
      card: (shown: number) => cards[shown]?.promise,
      allow: (requestId = '') => taskService.resolveConfirmation(requestId, true),
      siteToolCalled: siteToolCalled.promise
    };
  }

  it('names what was clicked, so the voice can tell which part of the request is left', async () => {
    const t = await setup({ steps: [['Weekly']] });
    await t.handOff('Choose weekly and save it');
    await t.thinking(0);
    const report = await t.cancel();
    expect(document.getElementById('out')?.textContent).toBe(' weekly');
    expect(report).toContain('- click: Click “Weekly”: Clicked');
    expect(report).not.toContain('Save choice');
    expect(report).not.toContain('may or may not have taken effect');
  });

  it('says that a click under way may have taken effect, by name', async () => {
    const t = await setup({ steps: [['Weekly', 'Save choice']], answerLost: 'save' });
    await t.handOff('Choose weekly and save it');
    await t.answerLost;
    const report = await t.cancel();
    expect(document.getElementById('out')?.textContent).toBe(' weekly save');
    expect(report).toContain('may or may not have taken effect:\n- Click “Save choice”\n');
    expect(report).toContain('- click: Click “Weekly”: Clicked');
  });

  it('ends every address before its query or fragment, and keeps other question and hash marks', async () => {
    const rename = (id: string, name: string) => {
      (document.getElementById(id) as HTMLElement).textContent = name;
    };
    rename('weekly', 'shop.example.com/reset?token=typed words');
    rename('monthly', 'Is it done? C# #1');
    rename('save', 'example.org#private part');
    const target = `${location.origin}/find?q=secret words#frag`;
    const steps: Step[] = [
      'shop.example.com',
      'Is it done?',
      { name: 'navigate', arguments: { url: target } },
      { name: 'reload_page', arguments: {} },
      'example.org'
    ];
    const t = await setup({ steps: [steps], answerLost: 'save' });
    await t.handOff('Open the pages');
    await t.answerLost;
    const report = await t.cancel();

    for (const hidden of ['token=', 'typed words', 'q=secret', 'words', '#frag', 'private part']) {
      expect(report).not.toContain(hidden);
    }
    expect(report).toContain('- click: Click “shop.example.com/reset”: Clicked');
    expect(report).toContain('- click: Click “Is it done? C# #1”: Clicked');
    expect(report).toContain(`- navigate: Navigated to ${location.origin}/find\n`);
    expect(report).toContain(`- reload_page: Reloaded ${location.origin}/find\n`);
    expect(report).toContain('may or may not have taken effect:\n- Click “example.org”\n');
  });

  it('includes what the hand-off it replaced had already done', async () => {
    const t = await setup({ steps: [['Weekly', 'Save choice'], []] });
    await t.handOff('Choose weekly, save it and tell me the price');
    await t.thinking(0);
    await t.handOff('In euros');
    await t.thinking(1);
    expect(await t.cancel()).toContain('- click: Click “Save choice”: Clicked');
  });

  it('does not take a script’s own error text for a refusal: what the script did before it threw stays reported', async () => {
    const code = "document.getElementById('email').value = 'ada@example.com'; throw 'SAVE_FAILED';";
    const t = await setup({ steps: [[{ name: 'run_js', arguments: { code } }]] });
    await t.handOff('Fill in my email');
    await t.thinking(0);
    expect(document.querySelector('input')?.value).toBe('ada@example.com');
    expect(await t.cancel()).toContain('may or may not have taken effect:\n- run_js\n');
  });

  it('keeps a click that the page noticed before the click itself was refused', async () => {
    const monthly = document.getElementById('monthly') as HTMLElement;
    monthly.addEventListener('pointerdown', () => {
      monthly.textContent = 'Monthly, chosen';
    });
    const t = await setup({ steps: [['Monthly']] });
    await t.handOff('Choose monthly');
    await t.thinking(0);
    expect(monthly.textContent).toBe('Monthly, chosen');
    expect(await t.cancel()).toContain('may or may not have taken effect:\n- Click “Monthly”\n');
  });

  it('reports a page tool, which asks in Auto mode too, only once the user allowed it and it was called', async () => {
    const t = await setup({ steps: [[SITE_TOOL], [SITE_TOOL]] });
    await t.handOff('Subscribe me');
    await t.card(0);
    const unanswered = await t.cancel();
    expect(unanswered).toContain('- read_page: ');
    expect(unanswered).not.toContain('may or may not have taken effect');

    await t.handOff('Subscribe me after all');
    await t.allow(await t.card(1));
    await t.siteToolCalled;
    expect(await t.cancel()).toContain('may or may not have taken effect:\n- page_tool_call\n');
  });
});
