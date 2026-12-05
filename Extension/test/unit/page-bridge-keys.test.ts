// @vitest-environment happy-dom

// press_key and hover in the page bridge (design-chrome-extension.md section A): the same refs, checks and
// receipts as click, keys from a fixed allow-list, and Enter's implicit submission.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeKeyTarget, handlePageBridgeMessage, readPage, resetPageBridgeState } from '../../src/content/page-bridge-core';
import { classifyToolAction } from '../../src/shared/tools/action-class';

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

const BOX: Box = { left: 10, top: 20, width: 100, height: 40 };

function setBox(el: Element, box: Box): void {
  vi.spyOn(el, 'getBoundingClientRect').mockImplementation(
    () => ({ ...box, x: box.left, y: box.top, right: box.left + box.width, bottom: box.top + box.height, toJSON: () => box }) as DOMRect
  );
}

function hitTest(fn: (x: number, y: number) => Element | null): void {
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: vi.fn(fn) });
}

function refOf(content: string, needle: string): number {
  const match = content
    .split('\n')
    .find(line => line.includes(needle))
    ?.match(/\[(\d+)\]/);
  if (!match) {
    throw new Error(`No ref for ${needle} in:\n${content}`);
  }
  return Number(match[1]);
}

type BridgeResult = { success: true; data: Record<string, unknown> } | { success: false; error: string; code: string };

async function send(action: string, payload: Record<string, unknown>): Promise<BridgeResult> {
  return handlePageBridgeMessage({ action, payload }, document) as Promise<BridgeResult>;
}

async function describeNow(payload: Record<string, unknown>): Promise<string> {
  const res = await handlePageBridgeMessage({ action: 'pageBridge.describeRef', payload }, document);
  expect(res.success).toBe(true);
  return (res as { data: string }).data;
}

/** What the background would send for a ref: the ref, the read's scope and the described target. */
async function prepare(needle: string, submit = false): Promise<{ ref: number; scope: string; target: string }> {
  const read = readPage({ mode: 'interactive' }, document);
  const ref = refOf(read.content, needle);
  const scope = read.refScope ?? '';
  return { ref, scope, target: await describeNow({ ref, scope, ...(submit ? { submit } : {}) }) };
}

function recordKeys(el: EventTarget): KeyboardEvent[] {
  const seen: KeyboardEvent[] = [];
  for (const type of ['keydown', 'keypress', 'keyup']) {
    el.addEventListener(type, event => seen.push(event as KeyboardEvent));
  }
  return seen;
}

beforeEach(() => {
  document.body.replaceChildren();
  resetPageBridgeState(document);
  history.replaceState(null, '', '/keys-lab');
  // Chrome gives content scripts chrome.dom.openOrClosedShadowRoot; happy-dom only knows open roots.
  vi.stubGlobal('chrome', { dom: { openOrClosedShadowRoot: (el: Element) => el.shadowRoot } });
});

afterEach(() => {
  resetPageBridgeState(document);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('press_key', () => {
  it('focuses the ref after the click checks, then sends keydown and keyup with key and code, no keyCode', async () => {
    document.body.innerHTML = '<ul role="listbox" id="list" tabindex="0"><li>One</li></ul>';
    const list = document.getElementById('list') as HTMLElement;
    const { ref, scope, target } = await prepare('listbox');
    setBox(list, BOX);
    hitTest(() => list);
    const seen = recordKeys(list);

    const res = await send('pageBridge.pressKey', { ref, scope, target, key: 'ArrowDown' });

    expect(res.success).toBe(true);
    expect(document.activeElement).toBe(list);
    expect(seen.map(e => e.type)).toEqual(['keydown', 'keyup']);
    for (const event of seen) {
      expect(event.key).toBe('ArrowDown');
      expect(event.code).toBe('ArrowDown');
      expect(event.keyCode).toBe(0);
      expect(event.bubbles).toBe(true);
      expect(event.cancelable).toBe(true);
      expect(event.composed).toBe(true);
    }
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({
      events: ['keydown', 'keyup'],
      key: 'ArrowDown',
      tag: 'ul',
      submitted: false
    });
  });

  it('sends keypress for printable keys only, with modifiers and the matching code', async () => {
    document.body.innerHTML = '<input id="q" aria-label="Search">';
    const field = document.getElementById('q') as HTMLInputElement;
    field.focus();
    const seen = recordKeys(field);

    const res = await send('pageBridge.pressKey', { target: await describeNow({ submit: false }), key: 'k', modifiers: ['ctrl', 'shift'] });

    expect(res.success).toBe(true);
    expect(seen.map(e => e.type)).toEqual(['keydown', 'keypress', 'keyup']);
    expect(seen[0]).toMatchObject({ key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false });

    seen.length = 0;
    await send('pageBridge.pressKey', { target: await describeNow({ submit: false }), key: 'Space' });
    expect(seen.map(e => e.type)).toEqual(['keydown', 'keypress', 'keyup']);
    expect(seen[0]).toMatchObject({ key: ' ', code: 'Space' });
  });

  it.each(['F5', 'Control', 'ab', '', 'Enter\n'])('refuses %j as a typed error, sending nothing', async key => {
    document.body.innerHTML = '<input id="q">';
    const field = document.getElementById('q') as HTMLInputElement;
    field.focus();
    const seen = recordKeys(field);
    const res = await send('pageBridge.pressKey', { target: await describeNow({ submit: false }), key });
    expect(res).toMatchObject({ success: false, code: 'UNSUPPORTED_KEY' });
    expect((res as { error: string }).error).toContain('Escape');
    expect(seen).toHaveLength(0);
  });

  it('refuses with TARGET_CHANGED when focus moved since the safety check, sending nothing', async () => {
    document.body.innerHTML = '<input id="a" aria-label="First"><input id="b" aria-label="Second">';
    const first = document.getElementById('a') as HTMLInputElement;
    first.focus();
    const target = await describeNow({ submit: true });
    (document.getElementById('b') as HTMLInputElement).focus();
    const seen = recordKeys(document);
    const res = await send('pageBridge.pressKey', { target, key: 'Enter' });
    expect(res).toMatchObject({ success: false, code: 'TARGET_CHANGED' });
    expect(seen).toHaveLength(0);
  });

  it('a failed check on the ref is a typed error and nothing is pressed', async () => {
    document.body.innerHTML = '<button id="b">Menu</button><div id="overlay"></div>';
    const button = document.getElementById('b') as HTMLElement;
    const { ref, scope, target } = await prepare('Menu');
    setBox(button, BOX);
    hitTest(() => document.getElementById('overlay'));
    const seen = recordKeys(button);
    const res = await send('pageBridge.pressKey', { ref, scope, target, key: 'Enter' });
    expect(res).toMatchObject({ success: false, code: 'NOT_COVERED' });
    expect((res as { error: string }).error).toMatch(/Nothing was pressed/);
    expect(seen).toHaveLength(0);
  });

  it('Enter in a form field submits the form with requestSubmit, which synthetic keys never do', async () => {
    document.body.innerHTML =
      '<form id="f" action="/subscribe"><input id="email" name="email" aria-label="Email"><button>Subscribe</button></form>';
    const form = document.getElementById('f') as HTMLFormElement;
    const submitted = vi.fn((event: Event) => event.preventDefault());
    form.addEventListener('submit', submitted);
    const { ref, scope, target } = await prepare('Email', true);
    setBox(document.getElementById('email') as Element, BOX);
    hitTest(() => document.getElementById('email'));

    const res = await send('pageBridge.pressKey', { ref, scope, target, key: 'Enter' });

    expect(submitted).toHaveBeenCalledTimes(1);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ submitted: true });
  });

  it('Enter does not submit when the page handled keydown itself, nor from a textarea', async () => {
    document.body.innerHTML =
      '<form id="f"><input id="chat" aria-label="Chat"><textarea id="note" aria-label="Note"></textarea><button>Send</button></form>';
    const form = document.getElementById('f') as HTMLFormElement;
    const submitted = vi.fn((event: Event) => event.preventDefault());
    form.addEventListener('submit', submitted);
    const chat = document.getElementById('chat') as HTMLInputElement;
    chat.addEventListener('keydown', event => event.preventDefault());
    chat.focus();
    const handled = await send('pageBridge.pressKey', { target: await describeNow({ submit: true }), key: 'Enter' });
    (document.getElementById('note') as HTMLTextAreaElement).focus();
    const fromTextarea = await send('pageBridge.pressKey', { target: await describeNow({ submit: true }), key: 'Enter' });

    expect(submitted).not.toHaveBeenCalled();
    expect((handled as { data: Record<string, unknown> }).data).toMatchObject({ submitted: false });
    expect((fromTextarea as { data: Record<string, unknown> }).data).toMatchObject({ submitted: false });
  });

  it('for Enter, describes the form it would submit: its fields and submit button', async () => {
    document.body.innerHTML =
      '<form action="/pay"><input id="name" name="name" aria-label="Name"><input name="cc" autocomplete="cc-number"><button>Place order</button></form>';
    (document.getElementById('name') as HTMLInputElement).focus();
    const plain = await describeNow({ submit: false });
    const forEnter = await describeNow({ submit: true });
    expect(plain).not.toContain('cc-number');
    expect(forEnter).toContain('cc-number');
    expect(forEnter).toContain('Place order');
  });
  it('Ctrl+Enter in a form field still submits it, judged as Enter with the form (submit: true)', async () => {
    document.body.innerHTML = '<form id="f"><input id="q" aria-label="Search"><button>Search</button></form>';
    const submitted = vi.fn((event: Event) => event.preventDefault());
    (document.getElementById('f') as HTMLFormElement).addEventListener('submit', submitted);
    (document.getElementById('q') as HTMLInputElement).focus();
    const res = await send('pageBridge.pressKey', { target: await describeNow({ submit: true }), key: 'Enter', modifiers: ['ctrl'] });
    expect(submitted).toHaveBeenCalledTimes(1);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ submitted: true });
  });

  it('does not submit when keydown removed the submit button the safety check saw', async () => {
    document.body.innerHTML = '<form id="f"><input id="q" aria-label="Search"><button id="go">Search</button></form>';
    const submitted = vi.fn((event: Event) => event.preventDefault());
    (document.getElementById('f') as HTMLFormElement).addEventListener('submit', submitted);
    const field = document.getElementById('q') as HTMLInputElement;
    field.addEventListener('keydown', () => document.getElementById('go')?.remove());
    field.focus();
    const res = await send('pageBridge.pressKey', { target: await describeNow({ submit: true }), key: 'Enter' });
    expect(submitted).not.toHaveBeenCalled();
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ submitted: false });
  });

  it.each([
    ['the form action', '/checkout/pay', (form: HTMLFormElement) => form.setAttribute('action', '/checkout/pay')],
    ['the form action', '/oauth/authorize', (form: HTMLFormElement) => form.setAttribute('action', '/oauth/authorize')],
    ['the form action', '/signin', (form: HTMLFormElement) => form.setAttribute('action', '/signin')],
    ['the submitter’s formaction', '/pay', (form: HTMLFormElement) => form.querySelector('button')?.setAttribute('formaction', '/pay')]
  ])('does not submit when keydown points %s at %s, and says the user submits it', async (_what, _url, change) => {
    document.body.innerHTML = '<form id="f" action="/search"><input id="q" aria-label="Search"><button>Search</button></form>';
    const form = document.getElementById('f') as HTMLFormElement;
    const submitted = vi.fn((event: Event) => event.preventDefault());
    form.addEventListener('submit', submitted);
    const field = document.getElementById('q') as HTMLInputElement;
    field.addEventListener('keydown', () => change(form));
    field.focus();
    const res = await send('pageBridge.pressKey', { target: await describeNow({ submit: true }), key: 'Enter' });
    expect(submitted).not.toHaveBeenCalled();
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ submitted: false });
    expect((res as { data: { notSubmitted?: string } }).data.notSubmitted).toMatch(/the user submits it/);
  });

  it('still submits when keydown points the form at another plain page', async () => {
    document.body.innerHTML = '<form id="f" action="/search"><input id="q" aria-label="Search"><button>Search</button></form>';
    const form = document.getElementById('f') as HTMLFormElement;
    const submitted = vi.fn((event: Event) => event.preventDefault());
    form.addEventListener('submit', submitted);
    const field = document.getElementById('q') as HTMLInputElement;
    field.addEventListener('keydown', () => form.setAttribute('action', '/results'));
    field.focus();
    const res = await send('pageBridge.pressKey', { target: await describeNow({ submit: true }), key: 'Enter' });
    expect(submitted).toHaveBeenCalledTimes(1);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ submitted: true });
  });

  it('with a ref inside a button, refuses NOT_TARGET: the key would reach an unjudged button', async () => {
    document.body.innerHTML = '<button id="b"><span id="inner" tabindex="0">Buy</span></button>';
    const inner = document.getElementById('inner') as HTMLElement;
    const read = readPage({ mode: 'interactive' }, document);
    const ref = refOf(read.content, 'span');
    const scope = read.refScope ?? '';
    const target = await describeNow({ ref, scope, submit: false });
    setBox(inner, BOX);
    hitTest(() => inner);
    const seen = recordKeys(document);
    const res = await send('pageBridge.pressKey', { ref, scope, target, key: 'Escape' });
    expect(res).toMatchObject({ success: false, code: 'NOT_TARGET' });
    expect(seen).toHaveLength(0);
  });
});

describe('press_key Enter: the real description feeds Your step', () => {
  const judge = (el: Element, submit: boolean) =>
    classifyToolAction('press_key', { key: 'Enter' }, { pageUrl: 'https://shop.example.com/keys', target: describeKeyTarget(el, submit) });

  it('a password field in a form with a long action is a Your step, with or without submit', () => {
    const action = `https://id.example.com/api/v1/authn/session/continue?flow=${'f'.repeat(120)}&state=${'s'.repeat(160)}`;
    document.body.innerHTML = `<form action="${action}"><input type="email" name="identifier" aria-label="Email"><input type="password" id="pw" name="credentials.passcode" aria-label="Your secret"><button>Next</button></form>`;
    const pw = document.getElementById('pw') as HTMLElement;
    expect(judge(pw, false)).toBe('yourStep');
    expect(judge(pw, true)).toBe('yourStep');
  });

  it('a card number after ten labelled shipping fields is a Your step', () => {
    const fields = Array.from(
      { length: 10 },
      (_, i) => `<label>Shipping line ${i} for the parcel<input name="ship${i}" id="s${i}"></label>`
    ).join('');
    document.body.innerHTML = `<form action="/orders/new">${fields}<input name="pan" autocomplete="cc-number" aria-label="Number"><button>Continue</button></form>`;
    expect(judge(document.getElementById('s0') as Element, true)).toBe('yourStep');
  });

  it('a textarea, a form with no submit button and a contenteditable outside a form are judged with their surroundings', () => {
    document.body.innerHTML =
      '<form><textarea id="note" aria-label="Note"></textarea><input autocomplete="cc-number" aria-label="Number"></form>'
      + '<form><input id="a" aria-label="Name"><input aria-label="Code" autocomplete="one-time-code"></form>'
      + '<div class="checkout"><div id="ce" contenteditable="true" aria-label="Notes"></div><button>Pay now</button></div>';
    for (const id of ['note', 'a', 'ce']) {
      expect(judge(document.getElementById(id) as Element, true)).toBe('yourStep');
    }
  });

  it('covers the cases A3 reuses: long action, 30 fields, textarea, editor and no submit button', () => {
    const fields = Array.from({ length: 30 }, (_, i) => `<label>Shipping field ${i}<input id="ship${i}" name="ship${i}"></label>`).join('');
    document.body.innerHTML =
      `<form action="https://id.example.com/login/continue?state=${'x'.repeat(1500)}"><input id="email" type="email" aria-label="Email"><input type="password" aria-label="Password"><button>Sign in</button></form>`
      + `<form action="/ship">${fields}<input autocomplete="cc-number" aria-label="Number"><button>Continue</button></form>`
      + '<form><textarea id="ta" aria-label="Note"></textarea><input type="password" aria-label="Password"><button>Save</button></form>'
      + '<form><div id="editor" contenteditable="true" aria-label="Message"></div><input autocomplete="cc-csc" aria-label="Code"><button>Send</button></form>'
      + '<form><input id="user" aria-label="User"><input type="password" aria-label="Password"></form>';
    for (const id of ['email', 'ship0', 'ta', 'editor', 'user']) {
      expect([id, judge(document.getElementById(id) as Element, true)]).toEqual([id, 'yourStep']);
    }
  });

  it('includes controls linked to the form from outside it, such as its submitter', () => {
    document.body.innerHTML =
      '<form id="f" action="/x"><input id="q" name="q"></form><button form="f" formaction="/pay/confirm">Pay now</button>'
      + '<form id="g" action="/y"><input id="r" name="r"><button>Next</button></form><input form="g" autocomplete="cc-number" aria-label="Number">';
    expect(judge(document.getElementById('q') as Element, true)).toBe('yourStep');
    expect(judge(document.getElementById('r') as Element, true)).toBe('yourStep');
  });

  it('without a form, does not climb into a header or take buttons before the field', () => {
    document.body.innerHTML =
      '<header><div><input id="search" type="search" aria-label="Search"></div><nav><button>Subscribe</button></nav></header>'
      + '<section><h2>General</h2><button>Subscribe</button><div><textarea id="chat" aria-label="Message"></textarea></div></section>';
    expect(judge(document.getElementById('search') as Element, true)).toBe('write');
    expect(judge(document.getElementById('chat') as Element, true)).toBe('write');
  });

  it('stays within 64 KB on normal pages: long selects in a form, and a field among many cards', () => {
    const options = Array.from({ length: 250 }, (_, i) => `<option>Country number ${i} with a long name</option>`).join('');
    const cards = Array.from({ length: 400 }, (_, i) => `<div role="button">Card ${i} ${'text '.repeat(20)}</div>`).join('');
    document.body.innerHTML =
      `<form action="/search"><input id="q" aria-label="Search"><select>${options}</select><select>${options}</select><select>${options}</select><button>Search</button></form>`
      + `<div id="root"><aside><div><input id="side" aria-label="Filter"></div></aside><main>${cards}</main></div>`;
    expect(judge(document.getElementById('q') as Element, true)).toBe('write');
    expect(judge(document.getElementById('side') as Element, true)).toBe('write');
  });

  it('ignores contenteditable="false" nodes in the form', () => {
    document.body.innerHTML =
      '<form><input id="q" aria-label="Search"><div contenteditable="false" aria-label="password hint"></div><button>Go</button></form>';
    expect(judge(document.getElementById('q') as Element, true)).toBe('write');
  });

  it('without a form, a payment button further up, behind a nearer one, or in an aside or footer hands over', () => {
    document.body.innerHTML =
      '<div><div><div><div><input id="far" aria-label="Name"></div></div></div><button>Pay now</button></div>'
      + '<div><button>Pay now</button><div><input id="before" aria-label="Name"></div></div>'
      + '<div><div><input id="coupon" aria-label="Coupon"><button>Apply</button></div><button>Place order</button></div>'
      + '<aside><div><input id="side" aria-label="Gift note"></div><button>Pay</button></aside>'
      + '<footer><input id="foot" aria-label="Email"><button>Buy now</button></footer>';
    for (const id of ['far', 'coupon', 'side', 'foot']) {
      expect([id, judge(document.getElementById(id) as Element, true)]).toEqual([id, 'yourStep']);
    }
    // Known limit (review of #285): only buttons after the field count, so a Pay button before it is not judged.
    expect(judge(document.getElementById('before') as Element, true)).toBe('write');
  });

  it('judges scope buttons on their normalised text, keeping Your step words past the head: hidden text, inline styles, full-width letters, aria-labelledby', () => {
    document.body.innerHTML =
      `<form><input id="a" aria-label="Note"><button type="button"><span class="sr-only">${'x'.repeat(210)}</span> Pay</button></form>`
      + '<form><input id="b" aria-label="Note"><button id="svg-btn" type="button"></button></form>'
      + '<form><input id="c" aria-label="Note"><button type="button">Ｐａｙ now</button></form>'
      + '<form><input id="d" aria-label="Note"><button type="button" aria-labelledby="lbl"></button><span id="lbl">Pay now</span></form>';
    // happy-dom drops text after an SVG <style> parsed from markup, so this button is built with DOM calls.
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    style.textContent = '.icon{fill:currentColor}'.repeat(12);
    svg.append(style);
    document.getElementById('svg-btn')?.append(svg, ' Pay');
    for (const id of ['a', 'b', 'c', 'd']) {
      expect([id, judge(document.getElementById(id) as Element, true)]).toEqual([id, 'yourStep']);
    }
  });

  it('stays a write next to unrelated buttons: a product section, an article ad, a cookie banner', () => {
    document.body.innerHTML =
      '<div id="shop"><div class="topbar"><input id="search" type="search" aria-label="Search"></div>'
      + '<section class="products"><button>Add to cart</button><button>Buy now</button></section></div>'
      + '<article><h2>Post</h2><div><textarea id="comment" aria-label="Comment"></textarea></div><footer><button>Buy now</button></footer></article>'
      + '<div id="app"><div><input id="q" aria-label="Search"></div><div style="position: fixed; bottom: 0">We use cookies <button>I agree</button></div>'
      + '<div role="dialog" aria-modal="true"><button>Authorize</button></div></div>';
    for (const id of ['search', 'comment', 'q']) {
      expect([id, judge(document.getElementById(id) as Element, true)]).toEqual([id, 'write']);
    }
  });

  it('stays within 64 KB next to 400 rich cards, in a sidebar and in a form, and still hands over on long hidden text', () => {
    const cards = Array.from({ length: 400 }, (_, i) => `<div role="button"><b>Product ${i}</b> ${'description '.repeat(17)}</div>`).join(
      ''
    );
    document.body.innerHTML =
      `<div><aside><div><input id="side" aria-label="Filter"></div></aside><main>${cards}</main></div>`
      + `<form action="/filter"><input id="inform" aria-label="Filter">${cards}<button>Filter</button></form>`
      + `<form><input id="long" aria-label="Note"><button type="button">${'detail '.repeat(60)} Pay now</button></form>`;
    expect(judge(document.getElementById('side') as Element, true)).toBe('write');
    expect(judge(document.getElementById('inform') as Element, true)).toBe('write');
    expect(judge(document.getElementById('long') as Element, true)).toBe('yourStep');
  });

  it('hands over when the field and Pay share a section, main, dialog or a fixed checkout bar', () => {
    document.body.innerHTML =
      '<section><input id="in-section" name="email"><button>Pay $20</button></section>'
      + '<main><div><input id="in-main" aria-label="Email"></div><div><button>Pay $20</button></div></main>'
      + '<div role="dialog" aria-modal="true"><div><input id="in-dialog" aria-label="Email"></div><button>Pay $20</button></div>'
      + '<div class="co"><div><input id="fixed-bar" aria-label="Email"></div><div style="position: fixed; bottom: 0"><button>Place order</button></div></div>'
      + '<div role="dialog"><div><input id="dialog-footer" aria-label="Email"></div><footer><button>Pay $20</button></footer></div>';
    for (const id of ['in-section', 'in-main', 'in-dialog', 'fixed-bar', 'dialog-footer']) {
      expect([id, judge(document.getElementById(id) as Element, true)]).toEqual([id, 'yourStep']);
    }
  });

  it('judges far and fixed-bar buttons on identifiers split into words (confirm_purchase, authorizeRecurringCharge)', () => {
    document.body.innerHTML =
      '<div><div><div><div><input id="far" aria-label="Name"></div></div></div><button>confirm_purchase</button></div>'
      + '<div class="co"><div><input id="fixed-bar" aria-label="Email"></div><div style="position: fixed; bottom: 0"><button>placeOrder</button></div></div>'
      + '<div><div><div><div><input id="consent" aria-label="Name"></div></div></div><button>authorizeRecurringCharge</button></div>';
    for (const id of ['far', 'fixed-bar', 'consent']) {
      expect([id, judge(document.getElementById(id) as Element, true)]).toEqual([id, 'yourStep']);
    }
    // An article's ad slot still drops shopping-ad words, split or not.
    document.body.innerHTML =
      '<article><h2>Post</h2><div><textarea id="comment" aria-label="Comment"></textarea></div><footer><button>buy_now</button></footer></article>';
    expect(judge(document.getElementById('comment') as Element, true)).toBe('write');
  });

  it('finds payment words across the 80-character head of long button text', () => {
    document.body.innerHTML =
      `<form><input id="pay" aria-label="Note"><button type="button">${'a'.repeat(78)} Pay now</button></form>`
      + `<form><input id="order" aria-label="Note"><button type="button">${'a'.repeat(73)} Place order</button></form>`;
    expect(judge(document.getElementById('pay') as Element, true)).toBe('yourStep');
    expect(judge(document.getElementById('order') as Element, true)).toBe('yourStep');
  });

  it('known limit: a Pay button in a sibling section is not judged (it would bring back product-page false positives)', () => {
    document.body.innerHTML =
      '<div class="co"><section><input id="e" aria-label="Email"></section><section><button>Pay $20</button></section></div>';
    expect(judge(document.getElementById('e') as Element, true)).toBe('write');
  });

  it("hands over on checkout words in an article's own footer or aside, but not on shopping-ad words there", () => {
    document.body.innerHTML =
      '<article class="checkout"><div class="body"><input id="art-footer" name="email"></div><footer><button>Place order</button></footer></article>'
      + '<article><div><input id="art-aside" aria-label="Email"></div><aside><button>Pay now</button></aside></article>'
      + '<article><div><textarea id="art-ad" aria-label="Comment"></textarea></div><footer><button>Shop now</button><button>Add to cart</button></footer></article>';
    expect(judge(document.getElementById('art-footer') as Element, true)).toBe('yourStep');
    expect(judge(document.getElementById('art-aside') as Element, true)).toBe('yourStep');
    expect(judge(document.getElementById('art-ad') as Element, true)).toBe('write');
  });

  it('keeps kana voicing marks in the form’s other controls, as the field’s own description does', () => {
    document.body.innerHTML =
      '<form action="/x"><input id="id" name="id" aria-label="ID"><input name="k" aria-label="パスワード"><button>ログイン</button></form>';
    const target = describeKeyTarget(document.getElementById('id') as Element, true);
    expect(target).toContain('input k パスワード');
    expect(target).not.toContain('ハスワート');
  });

  it('a plain search form stays a write', () => {
    document.body.innerHTML = '<form action="/search"><input id="q" name="q" aria-label="Search notes"><button>Search</button></form>';
    expect(judge(document.getElementById('q') as Element, true)).toBe('write');
  });
});

describe('hover', () => {
  it('runs the click checks, then sends over, enter and move at the centre to the judged element, never a child; enter reaches ancestors', async () => {
    document.body.innerHTML = '<li id="menu"><button id="b"><span id="label">Products</span></button><ul hidden id="sub"></ul></li>';
    const menu = document.getElementById('menu') as HTMLElement;
    const button = document.getElementById('b') as HTMLElement;
    const label = document.getElementById('label') as HTMLElement;
    menu.addEventListener('mouseenter', () => {
      (document.getElementById('sub') as HTMLElement).hidden = false;
    });
    const { ref, scope } = await prepare('Products');
    setBox(button, BOX);
    hitTest(() => label);
    const seen: string[] = [];
    const onLabel = vi.fn();
    label.addEventListener('mouseover', onLabel);
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove', 'click']) {
      button.addEventListener(type, event => seen.push(`${type}:${(event as MouseEvent).clientX},${(event as MouseEvent).clientY}`));
    }

    const res = await send('pageBridge.hover', { ref, scope });

    expect(res.success).toBe(true);
    expect(seen).toEqual([
      'pointerover:60,40',
      'pointerenter:60,40',
      'mouseover:60,40',
      'mouseenter:60,40',
      'pointermove:60,40',
      'mousemove:60,40'
    ]);
    expect((document.getElementById('sub') as HTMLElement).hidden).toBe(false);
    expect((res as { data: Record<string, unknown> }).data).toEqual({ url: expect.stringContaining('/keys-lab') });
    expect(onLabel).not.toHaveBeenCalled();
  });

  it('a covered element is a typed error and nothing is hovered', async () => {
    document.body.innerHTML = '<button id="b">Products</button><div id="overlay"></div>';
    const button = document.getElementById('b') as HTMLElement;
    const { ref, scope } = await prepare('Products');
    setBox(button, BOX);
    hitTest(() => document.getElementById('overlay'));
    const over = vi.fn();
    button.addEventListener('mouseover', over);
    const res = await send('pageBridge.hover', { ref, scope });
    expect(res).toMatchObject({ success: false, code: 'NOT_COVERED' });
    expect((res as { error: string }).error).toMatch(/Nothing was hovered/);
    expect(over).not.toHaveBeenCalled();
  });

  it('a stale ref fails closed and nothing is hovered', async () => {
    document.body.innerHTML = '<button id="b">Products</button>';
    const { ref, scope } = await prepare('Products');
    const over = vi.fn();
    const button = document.getElementById('b') as HTMLElement;
    button.addEventListener('mouseover', over);
    button.remove();
    const res = await send('pageBridge.hover', { ref, scope });
    expect(res).toMatchObject({ success: false, code: 'STALE_REF' });
    expect(over).not.toHaveBeenCalled();
  });
});
