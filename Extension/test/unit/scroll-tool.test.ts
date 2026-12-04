// scroll through the real registry: works without user scripts, takes an optional container ref scoped to the tab's
// last interactive read, is a read (no card in Ask mode, not handed over on checkout pages, refused by a site Block),
// and its receipt says how far it moved, whether it reached the end and whether new content appeared.

import { describe, expect, it, vi } from 'vitest';
import { buildAgentSystemPrompt } from '@/background/agent-loop';
import { type ToolConfirmationInput, type ToolExecutionContext, ToolRegistry } from '@/background/tool-registry';
import { type ChromeToolsApi, createInPageToolGroup } from '@/background/tools';
import { en } from '@/shared/locales/en';
import { zhCN } from '@/shared/locales/zh-CN';
import { zhTW } from '@/shared/locales/zh-TW';
import { classifyToolAction } from '@/shared/tools/action-class';
import { getBuiltInToolDefinition } from '@/shared/tools/tool-definitions';
import type { AgentMode, SiteRule } from '@/shared/types';

const PAGE_URL = 'https://shop.example.com/products';

const MOVED = {
  moved: 900,
  direction: 'down',
  viewport: 1000,
  above: 900,
  below: 3100,
  atEnd: false,
  newContent: false,
  elementsBefore: 120,
  elementsAfter: 120,
  heightBefore: 5000,
  heightAfter: 5000,
  url: PAGE_URL
};

function setup(options: { mode?: AgentMode; rule?: SiteRule; liveUrl?: string; result?: Record<string, unknown> } = {}) {
  const sent: Array<{ action: string; payload?: Record<string, unknown> }> = [];
  const liveUrl = options.liveUrl ?? PAGE_URL;
  const sendMessage = vi.fn(async (_tabId: number, raw: unknown) => {
    const msg = raw as { action: string; payload?: Record<string, unknown> };
    sent.push(msg);
    if (msg.action === 'pageBridge.ping') {
      return { success: true, data: { ready: true } };
    }
    if (msg.action === 'pageBridge.readPage') {
      const data = {
        url: liveUrl,
        title: 'Shop',
        lang: 'en',
        mode: 'interactive',
        content: '[1]<div> scrolls: 0.0 pages above, 4.0 below',
        truncated: false
      };
      return { success: true, data: { ...data, totalChars: 20, linksCount: 0, snapshot: {}, refScope: 'scope-1' } };
    }
    return { success: true, data: options.result ?? MOVED };
  });
  const chromeApi: ChromeToolsApi = {
    tabs: { get: vi.fn(async () => ({ id: 10, url: PAGE_URL, active: true })), sendMessage }
  };
  const registry = new ToolRegistry({ tabUrls: async () => [liveUrl] });
  registry.registerGroup(createInPageToolGroup({ chrome: chromeApi }));
  const ask = vi.fn(async (_input: ToolConfirmationInput) => true);
  const ctx = {
    taskId: 't-scroll',
    stepNumber: 1,
    tabId: 10,
    origin: 'typed',
    pageContext: { tabId: 10, url: PAGE_URL, title: 'Shop', host: 'shop.example.com', kind: 'ordinaryPage' },
    limits: {
      agentMode: options.mode ?? 'auto',
      agentSaveScriptsWithoutAsking: false,
      browserAgentTruncationLimit: 20_000,
      ...(options.rule ? { siteRules: { 'example.com': options.rule } } : {})
    },
    signal: new AbortController().signal,
    budget: { topicReadsUsed: 0, maxTopicReads: 5 },
    askConfirmation: ask,
    recordAudit: vi.fn(async () => undefined),
    broadcast: vi.fn(async () => undefined),
    collectKnownSecrets: () => [],
    collectKnownCookies: async () => []
  } as unknown as ToolExecutionContext;
  const actions = (action: string) => sent.filter(m => m.action === action);
  const readInteractive = () => registry.dispatch({ id: 'r1', name: 'read_page', arguments: { mode: 'interactive' } }, ctx);
  const call = (args: Record<string, unknown>) => registry.dispatch({ id: 'scroll-1', name: 'scroll', arguments: args }, ctx);
  return { ask, sent, actions, readInteractive, call };
}

describe('scroll tool', () => {
  it('scrolls the page without a ref (no interactive read needed) and returns an untrusted receipt', async () => {
    const t = setup();
    const res = await t.call({ direction: 'down' });
    expect(res.result.isError).toBe(false);
    expect(t.actions('pageBridge.scroll')[0]?.payload).toEqual({ direction: 'down', amount: 'page' });
    expect(res.result.content).toContain('<untrusted_web_content tool="scroll">');
    expect(res.result.content).toContain('scrolled: down 900 px (0.9 screens) on the page');
    expect(res.result.content).toContain('position: 0.9 screens above, 3.1 below');
    expect(res.result.content).toContain('new content: none within 1 s');
    expect(res.result.content).toContain(`url: ${PAGE_URL}`);
    expect(res.result.summary).toBe('Scrolled down');
  });

  it('says when new content appeared, with the counts, so a lazy-loading list is read by scrolling again', async () => {
    const result = { ...MOVED, newContent: true, elementsAfter: 180, heightAfter: 6500, below: 4600 };
    const res = await setup({ result }).call({ direction: 'down', amount: 'to_end' });
    expect(res.result.content).toContain('new content: yes (elements 120 → 180, height 5000 → 6500 px); scroll again for more');
    expect(res.result.summary).toBe('Scrolled down (new content)');
  });

  it('says it reached the end, and that nothing moved when already there', async () => {
    const result = { ...MOVED, moved: 0, below: 0, atEnd: true };
    const res = await setup({ result }).call({ direction: 'down', amount: 'page' });
    expect(res.result.content).toContain('scrolled: 0 px (already at the end)');
    expect(res.result.content).toContain('reached the end: yes');
    const up = await setup({ result: { ...MOVED, direction: 'up', above: 0, atEnd: true } }).call({ direction: 'up', amount: 'to_top' });
    expect(up.result.content).toContain('reached the top: yes');
  });

  it('says when the page itself does not scroll and how to scroll a container instead', async () => {
    const res = await setup({ result: { ...MOVED, moved: 0, above: 0, below: 0, atEnd: true, pageScrolls: false } }).call({
      direction: 'down'
    });
    expect(res.result.content).toMatch(/the page itself does not scroll/);
    expect(res.result.content).toMatch(/scrolls:.*pass that container's ref/);
  });

  it('with a container ref, passes the tab’s ref scope; with no interactive read yet it fails closed', async () => {
    const t = setup({ result: { ...MOVED, container: true } });
    const early = await t.call({ direction: 'down', ref: 1 });
    expect(early.result.content).toContain('UNKNOWN_REF');
    expect(t.actions('pageBridge.scroll')).toHaveLength(0);
    await t.readInteractive();
    const res = await t.call({ direction: 'up', amount: 'half', ref: 1 });
    expect(t.actions('pageBridge.scroll')[0]?.payload).toEqual({ direction: 'up', amount: 'half', ref: 1, scope: 'scope-1' });
    expect(res.result.content).toContain('on the container (ref 1)');
  });

  it('is a read: no card in Ask mode, not handed over on a checkout or sign-in page', async () => {
    const t = setup({ mode: 'ask', liveUrl: 'https://shop.example.com/checkout' });
    const res = await t.call({ direction: 'down' });
    expect(t.ask).not.toHaveBeenCalled();
    expect(res.result.isError).toBe(false);
    expect(classifyToolAction('scroll', { direction: 'down' }, { pageUrl: 'https://shop.example.com/checkout' })).toBe('read');
    expect(classifyToolAction('scroll', { direction: 'down' }, { pageUrl: 'https://example.com/login' })).toBe('read');
  });

  it('a site Block refuses it without touching the page', async () => {
    const t = setup({ rule: 'block' });
    const res = await t.call({ direction: 'down' });
    expect(res.result.content).toMatch(/blocked the agent on example\.com/);
    expect(t.sent.filter(m => m.action !== 'pageBridge.ping')).toHaveLength(0);
  });

  it('rejects a bad direction or amount through the schema', async () => {
    const t = setup();
    expect((await t.call({ direction: 'left' })).result.isError).toBe(true);
    expect((await t.call({ direction: 'down', amount: 'lots' })).result.isError).toBe(true);
    expect(t.actions('pageBridge.scroll')).toHaveLength(0);
  });
});

describe('the model knows how to scroll', () => {
  it('the tool description names the arguments, the receipt and that run_js and keys are not needed', () => {
    const def = getBuiltInToolDefinition('scroll');
    expect(def?.description).toMatch(/read_page mode 'interactive'/);
    expect(def?.description).toMatch(/The receipt says/);
    expect(def?.description).toMatch(/run_js is not needed/);
    expect(def?.description).toMatch(/press_key.*does not scroll/);
    const schema = def?.inputSchema as { properties: Record<string, { enum?: string[] }>; required: string[] };
    expect(schema.properties.direction?.enum).toEqual(['down', 'up']);
    expect(schema.properties.amount?.enum).toEqual(['page', 'half', 'to_end', 'to_top']);
    expect(schema.required).toEqual(['direction']);
    expect(getBuiltInToolDefinition('run_js')?.description).toMatch(/To scroll, use scroll/);
  });

  it('the system prompt says to scroll with scroll, not run_js or keys, when it is registered', () => {
    const prompt = buildAgentSystemPrompt({ registeredToolNames: ['read_page', 'run_js', 'click', 'scroll'] });
    expect(prompt).toContain(
      'To see more of the page or of a scrolling container (lazy-loading lists load more as you go), use `scroll` and repeat it until its receipt says the end was reached and no new content appeared; keys do not scroll and `run_js` is not needed for it.'
    );
    expect(buildAgentSystemPrompt({ registeredToolNames: ['read_page', 'run_js', 'click'] })).not.toContain('`scroll`');
  });

  it('the step row says what happened in en, zh-CN and zh-TW', () => {
    expect(en['sidepanel.tool.verb.scroll']).toBe('Scrolled the page');
    expect(zhCN['sidepanel.tool.verb.scroll']).toBe('已滚动页面');
    expect(zhTW['sidepanel.tool.verb.scroll']).toBe('已捲動頁面');
  });
});
