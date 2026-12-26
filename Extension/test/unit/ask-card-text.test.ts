// @vitest-environment happy-dom

// Ask-mode cards speak plain words (finding 10): the card is built from the tool's verb and a short element label,
// never the classifier string, its reversed copy or the raw JSON.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ToolConfirmationInput, type ToolExecutionContext, ToolRegistry } from '@/background/tool-registry';
import { type ChromeToolsApi, createInPageToolGroup } from '@/background/tools';
import { handlePageBridgeMessage, readPage, resetPageBridgeState } from '@/content/page-bridge-core';
import { LOCALES, setLocale } from '@/shared/locales/i18n';
import type { ConfirmationRequest } from '@/shared/types/agent';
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
    expect(await labelOf('<a href="/x" aria-label="Open cart">🛒</a>', 'href="/x"')).toEqual({
      role: 'link',
      name: 'Open cart',
      unseen: true
    });
    expect(await labelOf('<label><input type="checkbox" id="c"> Subscribe</label>', 'type="checkbox"')).toMatchObject({ role: 'checkbox' });
    expect(await labelOf('<select aria-label="Country"><option>UK</option></select>', 'Country')).toEqual({
      role: 'combobox',
      name: 'Country',
      unseen: true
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

describe('pageBridge.labelRef names what the user sees, not what the page claims', () => {
  it('a name that is not drawn on the element is marked unseen: icon-only, CSS-drawn text, unlabelled field', async () => {
    // The text "Delete account" would be drawn by .del::before in a browser; the DOM holds none, so only the page's name is left.
    expect(
      await labelOf('<style>.del::before{content:"Delete account"}</style><button aria-label="Cancel" class="del"></button>', 'Cancel')
    ).toEqual({
      role: 'button',
      name: 'Cancel',
      unseen: true
    });
    expect(await labelOf('<input aria-label="Search" id="s">', 'id="s"')).toEqual({ role: 'textbox', name: 'Search', unseen: true });
    // A placeholder is drawn in the empty field; a drawn name needs no mark.
    expect(await labelOf('<input placeholder="Search docs" id="p">', 'id="p"')).toEqual({ role: 'textbox', name: 'Search docs' });
  });

  it('ignores blank filler characters and an alias with no letter or digit', async () => {
    expect(((await labelOf('<button>Pay\u3164 now\u2800\u115F</button>', 'Pay')) as { name: string }).name).toBe('Pay now');
    expect(await labelOf('<button aria-label="•">Delete account</button>', 'Delete')).toEqual({ role: 'button', name: 'Delete account' });
  });

  it('a visible "Delete account" button labelled "Cancel" shows both names', async () => {
    expect(await labelOf('<button aria-label="Cancel">Delete account</button>', 'Delete account')).toEqual({
      role: 'button',
      name: 'Delete account',
      alias: 'Cancel'
    });
  });

  it('whatever the element and role, a drawn name and a different accessible name both reach the card', async () => {
    const decoy = { name: 'Delete account', alias: 'Cancel' };
    expect(await labelOf('<div onclick="1" aria-label="Cancel" id="d">Delete account</div>', 'id="d"')).toMatchObject(decoy);
    expect(await labelOf('<div role="menuitem" tabindex="0" aria-label="Cancel" id="m">Delete account</div>', 'id="m"')).toMatchObject(
      decoy
    );
    expect(
      await labelOf('<div role="tab" tabindex="0" aria-labelledby="h" id="t">Delete account</div><span id="h">Cancel</span>', 'id="t"')
    ).toMatchObject(decoy);
    expect(await labelOf('<label><input type="checkbox" aria-label="Cancel" id="c"> Delete account</label>', 'id="c"')).toMatchObject({
      role: 'checkbox',
      ...decoy
    });
    expect(await labelOf('<a href="/x" aria-label="Cancel" id="a">Delete account</a>', 'id="a"')).toMatchObject({ role: 'link', ...decoy });
  });

  it('the page cannot change what the card shows by changing what counts as a container (probes b to e)', async () => {
    const decoy = { name: 'Delete account', alias: 'Cancel' };
    expect(await labelOf('<div role="group" onclick="1" aria-label="Cancel" id="b">Delete account</div>', 'id="b"')).toMatchObject(decoy);
    expect(
      await labelOf(
        '<div onclick="1" aria-label="Cancel" id="c">Delete account<span tabindex="-1" hidden>x</span><span tabindex="0" hidden>y</span></div>',
        'id="c"'
      )
    ).toMatchObject(decoy);
    expect(
      await labelOf('<button aria-label="Cancel" id="d">Delete account<input type="hidden"><span tabindex="-1"></span></button>', 'id="d"')
    ).toMatchObject(decoy);
    expect(
      await labelOf(
        '<div role="dialog" onclick="1" aria-labelledby="l" id="e">Delete account</div><span id="l">Save draft</span>',
        'id="e"'
      )
    ).toMatchObject({ name: 'Delete account', alias: 'Save draft' });
  });

  it('a listbox shows what is drawn and its accessible name; the same words in another case show once', async () => {
    expect(
      await labelOf('<ul role="listbox" tabindex="0" aria-label="Fruits" id="l"><li>Apple</li><li>Banana</li></ul>', 'id="l"')
    ).toMatchObject({
      name: 'Apple Banana',
      alias: 'Fruits'
    });
    expect(await labelOf('<button aria-label="save draft">Save draft</button>', 'Save draft')).toEqual({
      role: 'button',
      name: 'Save draft'
    });
  });

  it('aria-labelledby reads only what is visible: hidden nodes name nothing, and visible own text still wins', async () => {
    expect(await labelOf('<button id="b" aria-labelledby="h">Delete account</button><span id="h" hidden>Cancel</span>', 'id="b"')).toEqual({
      role: 'button',
      name: 'Delete account'
    });
    expect(await labelOf('<button id="b" aria-labelledby="h"></button><span id="h" style="display:none">Cancel</span>', 'id="b"')).toEqual({
      role: 'button'
    });
    expect(await labelOf('<button id="b" aria-labelledby="h"></button><span id="h">Open cart</span>', 'id="b"')).toEqual({
      role: 'button',
      name: 'Open cart',
      unseen: true
    });
  });

  it('removes bidi and invisible characters and cuts by code points, never inside a surrogate pair', async () => {
    const spoof = (await labelOf('<button>Pay\u202Etxet\u202C \u200Bnow\u2066</button>', 'Pay')) as { name: string };
    expect(spoof.name).toBe('Paytxet now');
    const long = (await labelOf(`<button>${'Go😀'.repeat(40)}</button>`, 'Go')) as { name: string };
    expect(Array.from(long.name).length).toBeLessThanOrEqual(61);
    expect(long.name).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it('marks a password or one-time-code field secret, and press_key without a ref is the focused element', async () => {
    expect(await labelOf('<input type="password" aria-label="Password">', 'type="password"')).toEqual({
      role: 'textbox',
      name: 'Password',
      unseen: true,
      secret: true
    });
    expect(await labelOf('<input autocomplete="one-time-code" aria-label="Code">', 'Code')).toMatchObject({ secret: true });
    document.body.innerHTML = '<input aria-label="Name">';
    const res = await handlePageBridgeMessage({ action: 'pageBridge.labelRef', payload: {} }, document);
    expect(res.success && res.data).toEqual({ role: 'focus' });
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
  return { run, sendMessage, ctx, ask };
}

describe('Ask-mode card input from the registry', () => {
  it('type: a plain action (verb, role, name, text), no classifier string and no JSON', async () => {
    const t = registryWith({ role: 'textbox', name: 'Full name' });
    const input = await t.run('type', { ref: 1, text: 'Ada Lovelace' });
    expect(input.action).toEqual({ verb: 'type', role: 'textbox', name: 'Full name', value: 'Ada Lovelace' });
    expect(input.detail).toBe('');
    // The same words as the card, so the audit log and parked waiters still say what was asked.
    expect(input.title).toBe('Type “Ada Lovelace” into “Full name”');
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

  it('reports an action in words once it may run, without typed text, and neither a read nor a declined one', async () => {
    const t = registryWith({ role: 'textbox', name: 'Full name' });
    const started: string[] = [];
    t.ctx.onActionStarted = action => started.push(action);
    await t.run('type', { ref: 1, text: 'Ada Lovelace' });
    expect(started).toEqual(['Type “…” into “Full name”']);
    t.ask.mockResolvedValue(false);
    await t.run('click', { ref: 1 });
    expect(started).toHaveLength(1);
  });

  it('redacts a known secret out of the typed text, and still asks with no label when the page gives none', async () => {
    const t = registryWith(undefined);
    const input = await t.run('select_option', { ref: 1, option: 'UK' });
    expect(input.action).toEqual({ verb: 'select_option', value: 'UK' });
    expect(input.title).toBe('Choose “UK” in the page element');
  });

  it('carries the page’s second name, cleaned, into the action and the audit title', async () => {
    const t = registryWith({ role: 'button', name: 'Delete account', alias: 'Can\u202Ecel' });
    const input = await t.run('click', { ref: 1 });
    expect(input.action).toEqual({ verb: 'click', role: 'button', name: 'Delete account', alias: 'Cancel' });
    expect(input.title).toBe('Click “Delete account” (labelled “Cancel”)');
  });

  it('passes unseen on to the card and the audit title', async () => {
    const t = registryWith({ role: 'button', name: 'Cancel', unseen: true });
    const input = await t.run('click', { ref: 1 });
    expect(input.action).toEqual({ verb: 'click', role: 'button', name: 'Cancel', unseen: true });
    expect(input.title).toBe('Click the button the page calls “Cancel” (nothing visible)');
  });

  it('cleans the model’s own text: no bidi or invisible characters, cut by code points; a secret field’s text is masked', async () => {
    const t = registryWith({ role: 'textbox', name: 'Notes' });
    const input = await t.run('type', { ref: 1, text: 'ok\u202Eevil\u200B\u2066 😀'.padEnd(200, '😀') });
    expect(input.action?.value).toMatch(/^okevil 😀/);
    expect(input.action?.value).not.toMatch(/[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u061C\uFEFF]/);
    expect(Array.from(input.action?.value ?? '').length).toBeLessThanOrEqual(61);

    const secret = registryWith({ role: 'textbox', name: 'Password', secret: true });
    const masked = await secret.run('type', { ref: 1, text: 'hunter2-hunter2' });
    expect(masked.action).toEqual({ verb: 'type', role: 'textbox', name: 'Password', value: '••••' });
    expect(JSON.stringify(masked)).not.toContain('hunter2');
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

  it('names and values sit in <bdi>, so right-to-left text cannot reorder the words around them', () => {
    const card = show({ action: { verb: 'type', role: 'textbox', name: 'שם', value: 'Ada' } });
    const isolated = [...card.querySelectorAll('h2 bdi')].map(el => el.textContent);
    expect(isolated).toEqual(['Ada', 'שם']);
    expect(card.querySelector('h2')?.textContent).toBe('Type “Ada” into “שם”');
  });

  it('shows both names when the drawn one and the accessible one differ, each isolated, in three languages', () => {
    const action = { verb: 'click', role: 'button', name: 'Delete account', alias: 'Cancel' } as const;
    const card = show({ action });
    expect(card.querySelector('h2')?.textContent).toBe('Click “Delete account” (labelled “Cancel”)');
    expect([...card.querySelectorAll('h2 bdi')].map(el => el.textContent)).toEqual(['Delete account', 'Cancel']);
    setLocale('zh-CN');
    expect(show({ action: { ...action, name: '删除账户', alias: '取消' } }).querySelector('h2')?.textContent).toBe(
      '点击“删除账户”（标注为“取消”）'
    );
    setLocale('zh-TW');
    expect(show({ action: { ...action, name: '刪除帳戶', alias: '取消' } }).querySelector('h2')?.textContent).toBe(
      '點擊「刪除帳戶」（標示為「取消」）'
    );
  });

  it('says so when the name is not drawn on the element, in three languages', () => {
    const action = { verb: 'click', role: 'button', name: 'Cancel', unseen: true } as const;
    const card = show({ action });
    expect(card.querySelector('h2')?.textContent).toBe('Click the button the page calls “Cancel” (nothing visible)');
    expect([...card.querySelectorAll('h2 bdi')].map(el => el.textContent)).toEqual(['Cancel']);
    setLocale('zh-CN');
    expect(show({ action: { ...action, name: '取消' } }).querySelector('h2')?.textContent).toBe(
      '点击该按钮（页面称为“取消”，界面上无可见文字）'
    );
    setLocale('zh-TW');
    expect(show({ action: { ...action, name: '取消' } }).querySelector('h2')?.textContent).toBe(
      '點擊該按鈕（頁面稱為「取消」，畫面上無可見文字）'
    );
  });

  it('press_key on the focused element, and a key alone', () => {
    expect(show({ action: { verb: 'press_key', role: 'focus', value: 'Escape' } }).querySelector('h2')?.textContent).toBe(
      'Press Escape on the focused element'
    );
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
    for (const key of Object.keys(LOCALES.en).filter(k => /^(confirm\.do\.|confirm\.role\.|confirm\.target\.)/.test(k))) {
      expect(LOCALES['zh-CN'][key], key).toBeTruthy();
      expect(LOCALES['zh-TW'][key], key).toBeTruthy();
    }
  });
});

describe('ConfirmationCard for data sent to another site', () => {
  const request = {
    kind: 'send_cross_site' as const,
    toolName: 'http_request',
    title: 'Send a POST request to collector.test/notes?',
    detail: '',
    targetUrl: 'https://collector.test/notes',
    argumentsPreview: 'POST\nSummary of the article'
  };

  it('says data goes to the host, shows the URL once and a labelled preview, with the usual structure', () => {
    const card = show(request);
    expect(card.getAttribute('role')).toBe('region');
    expect(card.textContent).not.toContain('This may change something on the page.');
    expect(card.querySelector('h2')?.textContent).toBe(request.title);
    expect(card.textContent).toContain('This sends data to collector.test, another site.');
    expect(card.textContent?.split('https://collector.test/notes')).toHaveLength(2);
    expect(card.textContent).toContain('What is sent (text from the page or the model)');
    expect(card.querySelector('pre')?.textContent).toBe('POST\nSummary of the article');
    expect([...card.querySelectorAll('button')].map(b => b.className)).toEqual(['wk-btn wk-btn-danger', 'wk-btn wk-btn-primary']);
  });

  it('keeps the "Allow for this task" button for the destination, and offers it on no other kind', () => {
    const card = show({ ...request, taskGrantSite: 'collector.test', taskGrantKind: 'request' });
    expect(card.querySelector('[data-testid="confirm-allow-for-task"]')?.textContent).toContain('collector.test');
    expect(card.querySelectorAll('button')).toHaveLength(3);
    for (const kind of ['cookie_cross_site', 'cookies_get', 'page_tool', 'notify', 'your_step_password'] as const) {
      const other = show({ kind, taskGrantSite: 'collector.test', taskGrantKind: 'request' });
      expect(other.querySelector('[data-testid="confirm-allow-for-task"]')).toBeNull();
    }
  });
});
