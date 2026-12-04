// press_key and hover through the real registry: refs scoped to the tab's last interactive read, receipts
// and errors wrapped as untrusted page content, and the permission paths (site Block, Ask mode, Your step).

import { describe, expect, it, vi } from 'vitest';
import { type ToolConfirmationInput, type ToolExecutionContext, ToolRegistry } from '@/background/tool-registry';
import { type ChromeToolsApi, createInPageToolGroup } from '@/background/tools';
import type { AgentMode, SiteRule } from '@/shared/types';

const PAGE_URL = 'https://shop.example.com/products';

interface Setup {
  mode?: AgentMode;
  rule?: SiteRule;
  liveUrl?: string;
  target?: string;
  bridgeError?: { error: string; code: string };
  bridgeThrows?: string;
  approve?: boolean;
}

const RESULTS: Record<string, unknown> = {
  'pageBridge.pressKey': {
    events: ['keydown', 'keyup'],
    key: 'Enter',
    tag: 'input',
    submitted: true,
    url: PAGE_URL
  },
  'pageBridge.hover': { url: PAGE_URL }
};

function setup(options: Setup = {}) {
  const sent: Array<{ action: string; payload?: Record<string, unknown> }> = [];
  const liveUrl = options.liveUrl ?? PAGE_URL;
  const sendMessage = vi.fn(async (_tabId: number, raw: unknown) => {
    const msg = raw as { action: string; payload?: Record<string, unknown> };
    sent.push(msg);
    if (msg.action === 'pageBridge.ping') {
      return { success: true, data: { ready: true } };
    }
    if (msg.action === 'pageBridge.readPage') {
      const data = { url: liveUrl, title: 'Shop', lang: 'en', mode: 'interactive', content: '[1]<button>Go />', truncated: false };
      return { success: true, data: { ...data, totalChars: 20, linksCount: 0, snapshot: {}, refScope: 'scope-1' } };
    }
    if (msg.action === 'pageBridge.describeRef') {
      return { success: true, data: options.target ?? 'input email' };
    }
    if (msg.action === 'pageBridge.labelRef') {
      return { success: true, data: { role: 'textbox', name: 'Email' } };
    }
    if (options.bridgeThrows) {
      throw new Error(options.bridgeThrows);
    }
    return options.bridgeError ? { success: false, ...options.bridgeError } : { success: true, data: RESULTS[msg.action] };
  });
  const chromeApi: ChromeToolsApi = {
    tabs: {
      get: vi.fn(async () => ({ id: 10, url: PAGE_URL, ...(liveUrl === PAGE_URL ? {} : { pendingUrl: liveUrl }), active: true })),
      sendMessage
    }
  };
  const registry = new ToolRegistry({ tabUrls: async () => [liveUrl] });
  registry.registerGroup(createInPageToolGroup({ chrome: chromeApi }));
  const ask = vi.fn(async (_input: ToolConfirmationInput) => options.approve ?? true);
  const ctx = {
    taskId: 't-keys',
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
  const call = (name: string, args: Record<string, unknown>) => registry.dispatch({ id: `${name}-1`, name, arguments: args }, ctx);
  return { ctx, ask, sent, actions, readInteractive, call };
}

describe('press_key tool', () => {
  it('without a ref, presses on the focused element, judged by describeRef for Enter, and returns an untrusted receipt', async () => {
    const t = setup();
    const res = await t.call('press_key', { key: 'Enter' });
    expect(t.actions('pageBridge.describeRef')[0]?.payload).toEqual({ submit: true });
    expect(t.actions('pageBridge.pressKey')[0]?.payload).toEqual({ key: 'Enter', target: 'input email' });
    expect(res.result.isError).toBe(false);
    expect(res.result.content).toContain('<untrusted_web_content tool="press_key">');
    expect(res.result.content).toMatch(/dispatched: yes \(keydown, keyup "Enter" on <input>\)/);
    expect(res.result.content).toMatch(/submitted: yes/);
    expect(res.result.content).toContain(`url: ${PAGE_URL}`);
    expect(res.result.content).not.toContain('navigating to:');
  });

  it('adds a reacted: line, so Escape closing a dialog is visible, and says when nothing changed', async () => {
    const pressed = RESULTS['pageBridge.pressKey'];
    try {
      RESULTS['pageBridge.pressKey'] = { ...(pressed as object), key: 'Escape', reacted: 'dom' };
      const seen = await setup().call('press_key', { key: 'Escape' });
      expect(seen.result.content).toContain('reacted: yes (dom)');
      RESULTS['pageBridge.pressKey'] = { ...(pressed as object), key: 'a', reacted: 'none' };
      const quiet = await setup().call('press_key', { key: 'a' });
      expect(quiet.result.content).toContain('reacted: no change seen within 0.5 s');
    } finally {
      RESULTS['pageBridge.pressKey'] = pressed;
    }
  });

  it('says why Enter did not submit when keydown pointed the form at a checkout, consent or sign-in page', async () => {
    const pressed = RESULTS['pageBridge.pressKey'];
    const notSubmitted = 'keydown pointed the form at a checkout, consent or sign-in page; the user submits it.';
    RESULTS['pageBridge.pressKey'] = { ...(pressed as object), submitted: false, notSubmitted };
    try {
      const res = await setup().call('press_key', { key: 'Enter' });
      expect(res.result.content).toContain(`submitted: no: ${notSubmitted}`);
    } finally {
      RESULTS['pageBridge.pressKey'] = pressed;
    }
  });

  it('with a ref, passes the tab’s ref scope and modifiers; with no interactive read yet it fails closed', async () => {
    const t = setup();
    const early = await t.call('press_key', { key: 'ArrowDown', ref: 1 });
    expect(early.result.content).toContain('UNKNOWN_REF');
    expect(t.actions('pageBridge.pressKey')).toHaveLength(0);
    await t.readInteractive();
    await t.call('press_key', { key: 'a', ref: 1, modifiers: ['ctrl'] });
    expect(t.actions('pageBridge.pressKey')[0]?.payload).toEqual({
      key: 'a',
      ref: 1,
      scope: 'scope-1',
      target: 'input email',
      modifiers: ['ctrl']
    });
  });

  it('Ctrl+Enter is judged as Enter, with the form it may submit', async () => {
    const t = setup();
    await t.call('press_key', { key: 'Enter', modifiers: ['ctrl'] });
    expect(t.actions('pageBridge.describeRef')[0]?.payload).toEqual({ submit: true });
    expect(t.actions('pageBridge.pressKey')[0]?.payload).toEqual({ key: 'Enter', modifiers: ['ctrl'], target: 'input email' });
  });

  it('reports a typed bridge error wrapped as untrusted page content', async () => {
    const t = setup({ bridgeError: { error: 'Key "F5" is not supported.', code: 'UNSUPPORTED_KEY' } });
    const res = await t.call('press_key', { key: 'F5' });
    expect(res.result.isError).toBe(true);
    expect(res.result.content).toContain('<untrusted_web_content tool="press_key">');
    expect(res.result.content).toContain('Error: UNSUPPORTED_KEY: Key');
  });

  it('reports an unknown dispatch and a navigation when Enter submitted and the page unloaded', async () => {
    const t = setup({
      liveUrl: 'https://shop.example.com/thanks',
      bridgeThrows: 'The message channel closed before a response was received'
    });
    const res = await t.call('press_key', { key: 'Enter' });
    expect(res.result.isError).toBe(false);
    // Like click, a press_key receipt is for an action that watches its reaction: both lines are unknown.
    expect(res.result.content).toMatch(/dispatched: unknown\nreacted: unknown \(the page was already navigating before the key press\)/);
    expect(res.result.content).toContain('https://shop.example.com/thanks');
  });

  it('names a navigation the key press started and counts its destination as touched', async () => {
    const t = setup({ liveUrl: 'https://shop.example.com/results' });
    const res = await t.call('press_key', { key: 'Enter' });
    expect(res.result.content).toContain('navigating to: https://shop.example.com/results');
    expect(res.result.touchedUrls).toEqual([PAGE_URL, 'https://shop.example.com/results']);
  });

  it('Ask mode asks first, showing the target, and presses nothing when declined', async () => {
    const t = setup({ mode: 'ask', approve: false });
    const res = await t.call('press_key', { key: 'Enter' });
    expect(t.ask.mock.calls[0]?.[0]).toMatchObject({ kind: 'write', toolName: 'press_key' });
    expect(t.ask.mock.calls[0]?.[0].action).toEqual({ verb: 'press_key', role: 'textbox', name: 'Email', value: 'Enter' });
    expect(t.ask.mock.calls[0]?.[0].detail).toBe('');
    expect(res.result.content).toContain('declined');
    expect(t.actions('pageBridge.pressKey')).toHaveLength(0);
  });

  it.each([
    ['Enter that would submit a card form', { target: 'input name /pay cc-number Place order' }, 'your_step_payment'],
    ['a key on a sign-in page', { liveUrl: 'https://shop.example.com/login' }, 'your_step_password'],
    ['a key on a checkout page', { liveUrl: 'https://shop.example.com/checkout' }, 'your_step_payment']
  ] as const)('%s is handed over in Auto mode under Allow, never pressed', async (_label, extra, kind) => {
    const t = setup({ mode: 'auto', rule: 'allow', ...extra });
    const res = await t.call('press_key', { key: 'Enter' });
    expect(t.ask.mock.calls[0]?.[0]).toMatchObject({ kind, toolName: 'press_key' });
    expect(res.result.content).toMatch(/not run/i);
    expect(t.actions('pageBridge.pressKey')).toHaveLength(0);
  });
});

describe('hover tool', () => {
  it('hover goes ahead in Ask mode and returns a receipt', async () => {
    const t = setup({ mode: 'ask', liveUrl: 'https://shop.example.com/products/2' });
    await t.readInteractive();
    const res = await t.call('hover', { ref: 1 });
    expect(t.ask).not.toHaveBeenCalled();
    expect(t.actions('pageBridge.hover')[0]?.payload).toEqual({ ref: 1, scope: 'scope-1' });
    expect(res.result.content).toContain('<untrusted_web_content tool="hover">');
    expect(res.result.content).toMatch(/dispatched: yes \(pointerover.*mousemove at its centre\)/);
    expect(res.result.content).toContain(`url: ${PAGE_URL}`);
    expect(res.result.content).toContain('navigating to: https://shop.example.com/products/2');
  });

  it('hover on a checkout page is handed over, never sent', async () => {
    const t = setup({ mode: 'auto', rule: 'allow', liveUrl: 'https://shop.example.com/checkout' });
    await t.readInteractive();
    const res = await t.call('hover', { ref: 1 });
    expect(t.ask.mock.calls[0]?.[0]).toMatchObject({ kind: 'your_step_payment', toolName: 'hover' });
    expect(res.result.content).toMatch(/not run/i);
    expect(t.actions('pageBridge.hover')).toHaveLength(0);
  });

  it('a failed action is summarised with its verb', async () => {
    const t = setup({ bridgeError: { error: 'boom', code: 'internalError' } });
    await t.readInteractive();
    const res = await t.call('hover', { ref: 1 });
    expect(res.result.summary).toBe('Hover failed');
  });

  it.each([
    ['hover', { ref: 1 }],
    ['press_key', { key: 'Escape' }]
  ])('a site Block refuses %s without touching the page', async (name, args) => {
    const t = setup({ rule: 'block' });
    const res = await t.call(name, args);
    expect(res.result.content).toMatch(/blocked the agent on example\.com/);
    expect(t.sent.filter(m => m.action !== 'pageBridge.ping')).toHaveLength(0);
  });
});
