// Unit tests for per-site rules (Allow / Ask / Block, design-chrome-extension.md section B): the one decision point in
// the tool registry, every path that reads or acts on a site, and the stored, validated config.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  decideToolAction,
  type ToolConfirmationInput,
  type ToolExecutionContext,
  type ToolHandler,
  ToolRegistry,
  type VoiceToolExecutionContext
} from '@/background/tool-registry';
import {
  AgentHttpClient,
  type ChromeToolsApi,
  createInPageToolGroup,
  createOutsidePageToolGroup,
  RUN_JS_RPC_TYPE,
  RunJsBridge
} from '@/background/tools';
import { ConfigStore, measureSyncItemBytes, serializeSyncSafety } from '@/services/storage/config-store';
import { classifyToolAction } from '@/shared/tools/action-class';
import { CANONICAL_TOOL_ORDER } from '@/shared/tools/tool-definitions';
import { type AgentMode, MAX_SITE_RULES, type SiteRule, type TaskLimitsSnapshot } from '@/shared/types';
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
    if (ownsWriteConfirmation && ctx.writeDecision !== 'go' && !(await ctx.askConfirmation({ kind: 'write', toolName: name, title: name }))) {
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
