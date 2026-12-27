// @vitest-environment happy-dom

// type on refs (design-chrome-extension.md section A): the click checks first (plus read-only), the native value
// setter so React-style value trackers see the change, contenteditable with a read-back check and the execCommand
// fallback, Enter for submit, and receipts that never echo a private field's value.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handlePageBridgeMessage, readPage, resetPageBridgeState } from '../../src/content/page-bridge-core';
import { classifyToolAction } from '../../src/shared/tools/action-class';

const BOX = { left: 10, top: 20, width: 200, height: 30 };

function makeActionable(el: Element): void {
  vi.spyOn(el, 'getBoundingClientRect').mockImplementation(
    () => ({ ...BOX, x: BOX.left, y: BOX.top, right: 210, bottom: 50, toJSON: () => BOX }) as DOMRect
  );
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: vi.fn(() => el) });
}

async function prepare(selector: string, submit?: boolean): Promise<{ ref: number; scope: string; target: string; el: HTMLElement }> {
  const el = document.querySelector(selector) as HTMLElement;
  const read = readPage({ mode: 'interactive' }, document);
  const id = el.id;
  const line = read.content.split('\n').find(l => l.includes(`id="${id}"`));
  const ref = Number(line?.match(/\[(\d+)\]/)?.[1]);
  if (!ref) {
    throw new Error(`No ref for #${id} in:\n${read.content}`);
  }
  const scope = read.refScope ?? '';
  const described = (await handlePageBridgeMessage(
    { action: 'pageBridge.describeRef', payload: { ref, scope, submit: submit === true, type: true } },
    document
  )) as {
    data: string;
  };
  makeActionable(el);
  return { ref, scope, target: described.data, el };
}

type Reply = { success: true; data: Record<string, unknown> } | { success: false; error: string; code: string };

function send(action: 'pageBridge.type', payload: Record<string, unknown>): Promise<Reply> {
  return handlePageBridgeMessage({ action, payload } as never, document) as Promise<Reply>;
}

function record(el: Element, types: string[]): string[] {
  const seen: string[] = [];
  for (const type of types) {
    el.addEventListener(type, event => seen.push(`${type}${(event as KeyboardEvent).key ? `:${(event as KeyboardEvent).key}` : ''}`));
  }
  return seen;
}

// React keeps the last value it saw in a tracker on the node and fires onChange only when the node's value differs
// from it on an input event. Setting `el.value` goes through the tracker, so React would see no change.
function reactControlled(input: HTMLInputElement): { changes: string[] } {
  const proto = Object.getPrototypeOf(input) as object;
  const native = Object.getOwnPropertyDescriptor(proto, 'value') as PropertyDescriptor;
  let tracked = input.value;
  Object.defineProperty(input, 'value', {
    configurable: true,
    get: () => native.get?.call(input),
    set: (v: string) => {
      tracked = v;
      native.set?.call(input, v);
    }
  });
  const changes: string[] = [];
  input.addEventListener('input', () => {
    const now = native.get?.call(input) as string;
    if (now !== tracked) {
      tracked = now;
      changes.push(now);
    }
  });
  return { changes };
}

describe('type on a ref', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    resetPageBridgeState(document);
    // Chrome gives content scripts chrome.dom.openOrClosedShadowRoot; press_key refuses every key without it.
    vi.stubGlobal('chrome', { dom: { openOrClosedShadowRoot: (el: Element) => el.shadowRoot } });
  });

  afterEach(() => {
    resetPageBridgeState(document);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('sets the value through the native setter so a React-controlled input sees the change, then fires input and change', async () => {
    document.body.innerHTML = '<input id="q" type="search" name="q" aria-label="Search">';
    const { el, ...prepared } = await prepare('#q');
    const react = reactControlled(el as HTMLInputElement);
    const seen = record(el, ['focus', 'beforeinput', 'input', 'change']);

    const res = await send('pageBridge.type', { ...prepared, text: 'rust async' });

    expect(res.success).toBe(true);
    expect((el as HTMLInputElement).value).toBe('rust async');
    expect(react.changes).toEqual(['rust async']);
    expect(seen).toEqual(['focus', 'beforeinput', 'input', 'change']);
    expect(document.activeElement).toBe(el);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ dispatched: true, matches: true, submitted: false });
    expect(JSON.stringify(res)).not.toContain('rust async');
  });

  it('appends by default and replaces with clear: true', async () => {
    document.body.innerHTML = '<textarea id="note" name="note">Hello</textarea>';
    const prepared = await prepare('#note');
    await send('pageBridge.type', { ...prepared, el: undefined, text: ' world' });
    expect((prepared.el as HTMLTextAreaElement).value).toBe('Hello world');
    await send('pageBridge.type', { ...prepared, el: undefined, text: 'Fresh', clear: true });
    expect((prepared.el as HTMLTextAreaElement).value).toBe('Fresh');
  });

  it('types only what fits the field’s maxLength, as a person typing would, and reports typed vs requested length', async () => {
    document.body.innerHTML = '<input id="city" name="city" maxlength="6" value="ab">';
    const { el, ...prepared } = await prepare('#city');
    const res = await send('pageBridge.type', { ...prepared, text: 'cdefgh' });
    expect((el as HTMLInputElement).value).toBe('abcdef');
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ matches: true, cut: { typed: 4, requested: 6, maxLength: 6 } });
    const replaced = await send('pageBridge.type', { ...prepared, text: 'Springfield', clear: true });
    expect((el as HTMLInputElement).value).toBe('Spring');
    expect((replaced as { data: Record<string, unknown> }).data).toMatchObject({ cut: { typed: 6, requested: 11, maxLength: 6 } });
    const fits = await send('pageBridge.type', { ...prepared, text: 'Paris', clear: true });
    expect((fits as { data: Record<string, unknown> }).data).not.toHaveProperty('cut');
  });

  it('holds Enter back when maxLength cut the text: a cut value is never submitted', async () => {
    document.body.innerHTML = '<form id="f" action="/search"><input id="n" name="n" maxlength="3"></form>';
    const { el, ...prepared } = await prepare('#n', true);
    const seen = record(el, ['keydown']);
    let submits = 0;
    document.getElementById('f')?.addEventListener('submit', event => {
      submits += 1;
      event.preventDefault();
    });
    const res = await send('pageBridge.type', { ...prepared, text: '1000', submit: true });
    expect((el as HTMLInputElement).value).toBe('100');
    expect(submits).toBe(0);
    expect(seen).toHaveLength(0);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({
      submitted: false,
      notSubmitted: expect.stringMatching(/cut at maxLength/)
    });
  });

  it('leaves no page observer running when a full field refuses the text', async () => {
    document.body.innerHTML = '<input id="z" name="z" maxlength="0">';
    const { el: _el, ...prepared } = await prepare('#z');
    const observe = vi.spyOn(MutationObserver.prototype, 'observe');
    const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
    const res = await send('pageBridge.type', { ...prepared, text: 'c' });
    expect(res).toMatchObject({ success: false, code: 'NOT_ENABLED' });
    expect(disconnect.mock.calls.length).toBeGreaterThanOrEqual(observe.mock.calls.length);
  });

  it('types nothing into a field with no room left and says so as an error, so the text counts as not typed', async () => {
    document.body.innerHTML = '<input id="z" name="z" maxlength="0"><input id="full" name="full" maxlength="2" value="ab">';
    for (const id of ['#z', '#full']) {
      const { el, ...prepared } = await prepare(id);
      const res = await send('pageBridge.type', { ...prepared, text: 'c' });
      expect(res).toMatchObject({ success: false, code: 'NOT_ENABLED' });
      expect((res as { error: string }).error).toMatch(/maxLength/);
      expect((el as HTMLInputElement).value).toBe(id === '#z' ? '' : 'ab');
    }
  });

  it('reports the read-back mismatch (non-sensitive) when the page rewrites the value', async () => {
    document.body.innerHTML = '<input id="phone" name="phone">';
    const { el, ...prepared } = await prepare('#phone');
    el.addEventListener('input', () => {
      (el as HTMLInputElement).value = '(555) 0100';
    });
    const res = await send('pageBridge.type', { ...prepared, text: '5550100' });
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ matches: false, readBack: '(555) 0100' });
  });

  it('presses Enter after typing with submit: true and submits the form as a real Enter does', async () => {
    document.body.innerHTML = '<form id="f" action="/search"><input id="q" name="q"></form>';
    const { el, ...prepared } = await prepare('#q', true);
    const seen = record(el, ['keydown', 'keypress', 'keyup']);
    let submits = 0;
    document.getElementById('f')?.addEventListener('submit', event => {
      submits += 1;
      event.preventDefault();
    });
    const res = await send('pageBridge.type', { ...prepared, text: 'cats', submit: true });
    expect(seen).toEqual(['keydown:Enter', 'keyup:Enter']);
    expect(submits).toBe(1);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ submitted: true });
  });

  it('presses no Enter when a send button appears as the text goes in', async () => {
    document.body.innerHTML = '<main><div><input id="q" type="search" aria-label="Search"></div></main>';
    const { el, ...prepared } = await prepare('#q', true);
    el.addEventListener('input', () => el.after(Object.assign(document.createElement('button'), { textContent: 'Send' })));
    const seen = record(el, ['keydown']);
    const res = await send('pageBridge.type', { ...prepared, text: 'hello', submit: true });
    expect(seen).toEqual([]);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ submitted: false });
  });

  it('re-checks the field and its form right before Enter: a form moved to checkout after typing is not submitted', async () => {
    document.body.innerHTML = '<form id="f" action="/search"><input id="q" name="q"></form>';
    const { el, ...prepared } = await prepare('#q', true);
    el.addEventListener('input', () => document.getElementById('f')?.setAttribute('action', '/checkout/pay'));
    let submits = 0;
    document.getElementById('f')?.addEventListener('submit', event => {
      submits += 1;
      event.preventDefault();
    });
    const seen = record(el, ['keydown']);
    const res = await send('pageBridge.type', { ...prepared, text: 'cats', submit: true });
    expect(submits).toBe(0);
    expect(seen).toHaveLength(0);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ submitted: false });
    expect((res as { data: { notSubmitted?: string } }).data.notSubmitted).toMatch(
      /now asks for a password, a payment, consent or other private data/
    );
  });

  it('judges the resolved destination: a keydown that sets a relative action="login" is not submitted', async () => {
    document.body.innerHTML = '<form id="f" action="/search"><input id="q" name="q"></form>';
    const { el, ...prepared } = await prepare('#q', true);
    el.addEventListener('keydown', () => document.getElementById('f')?.setAttribute('action', 'login'));
    let submits = 0;
    document.getElementById('f')?.addEventListener('submit', event => {
      submits += 1;
      event.preventDefault();
    });
    const res = await send('pageBridge.type', { ...prepared, text: 'cats', submit: true });
    expect(submits).toBe(0);
    expect((res as { data: { notSubmitted?: string } }).data.notSubmitted).toMatch(/the user submits it/);
  });

  it('does not submit when a keydown handler points the form at a sign-in page after the re-check', async () => {
    document.body.innerHTML = '<form id="f" action="/search"><input id="q" name="q"></form>';
    const { el, ...prepared } = await prepare('#q', true);
    el.addEventListener('keydown', () => document.getElementById('f')?.setAttribute('action', '/login'));
    let submits = 0;
    document.getElementById('f')?.addEventListener('submit', event => {
      submits += 1;
      event.preventDefault();
    });
    const res = await send('pageBridge.type', { ...prepared, text: 'cats', submit: true });
    expect(submits).toBe(0);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ submitted: false });
    expect((res as { data: { notSubmitted?: string } }).data.notSubmitted).toMatch(/the user submits it/);
  });

  it('submits a React-style input that syncs its value attribute, and a form that adds a clear button on input', async () => {
    document.body.innerHTML = '<form id="f" action="/search"><input id="q" name="q"></form>';
    const { el, ...prepared } = await prepare('#q', true);
    el.addEventListener('input', () => {
      el.setAttribute('value', (el as HTMLInputElement).value);
      document.getElementById('f')?.insertAdjacentHTML('beforeend', '<button type="button" aria-label="Clear">×</button>');
    });
    let submits = 0;
    document.getElementById('f')?.addEventListener('submit', event => {
      submits += 1;
      event.preventDefault();
    });
    const res = await send('pageBridge.type', { ...prepared, text: 'cats', submit: true });
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ submitted: true });
    expect(submits).toBe(1);
  });

  it('never shows a read-back from a field that turned private, or that looks like a card number', async () => {
    document.body.innerHTML = '<input id="a" name="a"><input id="b" name="b">';
    const first = await prepare('#a');
    first.el.addEventListener('input', () => {
      first.el.setAttribute('autocomplete', 'cc-number');
      (first.el as HTMLInputElement).value = 'rewritten';
    });
    const turned = await send('pageBridge.type', { ...first, el: undefined, text: 'x' });
    expect((turned as { data: Record<string, unknown> }).data).toMatchObject({ matches: false });
    expect((turned as { data: Record<string, unknown> }).data).not.toHaveProperty('readBack');
    const second = await prepare('#b');
    second.el.addEventListener('input', () => {
      (second.el as HTMLInputElement).value = '4111 1111 1111 1111';
    });
    const card = await send('pageBridge.type', { ...second, el: undefined, text: 'x' });
    expect(JSON.stringify(card)).not.toContain('4111');
  });

  it('refuses to type a card number or SSN even into an unlabelled field', async () => {
    document.body.innerHTML = '<input id="f1" name="f1">';
    const { el, ...prepared } = await prepare('#f1');
    const res = await send('pageBridge.type', { ...prepared, text: '4111 1111 1111 1111' });
    expect(res).toMatchObject({ success: false, code: 'SENSITIVE_FIELD' });
    expect((el as HTMLInputElement).value).toBe('');
  });

  it.each([['buy running shoes'], ['my password reset account pin']])(
    'judges the form without the typed text before Enter: "%s" in a React-style search box is submitted',
    async text => {
      document.body.innerHTML = '<form id="f" action="/search"><input id="q" name="q" type="search"></form>';
      const { el, ...prepared } = await prepare('#q', true);
      el.addEventListener('input', () => el.setAttribute('value', (el as HTMLInputElement).value));
      let submits = 0;
      document.getElementById('f')?.addEventListener('submit', event => {
        submits += 1;
        event.preventDefault();
      });
      const res = await send('pageBridge.type', { ...prepared, text, submit: true });
      expect((res as { data: Record<string, unknown> }).data).toMatchObject({ submitted: true });
      expect(submits).toBe(1);
    }
  );

  it('presses Enter in an editor whose own text mentions paying', async () => {
    document.body.innerHTML = '<div><div id="ed" contenteditable="true" aria-label="Message"></div><button>Send</button></div>';
    const { el, ...prepared } = await prepare('#ed', true);
    el.addEventListener('beforeinput', event => {
      event.preventDefault();
      el.textContent = (event as InputEvent).data ?? '';
    });
    const keys = record(el, ['keydown']);
    const res = await send('pageBridge.type', { ...prepared, text: 'I will pay you back tomorrow', submit: true });
    expect(keys).toEqual(['keydown:Enter']);
    expect((res as { data: Record<string, unknown> }).data).not.toHaveProperty('notSubmitted');
  });

  it('judges the page’s current URL before Enter: a field that moves the page to /checkout is not submitted', async () => {
    document.body.innerHTML = '<form id="f" action="/search"><input id="q" name="q"></form>';
    const { el, ...prepared } = await prepare('#q', true);
    el.addEventListener('input', () => history.pushState(null, '', '/checkout'));
    let submits = 0;
    document.getElementById('f')?.addEventListener('submit', event => {
      submits += 1;
      event.preventDefault();
    });
    const res = await send('pageBridge.type', { ...prepared, text: 'cats', submit: true });
    history.replaceState(null, '', '/');
    expect(submits).toBe(0);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ submitted: false });
  });

  it.each(['headphones_serial', 'automobile_vin'])('refuses an SSN-shaped value in %s', async name => {
    document.body.innerHTML = `<input id="f" name="${name}">`;
    const { el, ...prepared } = await prepare('#f');
    expect(await send('pageBridge.type', { ...prepared, text: '123-45-6789' })).toMatchObject({ success: false, code: 'SENSITIVE_FIELD' });
    expect((el as HTMLInputElement).value).toBe('');
  });

  it('does not describe the form when there is no submit, so a very long editor still types', async () => {
    document.body.innerHTML = '<div id="ed" contenteditable="true" aria-label="Notes"></div>';
    const { el, ...prepared } = await prepare('#ed');
    el.addEventListener('beforeinput', event => {
      event.preventDefault();
      el.textContent = (event as InputEvent).data ?? '';
    });
    const res = await send('pageBridge.type', { ...prepared, text: 'x'.repeat(70_000) });
    expect(res.success).toBe(true);
    expect(el.textContent?.length).toBe(70_000);
  });

  it('types a 9-digit phone number into a phone field', async () => {
    document.body.innerHTML = '<input id="phone" name="phone" type="tel">';
    const { el, ...prepared } = await prepare('#phone');
    const res = await send('pageBridge.type', { ...prepared, text: '555123456' });
    expect(res.success).toBe(true);
    expect((el as HTMLInputElement).value).toBe('555123456');
  });

  it('does not submit when the page handles Enter itself', async () => {
    document.body.innerHTML = '<form id="f"><input id="q" name="q"></form>';
    const { el, ...prepared } = await prepare('#q', true);
    el.addEventListener('keydown', event => event.preventDefault());
    let submits = 0;
    document.getElementById('f')?.addEventListener('submit', event => {
      submits += 1;
      event.preventDefault();
    });
    const res = await send('pageBridge.type', { ...prepared, text: 'cats', submit: true });
    expect((el as HTMLInputElement).value).toBe('cats');
    expect(submits).toBe(0);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ submitted: false });
  });

  describe('contenteditable', () => {
    it('lets an editor that handles beforeinput insert the text, then verifies it by reading back', async () => {
      document.body.innerHTML = '<div id="ed" contenteditable="true" role="textbox" aria-label="Message"></div>';
      const { el, ...prepared } = await prepare('#ed');
      el.addEventListener('beforeinput', event => {
        event.preventDefault();
        el.textContent = `${el.textContent ?? ''}${(event as InputEvent).data ?? ''}`;
      });
      const inputs = record(el, ['input']);
      const res = await send('pageBridge.type', { ...prepared, text: 'Hi there' });
      expect(el.textContent).toBe('Hi there');
      expect(inputs).toEqual(['input']);
      expect((res as { data: Record<string, unknown> }).data).toMatchObject({ matches: true });
    });

    it('presses Enter in an editor with submit: true; its own typed text does not count as the target changing', async () => {
      document.body.innerHTML = '<div id="ed" contenteditable="true" aria-label="Message"></div>';
      const { el, ...prepared } = await prepare('#ed', true);
      el.addEventListener('beforeinput', event => {
        event.preventDefault();
        el.textContent = (event as InputEvent).data ?? '';
      });
      const keys = record(el, ['keydown']);
      const res = await send('pageBridge.type', { ...prepared, text: 'Ship it', submit: true });
      expect(keys).toEqual(['keydown:Enter']);
      expect((res as { data: Record<string, unknown> }).data).not.toHaveProperty('notSubmitted');
    });

    it('never inserts twice into an editor that cancels beforeinput and renders the text a moment later', async () => {
      document.body.innerHTML = '<div id="ed" contenteditable="true" aria-label="Message">Hi</div>';
      const { el, ...prepared } = await prepare('#ed');
      el.addEventListener('beforeinput', event => {
        event.preventDefault();
        const data = (event as InputEvent).data ?? '';
        setTimeout(() => {
          el.textContent = `${el.textContent ?? ''}${data}`;
        }, 20);
      });
      const exec = vi.fn((_cmd: string, _ui: boolean, value: string) => {
        el.textContent = `${el.textContent ?? ''}${value}`;
        return true;
      });
      Object.defineProperty(document, 'execCommand', { configurable: true, value: exec });
      const res = await send('pageBridge.type', { ...prepared, text: ' there' });
      expect(exec).not.toHaveBeenCalled();
      expect(el.textContent).toBe('Hi there');
      expect((res as { data: Record<string, unknown> }).data).toMatchObject({ matches: true });
    });

    it('falls back to execCommand insertText when synthetic beforeinput inserts nothing', async () => {
      document.body.innerHTML = '<div id="ed" contenteditable="true" aria-label="Message">Old</div>';
      const { el, ...prepared } = await prepare('#ed');
      const exec = vi.fn((_cmd: string, _ui: boolean, value: string) => {
        el.textContent = value;
        return true;
      });
      Object.defineProperty(document, 'execCommand', { configurable: true, value: exec });
      const res = await send('pageBridge.type', { ...prepared, text: 'New', clear: true });
      expect(exec).toHaveBeenCalledWith('insertText', false, 'New');
      expect(el.textContent).toBe('New');
      expect((res as { data: Record<string, unknown> }).data).toMatchObject({ matches: true });
    });
  });

  describe('fails closed before typing', () => {
    it.each([
      ['a read-only input', '<input id="x" name="x" readonly>', 'NOT_ENABLED', 'enabled'],
      ['a disabled input', '<input id="x" name="x" disabled>', 'NOT_ENABLED', 'enabled'],
      ['a button, which is not a text field', '<button id="x">Go</button>', 'NOT_ENABLED', 'enabled']
    ])('%s', async (_label, html, code, check) => {
      document.body.innerHTML = html;
      const { el, ...prepared } = await prepare('#x');
      const seen = record(el, ['focus', 'input', 'change']);
      const res = await send('pageBridge.type', { ...prepared, text: 'x' });
      expect(res).toMatchObject({ success: false, code });
      expect((res as { error: string }).error).toContain(`'${check}'`);
      expect((res as { error: string }).error).toMatch(/nothing was typed/i);
      expect(seen).toHaveLength(0);
    });

    it('a password field is never typed into, even if the background check missed it', async () => {
      document.body.innerHTML = '<label for="pw">Password</label><input id="pw" name="p1">';
      const { el, ...prepared } = await prepare('#pw');
      const res = await send('pageBridge.type', { ...prepared, text: 'hunter2' });
      expect(res).toMatchObject({ success: false, code: 'SENSITIVE_FIELD' });
      expect((el as HTMLInputElement).value).toBe('');
      expect(JSON.stringify(res)).not.toContain('hunter2');
    });

    it('TARGET_CHANGED when the element is not what the safety check judged', async () => {
      document.body.innerHTML = '<input id="q" name="q">';
      const { el, ...prepared } = await prepare('#q');
      const res = await send('pageBridge.type', { ...prepared, target: '', text: 'x' });
      expect(res).toMatchObject({ success: false, code: 'TARGET_CHANGED' });
      expect((el as HTMLInputElement).value).toBe('');
    });
  });

  it.each(['パスワード', 'カード番号', 'セキュリティコード'])(
    'a field labelled %s is the user’s step, with its kana intact',
    async label => {
      document.body.innerHTML = `<label for="f">${label}</label><input id="f" name="f">`;
      const { ref, target } = await prepare('#f');
      expect(target).toContain(label);
      expect(classifyToolAction('type', { ref, text: 'x' }, { pageUrl: 'https://shop.example.jp/p', target })).toBe('yourStep');
    }
  );

  it('describes a field with its label text, so the permission check sees a labelled password field', async () => {
    document.body.innerHTML = '<label for="pw">Password</label><input id="pw" name="p1">';
    const { target } = await prepare('#pw');
    expect(target).toContain('Password');
  });
});

// The real description the page bridge gives for type with submit, fed through the classifier the registry uses.
describe('type without a native value setter', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    resetPageBridgeState(document);
    vi.stubGlobal('chrome', { dom: { openOrClosedShadowRoot: (el: Element) => el.shadowRoot } });
  });

  afterEach(() => {
    resetPageBridgeState(document);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('refuses, fires nothing and never presses Enter, even with submit', async () => {
    document.body.innerHTML = '<form id="f" action="/search"><input id="q" name="q"></form>';
    const { el, ...prepared } = await prepare('#q', true);
    let submits = 0;
    document.getElementById('f')?.addEventListener('submit', event => {
      submits += 1;
      event.preventDefault();
    });
    const seen = record(el, ['input', 'change', 'keydown']);
    const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value') as PropertyDescriptor;
    Object.defineProperty(HTMLInputElement.prototype, 'value', { configurable: true, get: native.get, set: undefined });
    try {
      const res = (await send('pageBridge.type', { ...prepared, text: 'cats', submit: true })) as { success: false; error: string };
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/Nothing was typed/);
      expect(seen).toEqual([]);
      expect(submits).toBe(0);
    } finally {
      Object.defineProperty(HTMLInputElement.prototype, 'value', native);
    }
  });

  it('uses the native setter of a customized built-in input', async () => {
    document.body.innerHTML = '<input id="q" name="q">';
    const { el, ...prepared } = await prepare('#q');
    const subclass = Object.create(HTMLInputElement.prototype);
    Object.defineProperty(subclass, 'value', { configurable: true, get: () => '', set: () => {} });
    Object.setPrototypeOf(el, subclass);
    const res = await send('pageBridge.type', { ...prepared, text: 'cats' });
    expect(res.success).toBe(true);
    const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value') as PropertyDescriptor;
    expect(native.get?.call(el)).toBe('cats');
  });
});

describe('type with submit judges the field, its form and the submitter, whole', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    resetPageBridgeState(document);
    // Chrome gives content scripts chrome.dom.openOrClosedShadowRoot; press_key refuses every key without it.
    vi.stubGlobal('chrome', { dom: { openOrClosedShadowRoot: (el: Element) => el.shadowRoot } });
  });

  afterEach(() => {
    resetPageBridgeState(document);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const PAGE = { pageUrl: 'https://shop.example.com/account' };
  const LONG_ACTION = `/session/new?return_to=${'a'.repeat(1500)}`;
  const classify = async (selector: string): Promise<string> => {
    const { ref, target } = await prepare(selector, true);
    return classifyToolAction('type', { ref, text: 'x', submit: true }, { ...PAGE, target });
  };

  it.each([
    [
      'a sign-in form with a long action URL',
      `<form action="${LONG_ACTION}"><input id="email" name="email" type="email"><input id="pw" name="pw" type="password"><button>Go</button></form>`
    ],
    [
      'a long shipping form that ends in a card number',
      `<form action="/order"><input id="first" name="first_name">${Array.from({ length: 30 }, (_, i) => `<input name="address_line_${i}" aria-label="Address line ${i} of the shipping address">`).join('')}<input name="card" autocomplete="cc-number"><button>Order</button></form>`
    ],
    [
      'a textarea in a form with a password field',
      '<form action="/x"><textarea id="note" name="note"></textarea><input name="pw" type="password"></form>'
    ],
    [
      'an editor in a form with a card field',
      '<form action="/x"><div id="ed" contenteditable="true" aria-label="Note"></div><input name="cvc" autocomplete="cc-csc"></form>'
    ],
    [
      'a form whose Pay button sits outside it, linked with form="id"',
      '<form id="f" action="/x"><input id="amount" name="amount"></form><button form="f" formaction="/pay/confirm">Pay now</button>'
    ],
    ['a Place order button on a neutral page', '<form action="/orders"><input id="qty" name="qty"><button>Place order</button></form>'],
    ['an Authorize app button', '<form action="/apps"><input id="app" name="app"><button>Authorize app</button></form>'],
    [
      'a form without a submit button and a password field',
      '<form action="/x"><input id="user" name="user"><input name="secret" type="password"></form>'
    ]
  ])('%s is the user’s step', async (_label, html) => {
    document.body.innerHTML = html;
    const first = document.querySelector('form [id]') as HTMLElement;
    expect(await classify(`#${first.id}`)).toBe('yourStep');
  });

  it('a plain search form stays a write', async () => {
    document.body.innerHTML = '<form action="/search"><input id="q" name="q" type="search"></form>';
    expect(await classify('#q')).toBe('write');
  });

  // The field's kind comes from the bridge's verdict on the field itself: the form's action says where it goes.
  it('a search field in a form whose action is /account/search is a write, with and without submit', async () => {
    document.body.innerHTML =
      '<form action="/account/search"><input id="q" name="q" type="search" role="searchbox" aria-label="Search"><button>Search</button></form>';
    expect(await classify('#q')).toBe('write');
    const { ref, target } = await prepare('#q', false);
    expect(classifyToolAction('type', { ref, text: 'x' }, { ...PAGE, target })).toBe('write');
  });

  it('a hidden account_id input does not make a search form private', async () => {
    document.body.innerHTML =
      '<form action="/search"><input type="hidden" name="account_id" value="42"><input id="q" name="q" type="search"><button>Search</button></form>';
    expect(await classify('#q')).toBe('write');
  });

  it.each([
    ['an unlabelled field in a form posting to /pin/verify', '<form action="/pin/verify"><input id="f" name="v"></form>'],
    ['a password field under /account/search', '<form action="/account/search"><input id="f" name="p" type="password"></form>'],
    ['a card field under /account/search', '<form action="/account/search"><input id="f" name="n" autocomplete="cc-number"></form>'],
    ['an unlabelled six-digit code field only the bridge recognises', '<input id="f" type="tel" maxlength="6">']
  ])('%s is still the user’s step', async (_label, html) => {
    document.body.innerHTML = html;
    const { ref, target } = await prepare('#f', false);
    expect(classifyToolAction('type', { ref, text: 'x' }, { ...PAGE, target })).toBe('yourStep');
  });
});
