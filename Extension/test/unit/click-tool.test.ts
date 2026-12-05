// The click tool through the real registry: refs scoped to the tab's last interactive read, receipts wrapped as
// untrusted page content, and every permission path (site Block/Ask/Allow, Ask and Auto modes, Your step).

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
  label?: Record<string, unknown>;
  clickResult?: unknown;
  clickError?: { error: string; code: string };
  clickThrows?: string;
  approve?: boolean;
}

function setup(options: Setup = {}) {
  const sent: Array<{ action: string; payload?: Record<string, unknown> }> = [];
  const liveUrl = options.liveUrl ?? PAGE_URL;
  let pending: string | undefined;
  let clickSent = false;
  const sendMessage = vi.fn(async (_tabId: number, raw: unknown) => {
    const msg = raw as { action: string; payload?: Record<string, unknown> };
    sent.push(msg);
    switch (msg.action) {
      case 'pageBridge.ping':
        return { success: true, data: { ready: true } };
      case 'pageBridge.readPage':
        return {
          success: true,
          data: {
            url: liveUrl,
            title: 'Shop',
            lang: 'en',
            mode: 'interactive',
            content: '[1]<button>Go />',
            truncated: false,
            totalChars: 20,
            linksCount: 0,
            snapshot: {},
            refScope: 'scope-1'
          }
        };
      case 'pageBridge.describeRef':
        return { success: true, data: options.target ?? 'button Save draft' };
      case 'pageBridge.labelRef':
        return { success: true, data: options.label ?? { role: 'button', name: 'Save draft' } };
      case 'pageBridge.click':
        clickSent = true;
        if (options.clickThrows) {
          throw new Error(options.clickThrows);
        }
        return options.clickError
          ? { success: false, ...options.clickError }
          : { success: true, data: options.clickResult ?? { reacted: 'dom', url: liveUrl } };
      default:
        throw new Error(`unexpected ${msg.action}`);
    }
  });
  const chromeApi: ChromeToolsApi = {
    tabs: {
      // A navigation is pending once the click went out (liveUrl), or from the start (setPending).
      get: vi.fn(async () => {
        const pendingUrl = pending ?? (clickSent && liveUrl !== PAGE_URL ? liveUrl : undefined);
        return { id: 10, url: PAGE_URL, ...(pendingUrl ? { pendingUrl } : {}), active: true };
      }),
      sendMessage
    }
  };
  const registry = new ToolRegistry({ tabUrls: async () => [liveUrl] });
  registry.registerGroup(createInPageToolGroup({ chrome: chromeApi }));
  const ask = vi.fn(async (_input: ToolConfirmationInput) => options.approve ?? true);
  const ctx = {
    taskId: 't-click',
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
  const clicks = () => sent.filter(m => m.action === 'pageBridge.click');
  const readInteractive = () => registry.dispatch({ id: 'r1', name: 'read_page', arguments: { mode: 'interactive' } }, ctx);
  const clickRef = (args: Record<string, unknown> = { ref: 1 }) => registry.dispatch({ id: 'c1', name: 'click', arguments: args }, ctx);
  const setPending = (url: string): void => {
    pending = url;
  };
  return { registry, ctx, ask, sent, clicks, readInteractive, clickRef, setPending };
}

describe('click tool', () => {
  it('fails closed with UNKNOWN_REF before any interactive read on the tab, sending nothing', async () => {
    const t = setup();
    const res = await t.clickRef();
    expect(res.result.isError).toBe(true);
    expect(res.result.content).toContain('UNKNOWN_REF');
    expect(res.result.content).toContain("mode 'interactive'");
    expect(t.clicks()).toHaveLength(0);
  });

  it('passes the tab’s ref scope and the judged target, and returns the receipt as untrusted page content', async () => {
    const t = setup({ clickResult: { reacted: 'navigation', url: `${PAGE_URL}/done` } });
    await t.readInteractive();
    const res = await t.clickRef({ ref: 1 });
    expect(t.clicks()[0]?.payload).toEqual({ ref: 1, scope: 'scope-1', target: 'button Save draft' });
    expect(res.result.isError).toBe(false);
    expect(res.result.content).toContain('<untrusted_web_content tool="click">');
    expect(res.result.content).toMatch(/dispatched: yes/);
    expect(res.result.content).toMatch(/reacted: yes \(navigation\)/);
    expect(res.result.content).toMatch(/url: \S+\/done\n<\/untrusted_web_content>$/);
  });

  it('reports where the tab is navigating after the click and counts that URL as touched (blocked-site check)', async () => {
    const t = setup({ liveUrl: 'https://shop.example.com/next', clickResult: { reacted: 'none', url: PAGE_URL } });
    await t.readInteractive();
    const res = await t.clickRef();
    expect(res.result.content).toContain('navigating to: https://shop.example.com/next');
    const blocked = setup({ liveUrl: 'https://blocked.example.net/x', clickResult: { reacted: 'none', url: PAGE_URL } });
    (blocked.ctx.limits as { siteRules?: Record<string, string> }).siteRules = { 'example.net': 'block' };
    await blocked.readInteractive();
    expect((await blocked.clickRef()).result.content).toMatch(/blocked the agent on example\.net/);
  });

  it('labels the step with the reaction, or the bare verb when nothing visibly changed', async () => {
    const quiet = setup({ clickResult: { reacted: 'none', url: PAGE_URL } });
    await quiet.readInteractive();
    expect((await quiet.clickRef()).result.summary).toBe('Clicked');
    const dom = setup({ clickResult: { reacted: 'dom', url: PAGE_URL } });
    await dom.readInteractive();
    expect((await dom.clickRef()).result.summary).toBe('Clicked (dom)');
  });

  it('says plainly that no change was seen, and treats an unknown reaction as none', async () => {
    const t = setup({ clickResult: { reacted: 'bogus<script>', url: PAGE_URL } });
    await t.readInteractive();
    const res = await t.clickRef();
    expect(res.result.summary).toBe('Clicked');
    expect(res.result.content).toContain(
      'reacted: no change seen within 0.5 s (it may still be loading; read the page before clicking again)'
    );
    expect(res.result.content).not.toContain('bogus');
  });

  it('reports a checkbox or ARIA state change as a visible reaction, never advising a repeat click', async () => {
    const changed = [
      { name: 'checked', now: 'yes', was: 'no' },
      { name: 'aria-expanded', now: 'true', was: 'false' },
      { name: 'bogus\nreacted', now: 'x', was: 'y' }
    ];
    const t = setup({ clickResult: { reacted: 'none', changed, url: PAGE_URL } });
    await t.readInteractive();
    const res = await t.clickRef();
    expect(res.result.content).toContain('checked: yes (was no)\naria-expanded: "true" (was "false")\nreacted: yes (state changed)');
    expect(res.result.content).not.toContain('again');
    expect(res.result.content).not.toContain('bogus');
    expect(res.result.summary).toBe('Clicked (state)');
  });

  it('names the box a label click changed, quoted and cut, and drops a control of any other type', async () => {
    const control = { type: 'checkbox', label: 'Continue', name: `authorize_recurring_charge${'x'.repeat(100)}` };
    const changed = [{ name: 'checked', now: 'yes', was: 'no' }];
    const t = setup({ clickResult: { reacted: 'none', changed, control, url: PAGE_URL } });
    await t.readInteractive();
    const res = await t.clickRef();
    expect(res.result.content).toContain(
      `control: checkbox "Continue", name "authorize_recurring_charge${'x'.repeat(34)}…" (clicked through its label)\nchecked: yes (was no)`
    );
    const odd = setup({ clickResult: { reacted: 'none', changed, control: { type: 'submit\nreacted', label: 'x' }, url: PAGE_URL } });
    await odd.readInteractive();
    expect((await odd.clickRef()).result.content).not.toContain('control:');
  });

  it('validates expect: typed properties only, nothing else', async () => {
    const t = setup();
    await t.readInteractive();
    for (const bad of [{ url_contains: 5 }, { element_gone: 'yes' }, { other: 'x' }]) {
      const res = await t.clickRef({ ref: 1, expect: bad });
      expect(res.result.content).toContain("Invalid arguments for 'click'");
    }
    expect(t.clicks()).toHaveLength(0);
  });

  it('reports a failed check as a typed error naming it, wrapped as untrusted page content', async () => {
    const t = setup({
      clickError: {
        error: "Click not sent: the 'covered' check failed: <div> covers its centre. Nothing was clicked.",
        code: 'NOT_COVERED'
      }
    });
    await t.readInteractive();
    const res = await t.clickRef();
    expect(res.result.isError).toBe(true);
    expect(res.result.content).toContain('<untrusted_web_content tool="click">');
    expect(res.result.content).toContain("Error: NOT_COVERED: Click not sent: the 'covered' check failed");
  });

  it('summarises an untyped failure as "Click failed"', async () => {
    const t = setup({ clickError: { error: 'boom', code: 'internalError' } });
    await t.readInteractive();
    const res = await t.clickRef();
    expect(res.result.isError).toBe(true);
    expect(res.result.summary).toBe('Click failed');
  });

  it('passes expect through and reports reached, already true, missing parts and a target changed during the click', async () => {
    const t = setup({
      clickResult: { reacted: 'none', reached: false, missing: ['text_appears'], url: PAGE_URL, changedDuringClick: true }
    });
    await t.readInteractive();
    const res = await t.clickRef({ ref: 1, expect: { text_appears: 'Saved' } });
    expect(t.clicks()[0]?.payload).toMatchObject({ expect: { text_appears: 'Saved' } });
    expect(res.result.content).toMatch(/reacted: no/);
    expect(res.result.content).toMatch(/reached: no \(text_appears\)/);
    expect(res.result.content).toMatch(/the element is different after the click; read the page again/);
    expect(res.result.content).not.toMatch(/while it was pressed/);
    const before = setup({ clickResult: { reacted: 'none', reached: true, reachedBefore: true, missing: [], url: PAGE_URL } });
    await before.readInteractive();
    const already = await before.clickRef({ ref: 1, expect: { text_appears: 'Saved' } });
    expect(already.result.content).toMatch(/reached: yes \(already true before the click\)/);
    expect(already.result.content).not.toMatch(/target changed/);
  });

  it('says the page was already navigating when it was before the click and the receipt is lost', async () => {
    const t = setup({ clickThrows: 'The message channel closed before a response was received' });
    await t.readInteractive();
    t.setPending('https://shop.example.com/elsewhere');
    const res = await t.clickRef();
    expect(res.result.content).toMatch(/already navigating before the click/);
  });

  it('judges expect.url_contains on the destination when the page navigates before the receipt comes back', async () => {
    const lost = 'The message channel closed before a response was received';
    const t = setup({ liveUrl: 'https://shop.example.com/contact/sent?ticket=1', clickThrows: lost });
    await t.readInteractive();
    const hit = await t.clickRef({ ref: 1, expect: { url_contains: 'sent' } });
    expect(hit.result.content).toMatch(/reached: yes \(the page navigated to a URL containing it\)/);

    const miss = await t.clickRef({ ref: 1, expect: { url_contains: 'thanks' } });
    expect(miss.result.content).toMatch(/reached: unknown; read the page to check/);

    const text = await t.clickRef({ ref: 1, expect: { url_contains: 'sent', text_appears: 'Thanks' } });
    expect(text.result.content).toMatch(/reached: unknown; read the page to check/);
  });

  it('reports an unknown dispatch, a navigation and the new URL when the page unloads before the receipt comes back', async () => {
    const t = setup({
      liveUrl: 'https://shop.example.com/next',
      clickThrows:
        'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received'
    });
    await t.readInteractive();
    const res = await t.clickRef();
    expect(res.result.isError).toBe(false);
    expect(res.result.content).toMatch(/dispatched: unknown/);
    expect(res.result.content).toMatch(/reacted: unknown \(the page navigated away before the receipt came back\)/);
    expect(res.result.content).toContain('https://shop.example.com/next');
  });

  it('redacts a password or code in the receipt URL before the model sees it', async () => {
    const t = setup({ clickResult: { reacted: 'navigation', url: 'https://shop.example.com/otp?user=dana&pw=hunter2' } });
    await t.readInteractive();
    const res = await t.clickRef();
    expect(res.result.content).toContain('url: https://shop.example.com/otp?user=dana&pw=[REDACTED]');
    expect(res.result.content).not.toContain('hunter2');
  });

  it('forgets a tab’s ref scope when the tab closes, so its refs fail closed', async () => {
    const removed: Array<(tabId: number) => void> = [];
    vi.stubGlobal('chrome', { tabs: { onRemoved: { addListener: (fn: (tabId: number) => void) => removed.push(fn) } } });
    try {
      const t = setup();
      await t.readInteractive();
      for (const listener of removed) {
        listener(10);
      }
      const res = await t.clickRef();
      expect(res.result.content).toContain('UNKNOWN_REF');
      expect(t.clicks()).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe('permissions', () => {
    it('Ask mode asks before clicking and sends nothing when declined', async () => {
      const t = setup({ mode: 'ask', approve: false });
      await t.readInteractive();
      const res = await t.clickRef();
      expect(t.ask).toHaveBeenCalledTimes(1);
      expect(t.ask.mock.calls[0]?.[0]).toMatchObject({ kind: 'write', toolName: 'click' });
      // The card is built from the verb and a short label, not the classifier string (ask-card-text.test.ts).
      expect(t.ask.mock.calls[0]?.[0].action).toEqual({ verb: 'click', role: 'button', name: 'Save draft' });
      expect(t.ask.mock.calls[0]?.[0].detail).not.toContain('Page element');
      // A label that ticks a hidden box: the gate text carries the box (page-bridge-click.test.ts) and the card names it.
      const box = setup({
        mode: 'ask',
        approve: false,
        target: 'label Continue input checkbox remember_device',
        label: { role: 'checkbox', name: 'Continue' }
      });
      await box.readInteractive();
      await box.clickRef();
      expect(box.ask.mock.calls[0]?.[0]).toMatchObject({ kind: 'write', action: { verb: 'click', role: 'checkbox', name: 'Continue' } });
      expect(box.clicks()).toHaveLength(0);
      // A hidden box whose name is a consent identifier is handed over, not asked as a write (identifiers split, #328).
      const consent = setup({
        mode: 'ask',
        approve: false,
        target: 'label Continue input checkbox authorize_recurring_charge',
        label: { role: 'checkbox', name: 'Continue' }
      });
      await consent.readInteractive();
      await consent.clickRef();
      expect(consent.ask.mock.calls[0]?.[0]).toMatchObject({ kind: 'your_step_permission' });
      expect(consent.clicks()).toHaveLength(0);
      const long = setup({ mode: 'ask', approve: false, target: `button ${'x'.repeat(2000)} Pay` });
      await long.readInteractive();
      await long.clickRef();
      expect(long.ask.mock.calls[0]?.[0]).toMatchObject({ kind: 'your_step_payment' });
      expect(res.result.content).toContain('declined');
      expect(t.clicks()).toHaveLength(0);
    });

    it('Ask mode clicks once approved; Auto mode clicks without asking', async () => {
      const asked = setup({ mode: 'ask' });
      await asked.readInteractive();
      await asked.clickRef();
      expect(asked.ask).toHaveBeenCalledTimes(1);
      expect(asked.clicks()).toHaveLength(1);

      const auto = setup({ mode: 'auto' });
      await auto.readInteractive();
      await auto.clickRef();
      expect(auto.ask).not.toHaveBeenCalled();
      expect(auto.clicks()).toHaveLength(1);
    });

    it('a site Block refuses without describing or clicking the element', async () => {
      const t = setup({ rule: 'block' });
      const res = await t.clickRef({ ref: 1 });
      expect(res.result.content).toMatch(/blocked the agent on example\.com/);
      expect(t.sent.filter(m => m.action !== 'pageBridge.ping')).toHaveLength(0);
    });

    it('a site Ask rule asks even in Auto mode; a site Allow rule goes ahead in Ask mode', async () => {
      const ruleAsk = setup({ mode: 'auto', rule: 'ask' });
      await ruleAsk.readInteractive();
      await ruleAsk.clickRef();
      expect(ruleAsk.ask).toHaveBeenCalledTimes(1);

      const ruleAllow = setup({ mode: 'ask', rule: 'allow' });
      await ruleAllow.readInteractive();
      await ruleAllow.clickRef();
      expect(ruleAllow.ask).not.toHaveBeenCalled();
      expect(ruleAllow.clicks()).toHaveLength(1);
    });

    it.each([
      ['a Place order button', { target: 'button submit Place order' }, 'your_step_payment'],
      ['an I agree button', { target: 'button I agree' }, 'your_step_permission'],
      ['a button on a live checkout URL', { liveUrl: 'https://shop.example.com/checkout' }, 'your_step_payment'],
      ['a button on a sign-in page', { liveUrl: 'https://shop.example.com/login' }, 'your_step_password']
    ] as const)('%s is handed over in Auto mode under Allow, never clicked', async (_label, extra, kind) => {
      const t = setup({ mode: 'auto', rule: 'allow', ...extra });
      await t.readInteractive();
      const res = await t.clickRef();
      expect(t.ask.mock.calls[0]?.[0]).toMatchObject({ kind, toolName: 'click' });
      expect(res.result.content).toMatch(/not run/i);
      expect(t.clicks()).toHaveLength(0);
    });
  });
});
