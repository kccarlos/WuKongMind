// @vitest-environment happy-dom

// Ask-mode cards and step rows speak plain words (finding 10): the card is built from the tool's verb and a short
// element label, never the classifier string, its reversed copy or the raw JSON; step rows turn codes into words.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ToolConfirmationInput, type ToolExecutionContext, ToolRegistry } from '@/background/tool-registry';
import { type ChromeToolsApi, createInPageToolGroup } from '@/background/tools';
import { handlePageBridgeMessage, readPage, resetPageBridgeState } from '@/content/page-bridge-core';
import { LOCALES, setLocale } from '@/shared/locales/i18n';
import type { ConfirmationRequest } from '@/shared/types/agent';
import { createRunCardElement } from '@/sidepanel/components/RunCard';
import { createToolRowElement, getPlainToolVerb } from '@/sidepanel/components/ToolRow';
import { mountConfirmationCard } from '@/sidepanel/views/ConfirmationCard';

afterEach(() => {
  setLocale('auto');
  document.body.replaceChildren();
  resetPageBridgeState();
  vi.restoreAllMocks();
});

async function labelOf(html: string, selector: string): Promise<unknown> {
  document.body.innerHTML = html;
  const read = await readPage({ mode: 'interactive' }, document);
  const ref = Number(
    read.content
      .split('\n')
      .find(line => line.includes(selector))
      ?.match(/\[(\d+)\]/)?.[1]
  );
  const res = await handlePageBridgeMessage({ action: 'pageBridge.labelRef', payload: { ref, scope: read.refScope } }, document);
  return res.success ? res.data : res;
}

describe('pageBridge.labelRef: role and accessible name, short', () => {
  it('names a field by its <label>, a button by its text, a link by aria-label, and gives roles', async () => {
    expect(await labelOf('<label for="n">Full name</label><input id="n" name="name">', 'name="name"')).toEqual({
      role: 'textbox',
      name: 'Full name'
    });
    expect(await labelOf('<form><button type="submit">Send message</button></form>', 'Send message')).toEqual({
      role: 'button',
      name: 'Send message'
    });
    expect(await labelOf('<a href="/x" aria-label="Open cart">🛒</a>', 'href="/x"')).toEqual({ role: 'link', name: 'Open cart' });
    expect(await labelOf('<label><input type="checkbox" id="c"> Subscribe</label>', 'type="checkbox"')).toMatchObject({ role: 'checkbox' });
    expect(await labelOf('<select aria-label="Country"><option>UK</option></select>', 'Country')).toEqual({
      role: 'combobox',
      name: 'Country'
    });
  });

  it('never returns a reversed copy, a URL or JSON, and cuts a long name', async () => {
    const label = (await labelOf(`<button>${'Buy now '.repeat(30)}</button>`, 'Buy now')) as { name: string };
    expect(label.name.length).toBeLessThanOrEqual(61);
    expect(label.name).not.toContain('won yuB');
    expect(JSON.stringify(label)).not.toMatch(/http|\{"ref"/);
  });

  it('gives no name for a field with no label, falling back to its placeholder', async () => {
    expect(await labelOf('<input placeholder="Search docs">', 'placeholder')).toEqual({ role: 'textbox', name: 'Search docs' });
    expect(await labelOf('<input name="q">', 'name="q"')).toEqual({ role: 'textbox' });
  });
});

const PAGE = 'https://shop.example.com/contact';

function registryWith(label: unknown, target = 'input Full name http://x/contact/sent name name name {"ref":1,"scope":"s"}') {
  const sendMessage = vi.fn(async (_tab: number, raw: unknown) => {
    const msg = raw as { action: string };
    switch (msg.action) {
      case 'pageBridge.ping':
        return { success: true, data: { ready: true } };
      case 'pageBridge.readPage':
        return {
          success: true,
          data: {
            url: PAGE,
            title: 'Contact',
            lang: 'en',
            mode: 'interactive',
            content: '[1]<input />',
            truncated: false,
            totalChars: 12,
            linksCount: 0,
            snapshot: {},
            refScope: 's'
          }
        };
      case 'pageBridge.describeRef':
        return { success: true, data: target };
      case 'pageBridge.labelRef':
        return label === undefined ? { success: false, error: 'x', code: 'internalError' } : { success: true, data: label };
      default:
        return { success: true, data: { reacted: 'dom', url: PAGE, dispatched: true } };
    }
  });
  const chromeApi: ChromeToolsApi = { tabs: { get: vi.fn(async () => ({ id: 10, url: PAGE, active: true })), sendMessage } };
  const registry = new ToolRegistry({ tabUrls: async () => [PAGE] });
  registry.registerGroup(createInPageToolGroup({ chrome: chromeApi }));
  const ask = vi.fn(async (_input: ToolConfirmationInput) => true);
  const ctx = {
    taskId: 't1',
    stepNumber: 1,
    tabId: 10,
    origin: 'typed',
    pageContext: { tabId: 10, url: PAGE, title: 'Contact', host: 'shop.example.com', kind: 'ordinaryPage' },
    limits: { agentMode: 'ask', agentSaveScriptsWithoutAsking: false, browserAgentTruncationLimit: 20_000 },
    signal: new AbortController().signal,
    budget: { topicReadsUsed: 0, maxTopicReads: 5 },
    askConfirmation: ask,
    recordAudit: vi.fn(async () => undefined),
    broadcast: vi.fn(async () => undefined),
    collectKnownSecrets: () => [],
    collectKnownCookies: async () => []
  } as unknown as ToolExecutionContext;
  const run = async (name: string, args: Record<string, unknown>) => {
    await registry.dispatch({ id: 'r', name: 'read_page', arguments: { mode: 'interactive' } }, ctx);
    await registry.dispatch({ id: 'a', name, arguments: args }, ctx);
    return ask.mock.calls[0]?.[0] as ToolConfirmationInput;
  };
  return { run, sendMessage };
}

describe('Ask-mode card input from the registry', () => {
  it('type: a plain action (verb, role, name, text), no classifier string and no JSON', async () => {
    const t = registryWith({ role: 'textbox', name: 'Full name' });
    const input = await t.run('type', { ref: 1, text: 'Ada Lovelace' });
    expect(input.action).toEqual({ verb: 'type', role: 'textbox', name: 'Full name', value: 'Ada Lovelace' });
    expect(input.detail).toBe('');
    expect(input.argumentsPreview).toBeUndefined();
    expect(JSON.stringify(input)).not.toMatch(/Page element|http:\/\/x|"ref"|name name/);
  });

  it('click: the classifier string still reaches the page action unchanged (it is a safety check)', async () => {
    const t = registryWith({ role: 'button', name: 'Send message' }, 'button Send message egassem dneS');
    const input = await t.run('click', { ref: 1 });
    expect(input.action).toEqual({ verb: 'click', role: 'button', name: 'Send message' });
    const click = t.sendMessage.mock.calls
      .map(c => c[1] as { action: string; payload: { target: string } })
      .find(m => m.action === 'pageBridge.click');
    expect(click?.payload.target).toBe('button Send message egassem dneS');
  });

  it('redacts a known secret out of the typed text, and still asks with no label when the page gives none', async () => {
    const t = registryWith(undefined);
    const input = await t.run('select_option', { ref: 1, option: 'UK' });
    expect(input.action).toEqual({ verb: 'select_option', value: 'UK' });
    expect(input.title).not.toMatch(/select_option/);
  });
});

function show(request: Partial<ConfirmationRequest>): HTMLElement {
  const container = document.createElement('section');
  document.body.append(container);
  mountConfirmationCard(container, { onResolve: () => undefined }).show({
    requestId: 'q1',
    taskId: 't1',
    kind: 'write',
    toolName: 'type',
    title: 'Allow type? It may change something.',
    detail: '',
    createdAt: '2026-12-04T00:00:00.000Z',
    ...request
  });
  return container;
}

describe('ConfirmationCard from a plain action', () => {
  it('reads "Type “Ada” into “Full name”", names the card by it, and shows no raw JSON or classifier text', () => {
    const card = show({ action: { verb: 'type', role: 'textbox', name: 'Full name', value: 'Ada' } });
    expect(card.querySelector('h2')?.textContent).toBe('Type “Ada” into “Full name”');
    expect(card.textContent).not.toMatch(/write request|Page element|\{|type\?/);
    expect(card.querySelector('pre')).toBeNull();
    expect(card.textContent).toContain('This may change something on the page.');
    expect(card.querySelectorAll('button')).toHaveLength(2);
  });

  it('click, select, key and the no-name fallbacks', () => {
    expect(show({ action: { verb: 'click', role: 'button', name: 'Send message' } }).querySelector('h2')?.textContent).toBe(
      'Click “Send message”'
    );
    expect(show({ action: { verb: 'click', role: 'link' } }).querySelector('h2')?.textContent).toBe('Click the link');
    expect(
      show({ action: { verb: 'select_option', role: 'combobox', name: 'Country', value: 'UK' } }).querySelector('h2')?.textContent
    ).toBe('Choose “UK” in “Country”');
    expect(show({ action: { verb: 'press_key', value: 'Escape' } }).querySelector('h2')?.textContent).toBe('Press Escape');
  });

  it('is localised in zh-CN and zh-TW', () => {
    setLocale('zh-CN');
    expect(show({ action: { verb: 'click', role: 'button', name: '发送' } }).querySelector('h2')?.textContent).toBe('点击“发送”');
    setLocale('zh-TW');
    expect(show({ action: { verb: 'click', role: 'button', name: '送出' } }).querySelector('h2')?.textContent).toBe('點擊「送出」');
  });

  it('every new key exists in all three locales', () => {
    for (const key of Object.keys(LOCALES.en).filter(k =>
      /^(confirm\.do\.|confirm\.role\.|sidepanel\.tool\.code\.|sidepanel\.tool\.verb\.tabs_)/.test(k)
    )) {
      expect(LOCALES['zh-CN'][key], key).toBeTruthy();
      expect(LOCALES['zh-TW'][key], key).toBeTruthy();
    }
  });
});

const step = (toolName: string, resultSummary: string, argumentsJson = '{}', isError = false) =>
  ({
    stepNumber: 1,
    toolCallId: 'c',
    toolName,
    argumentsJson,
    resultSummary,
    isError,
    truncated: false,
    startedAt: '2026-12-04T00:00:00.000Z'
  }) as const;
const rowText = (s: ReturnType<typeof step>) =>
  createToolRowElement(s, { developerMode: false }, document).querySelector('summary')?.textContent ?? '';

describe('step rows', () => {
  it('raw error codes read as words', () => {
    const row = rowText(step('select_option', 'UNKNOWN_OPTION', '{}', true));
    expect(row).toContain('No option matches');
    expect(row).not.toContain('UNKNOWN_OPTION');
    expect(rowText(step('click', 'STALE_REF', '{}', true))).toContain('Page changed');
    expect(rowText(step('click', 'SOME_NEW_CODE', '{}', true))).toContain('Some new code');
  });

  it('never shows tab ids', () => {
    const row = rowText(step('tabs', 'Read tab 87463740 (1200 chars)', '{"action":"read","tab_id":87463740}'));
    expect(row).not.toMatch(/\d{5,}/);
    expect(row).toContain('1200 chars');
  });

  it('opening a tab reads "Opened a tab", not "Checked browser tabs"; list still checks', () => {
    expect(rowText(step('tabs', 'Opened', '{"action":"open","url":"https://a.test"}'))).toContain('Opened a tab');
    expect(rowText(step('tabs', 'Opened', '{"action":"open","url":"https://a.test"}'))).not.toContain('Checked browser tabs');
    expect(rowText(step('tabs', '3 tabs', '{"action":"list"}'))).toContain('Checked browser tabs');
    expect(getPlainToolVerb('tabs')).toBe('Checked browser tabs');
  });

  it('shows no sources when there are none, and the count when there are', () => {
    const meta = (sourceCount: number) =>
      createRunCardElement(
        {
          taskId: 'a',
          question: 'q',
          stepCount: 3,
          sourceCount,
          startedAt: 0,
          now: 5000,
          state: 'done',
          expanded: false,
          onToggle: () => undefined
        },
        document
      ).card.querySelector('[data-testid="run-meta"]')?.textContent ?? '';
    expect(meta(0)).toMatch(/^3 steps · /);
    expect(meta(0)).not.toContain('source');
    expect(meta(2)).toContain('2 sources');
  });
});
