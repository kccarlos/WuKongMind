// @vitest-environment happy-dom

// The click action layer (design-chrome-extension.md section A): refs from an interactive read, actionability checks
// before anything is sent, the full pointer sequence at the centre, and a receipt in three parts.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handlePageBridgeMessage, readPage, resetPageBridgeState } from '../../src/content/page-bridge-core';
import { yourStepOf } from '../../src/shared/tools/action-class';

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

const BOX: Box = { left: 10, top: 20, width: 100, height: 40 };

function setBox(el: Element, box: Box | (() => Box)): void {
  vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => {
    const b = typeof box === 'function' ? box() : box;
    return { ...b, x: b.left, y: b.top, right: b.left + b.width, bottom: b.top + b.height, toJSON: () => b } as DOMRect;
  });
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

/** Reads the page, then returns what the background would send: the ref, the read's scope and the described target. */
async function prepare(needle: string): Promise<{ ref: number; scope: string; target: string }> {
  const read = readPage({ mode: 'interactive' }, document);
  const ref = refOf(read.content, needle);
  const scope = read.refScope ?? '';
  const described = await handlePageBridgeMessage({ action: 'pageBridge.describeRef', payload: { ref, scope } }, document);
  expect(described.success).toBe(true);
  return { ref, scope, target: (described as { data: string }).data };
}

async function click(payload: Record<string, unknown>) {
  return handlePageBridgeMessage({ action: 'pageBridge.click', payload }, document) as Promise<
    { success: true; data: Record<string, unknown> } | { success: false; error: string; code: string }
  >;
}

function recordEvents(el: Element): Array<{ type: string; target: EventTarget | null; event: MouseEvent }> {
  const seen: Array<{ type: string; target: EventTarget | null; event: MouseEvent }> = [];
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    el.addEventListener(type, event => seen.push({ type, target: event.target, event: event as MouseEvent }));
  }
  return seen;
}

/** Reads, describes and clicks the element with this id, giving every element a box and the element the hit test. */
async function clickById(id: string, root: Document | ShadowRoot = document, other?: [Element, Box]) {
  const read = readPage({ mode: 'interactive' }, document);
  const ref = refOf(read.content, `id="${id}"`);
  const el = root.getElementById(id) as HTMLElement;
  setBox(el, BOX);
  // Another element with its own box (left, top) is hit at its own centre; everything else hits the element.
  if (other) setBox(other[0], other[1]);
  const hit = (x: number): Element => (other && x === other[1].left + other[1].width / 2 ? other[0] : el);
  hitTest(hit);
  Object.defineProperty(root, 'elementFromPoint', { configurable: true, value: hit });
  const described = await handlePageBridgeMessage({ action: 'pageBridge.describeRef', payload: { ref, scope: read.refScope } }, document);
  const target = described.success ? (described as { data: string }).data : '';
  return click({ ref, scope: read.refScope, target });
}

describe('click on a ref', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    resetPageBridgeState(document);
    history.replaceState(null, '', '/start');
    // Chrome gives content scripts chrome.dom.openOrClosedShadowRoot; happy-dom only knows open roots.
    vi.stubGlobal('chrome', { dom: { openOrClosedShadowRoot: (el: Element) => el.shadowRoot } });
  });

  afterEach(() => {
    resetPageBridgeState(document);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('sends pointerdown, mousedown, pointerup, mouseup and click at the centre to the judged element itself, once', async () => {
    document.body.innerHTML = '<button id="go"><span id="label">Go</span></button><p id="out"></p>';
    const button = document.getElementById('go') as HTMLButtonElement;
    const label = document.getElementById('label') as HTMLElement;
    const { ref, scope, target } = await prepare('Go');
    setBox(button, BOX);
    hitTest(() => label);
    const seen = recordEvents(button);
    button.addEventListener('click', () => {
      (document.getElementById('out') as HTMLElement).textContent = 'clicked';
    });

    const res = await click({ ref, scope, target });

    expect(res.success).toBe(true);
    expect(seen.map(e => e.type)).toEqual(['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
    for (const { event, target: eventTarget } of seen) {
      expect(eventTarget).toBe(button);
      expect(event.bubbles).toBe(true);
      expect(event.composed).toBe(true);
      expect(event.clientX).toBe(60);
      expect(event.clientY).toBe(40);
      expect(event.button).toBe(0);
    }
    expect(seen.map(e => e.event.buttons)).toEqual([1, 1, 0, 0, 0]);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ reacted: 'dom', url: expect.stringContaining('/start') });
  });

  it('never lets an unjudged element at the centre take the click (a transparent submit button inside a div)', async () => {
    document.body.innerHTML =
      '<form id="pay" action="/checkout/place"></form><div role="button" tabindex="0" id="more">Show more<button id="hidden" form="pay" type="submit"></button></div>';
    const div = document.getElementById('more') as HTMLElement;
    const inner = document.getElementById('hidden') as HTMLElement;
    const submitted = vi.fn();
    document.getElementById('pay')?.addEventListener('submit', submitted);
    const innerClicks = recordEvents(inner);
    const prepared = await prepare('Show more');
    setBox(div, BOX);
    hitTest(() => inner);
    const res = await click(prepared);
    expect(res.success).toBe(true);
    expect(innerClicks).toHaveLength(0);
    expect(submitted).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a focusable span inside a submit button',
      '<form id="pay" action="/checkout/pay"></form><button type="submit" form="pay">Pay $49 <span tabindex="0">Details</span></button>',
      '>Details',
      'button'
    ],
    [
      'a role=button span inside a link',
      '<a href="/checkout/pay"><span role="button" tabindex="0">More info</span></a>',
      'role="button"',
      'a'
    ],
    [
      'a label that forwards to another control',
      '<form action="/cart/update"><button id="b" name="place_order">Place order</button></form><label for="b" tabindex="0">Remove coupon</label>',
      'Remove coupon',
      'button'
    ]
  ])('refuses %s with NOT_TARGET naming the element that would really be activated', async (_label, html, needle, outer) => {
    document.body.innerHTML = html;
    const prepared = await prepare(needle);
    const all = Array.from(document.querySelectorAll('*'));
    for (const el of all) {
      setBox(el, BOX);
    }
    hitTest(() => all.reverse().find(el => el.children.length === 0) ?? null);
    const submitted = vi.fn();
    document.querySelector('form')?.addEventListener('submit', submitted);
    const res = await click(prepared);
    expect(res).toMatchObject({ success: false, code: 'NOT_TARGET' });
    expect((res as { error: string }).error).toContain(`<${outer}>`);
    expect(submitted).not.toHaveBeenCalled();
  });

  it('refuses with TARGET_CHANGED when the text changes while its box is being checked', async () => {
    document.body.innerHTML = '<button id="b">Cancel</button>';
    const button = document.getElementById('b') as HTMLElement;
    const prepared = await prepare('Cancel');
    let calls = 0;
    setBox(button, () => {
      calls += 1;
      if (calls === 2) {
        button.textContent = 'Place order';
      }
      return BOX;
    });
    hitTest(() => button);
    const seen = recordEvents(button);
    expect(await click(prepared)).toMatchObject({ success: false, code: 'TARGET_CHANGED' });
    expect(seen).toHaveLength(0);
  });

  it('refuses with TARGET_CHANGED when formaction or form is added after it was judged', async () => {
    document.body.innerHTML = '<form id="pay" action="/checkout/place"></form><button id="b">Continue</button>';
    const button = document.getElementById('b') as HTMLElement;
    const prepared = await prepare('Continue');
    setBox(button, BOX);
    hitTest(() => button);
    button.setAttribute('formaction', '/checkout/place');
    expect(await click(prepared)).toMatchObject({ success: false, code: 'TARGET_CHANGED' });
    button.removeAttribute('formaction');
    button.setAttribute('form', 'pay');
    expect(await click(prepared)).toMatchObject({ success: false, code: 'TARGET_CHANGED' });
  });

  it('reports reacted: none when the page does not change, and focus when focus moves', async () => {
    document.body.innerHTML = '<button id="idle">Idle</button><button id="focuser">Focus</button><input id="field">';
    const idle = document.getElementById('idle') as HTMLElement;
    const focuser = document.getElementById('focuser') as HTMLElement;
    const first = await prepare('Idle');
    setBox(idle, BOX);
    hitTest(() => idle);
    const quiet = await click(first);
    expect((quiet as { data: Record<string, unknown> }).data).toMatchObject({ reacted: 'none' });

    const second = await prepare('Focus');
    setBox(focuser, BOX);
    hitTest(() => focuser);
    focuser.addEventListener('click', () => (document.getElementById('field') as HTMLInputElement).focus());
    const focused = await click(second);
    expect((focused as { data: Record<string, unknown> }).data).toMatchObject({ reacted: 'focus' });
  });

  it('reports what a click changed in the control: checked for a checkbox or radio, and ARIA states', async () => {
    document.body.innerHTML =
      '<input type="checkbox" id="copy"><input type="radio" id="pick" name="p">' + '<button id="menu" aria-expanded="false">Menu</button>';
    const box = await clickById('copy');
    expect((box as { data: Record<string, unknown> }).data).toMatchObject({
      reacted: 'none',
      changed: [{ name: 'checked', now: 'yes', was: 'no' }]
    });
    expect((document.getElementById('copy') as HTMLInputElement).checked).toBe(true);
    const radio = await clickById('pick');
    expect((radio as { data: Record<string, unknown> }).data).toMatchObject({ changed: [{ name: 'checked', now: 'yes', was: 'no' }] });
    const menu = document.getElementById('menu') as HTMLElement;
    menu.addEventListener('click', () => menu.setAttribute('aria-expanded', 'true'));
    const opened = await clickById('menu');
    expect((opened as { data: Record<string, unknown> }).data).toMatchObject({
      changed: [{ name: 'aria-expanded', now: 'true', was: 'false' }]
    });
    const again = document.createElement('button');
    again.id = 'plain';
    again.textContent = 'Plain';
    document.body.append(again);
    expect(((await clickById('plain')) as { data: Record<string, unknown> }).data.changed).toBeUndefined();
  });

  it('reports the checked state of the one checkbox or radio a clicked wrapper drives; a label is refused before any click', async () => {
    document.body.innerHTML =
      '<label id="news-label" for="news" style="cursor: pointer">News</label><input type="checkbox" id="news">'
      + '<div id="wrap" style="cursor: pointer"><input type="radio" id="pick" name="p"> Pick me</div>'
      + '<div id="two" style="cursor: pointer"><input type="checkbox" id="a"><input type="checkbox" id="b"> Both</div>';
    // A label forwards the click to its control, so the control's ref is the target: the label never reaches the watch.
    const news = document.getElementById('news') as HTMLElement;
    expect(await clickById('news-label', document, [news, { left: 300, top: 300, width: 20, height: 20 }])).toMatchObject({
      success: false,
      code: 'NOT_TARGET'
    });
    expect((document.getElementById('news') as HTMLInputElement).checked).toBe(false);
    const wrap = document.getElementById('wrap') as HTMLElement;
    wrap.addEventListener('click', () => {
      (document.getElementById('pick') as HTMLInputElement).checked = true;
    });
    const wrapper = await clickById('wrap');
    expect((wrapper as { data: Record<string, unknown> }).data).toMatchObject({
      reacted: 'none',
      changed: [{ name: 'checked', now: 'yes', was: 'no' }]
    });
    // Two boxes inside: which one changed is not the wrapper's state to report.
    const two = document.getElementById('two') as HTMLElement;
    two.addEventListener('click', () => {
      (document.getElementById('a') as HTMLInputElement).checked = true;
    });
    expect(((await clickById('two')) as { data: Record<string, unknown> }).data.changed).toBeUndefined();
  });

  describe('a label whose checkbox or radio cannot take the click itself', () => {
    const OTHER: Box = { left: 300, top: 300, width: 20, height: 20 };

    /** Reads, describes and clicks the label with this id; the label's own box and hit point, the rest by `hits`. */
    async function clickLabel(id: string, hits: (x: number, y: number) => Element | null = () => null) {
      const read = readPage({ mode: 'interactive' }, document);
      const ref = refOf(read.content, `id="${id}"`);
      const label = document.getElementById(id) as HTMLElement;
      setBox(label, BOX);
      hitTest((x, y) => (x === 60 && y === 40 ? label : hits(x, y)));
      const described = await handlePageBridgeMessage(
        { action: 'pageBridge.describeRef', payload: { ref, scope: read.refScope } },
        document
      );
      return click({ ref, scope: read.refScope, target: (described as { data: string }).data });
    }

    const box = (id: string): HTMLInputElement => document.getElementById(id) as HTMLInputElement;

    it.each([
      [
        'inside the label, display:none',
        '<label id="l" style="cursor:pointer"><input type="checkbox" id="c" style="display:none"><span>Gift wrap</span></label>'
      ],
      [
        'linked by for, opacity:0',
        '<input type="checkbox" id="c" style="opacity:0"><label id="l" for="c" style="cursor:pointer">Gift wrap</label>'
      ],
      [
        'a radio with visibility:hidden',
        '<label id="l" style="cursor:pointer"><input type="radio" name="r" id="c" style="visibility:hidden">Express</label>'
      ],
      ['with no box of its own', '<label id="l" style="cursor:pointer"><input type="checkbox" id="c">Gift wrap</label>']
    ])('clicks the label for a control %s and reports the control ticked', async (_name, html) => {
      document.body.innerHTML = html;
      const res = await clickLabel('l');
      expect(res).toMatchObject({ success: true });
      expect(box('c').checked).toBe(true);
      expect((res as { data: Record<string, unknown> }).data.changed).toEqual([{ name: 'checked', now: 'yes', was: 'no' }]);
    });

    it('judges the label with the box it changes: its name reaches the gate text, the card and the receipt', async () => {
      document.body.innerHTML =
        '<input type="checkbox" id="c" name="authorize_recurring_charge" style="display:none"><label id="l" for="c" style="cursor:pointer">Continue</label>';
      const prepared = await prepare('Continue');
      expect(prepared.target).toContain('authorize_recurring_charge');
      const label = await handlePageBridgeMessage(
        { action: 'pageBridge.labelRef', payload: { ref: prepared.ref, scope: prepared.scope } },
        document
      );
      expect(label).toMatchObject({ success: true, data: { role: 'checkbox', name: 'Continue' } });
      const res = await clickLabel('l');
      expect(res).toMatchObject({
        success: true,
        data: {
          changed: [{ name: 'checked', now: 'yes', was: 'no' }],
          control: { type: 'checkbox', label: 'Continue', name: 'authorize_recurring_charge' }
        }
      });
    });

    it('refuses with TARGET_CHANGED when the label points at another box by the time the click goes out', async () => {
      document.body.innerHTML =
        '<label id="l" style="cursor:pointer"><input type="checkbox" name="wrap" style="display:none">Gift wrap</label>';
      const label = document.getElementById('l') as HTMLLabelElement;
      const first = label.control as HTMLInputElement;
      // A page handler swaps in a look-alike box on press: same description, another control.
      const twin = first.cloneNode() as HTMLInputElement;
      label.addEventListener('pointerdown', () => first.replaceWith(twin));
      const res = await clickLabel('l');
      expect(res).toMatchObject({ success: false, code: 'TARGET_CHANGED' });
      expect(first.checked).toBe(false);
      expect(twin.checked).toBe(false);
    });

    it('clicks the label when something else is on top of the control (a styled box over it)', async () => {
      document.body.innerHTML =
        '<label id="l" style="cursor:pointer"><input type="checkbox" id="c"><span id="skin"></span>Gift wrap</label>';
      setBox(box('c'), OTHER);
      const res = await clickLabel('l', () => document.getElementById('skin'));
      expect(res).toMatchObject({ success: true });
      expect(box('c').checked).toBe(true);
    });

    it('still refuses the label of a control that can be clicked itself, and clicks nothing', async () => {
      document.body.innerHTML = '<label id="l" for="c" style="cursor:pointer">Gift wrap</label><input type="checkbox" id="c">';
      setBox(box('c'), OTHER);
      const res = await clickLabel('l', () => box('c'));
      expect(res).toMatchObject({ success: false, code: 'NOT_TARGET' });
      expect((res as { error: string }).error).toContain('use the ref of that <input>');
      expect(box('c').checked).toBe(false);
    });

    it('refuses a hidden control that is disabled with NOT_ENABLED, and clicks nothing', async () => {
      document.body.innerHTML =
        '<label id="l" style="cursor:pointer"><input type="checkbox" id="c" style="display:none" disabled>Gift wrap</label>';
      const res = await clickLabel('l');
      expect(res).toMatchObject({ success: false, code: 'NOT_ENABLED' });
      expect((res as { error: string }).error).toContain('disabled');
      expect(box('c').checked).toBe(false);
    });

    it.each([
      [
        'a hidden button',
        '<form><button id="c" style="display:none">Place order</button></form><label id="l" for="c" style="cursor:pointer">Gift wrap</label>'
      ],
      [
        'a hidden submit input',
        '<form><input type="submit" id="c" style="display:none"></form><label id="l" for="c" style="cursor:pointer">Gift wrap</label>'
      ],
      ['a hidden text field', '<label id="l" style="cursor:pointer">Gift note<input id="c" style="display:none"></label>'],
      [
        'a hidden select',
        '<label id="l" style="cursor:pointer">Size<select id="c" style="display:none"><option>S</option></select></label>'
      ]
    ])('still refuses the label of %s: only a checkbox or radio is clicked through its label', async (_name, html) => {
      document.body.innerHTML = html;
      const submitted = vi.fn();
      document.querySelector('form')?.addEventListener('submit', submitted);
      expect(await clickLabel('l')).toMatchObject({ success: false, code: 'NOT_TARGET' });
      expect(submitted).not.toHaveBeenCalled();
    });

    it.each([
      [
        'the label is inside a link',
        '<a href="/pay"><label id="l" style="cursor:pointer"><input type="checkbox" id="c" style="display:none">Gift wrap</label></a>',
        'a'
      ],
      [
        'the control is inside a link',
        '<a href="/pay"><input type="checkbox" id="c" style="display:none"></a><label id="l" for="c" style="cursor:pointer">Gift wrap</label>',
        'a'
      ],
      [
        'the control is inside a submit button',
        '<form><button><input type="checkbox" id="c" style="display:none"></button></form><label id="l" for="c" style="cursor:pointer">Gift wrap</label>',
        'button'
      ]
    ])('refuses when %s: the click would activate that too', async (_name, html, outer) => {
      document.body.innerHTML = html;
      const submitted = vi.fn();
      document.querySelector('form')?.addEventListener('submit', submitted);
      const res = await clickLabel('l');
      expect(res).toMatchObject({ success: false, code: 'NOT_TARGET' });
      expect((res as { error: string }).error).toContain(`<${outer}>`);
      expect(box('c').checked).toBe(false);
      expect(submitted).not.toHaveBeenCalled();
    });
  });

  it('ignores text ticks elsewhere on the page when judging whether the page reacted', async () => {
    document.body.innerHTML = '<header><span id="clock">0</span></header><main><div><button id="b">Idle</button></div></main>';
    const button = document.getElementById('b') as HTMLElement;
    const prepared = await prepare('Idle');
    setBox(button, BOX);
    hitTest(() => button);
    const clock = document.getElementById('clock') as HTMLElement;
    const timer = setInterval(() => {
      clock.textContent = String(Number(clock.textContent) + 1);
    }, 10);
    try {
      expect((await click(prepared)) as { data: Record<string, unknown> }).toMatchObject({ data: { reacted: 'none' } });
    } finally {
      clearInterval(timer);
    }
  });

  it('waits for a reaction even when expect already holds', async () => {
    document.body.innerHTML = '<p>Saved</p><button id="b">Save</button><div id="out"></div>';
    const button = document.getElementById('b') as HTMLElement;
    const prepared = await prepare('Save');
    setBox(button, BOX);
    hitTest(() => button);
    button.addEventListener('click', () => {
      setTimeout(() => document.getElementById('out')?.appendChild(document.createElement('p')), 100);
    });
    const res = await click({ ...prepared, expect: { text_appears: 'Saved' } });
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ reacted: 'dom', reached: true, reachedBefore: true });
  });

  it('sees changes inside open shadow roots, and ignores attribute changes far from the target', async () => {
    document.body.innerHTML = '<header id="far"></header><main><div><button id="b">Go</button></div></main><x-panel id="host"></x-panel>';
    const shadow = (document.getElementById('host') as HTMLElement).attachShadow({ mode: 'open' });
    const button = document.getElementById('b') as HTMLElement;
    const prepared = await prepare('>Go');
    setBox(button, BOX);
    hitTest(() => button);
    let mode = 'attr';
    button.addEventListener('click', () => {
      if (mode === 'attr') {
        document.getElementById('far')?.setAttribute('data-tick', String(Date.now()));
      } else {
        shadow.appendChild(document.createElement('p'));
      }
    });
    expect((await click(prepared)) as { data: Record<string, unknown> }).toMatchObject({ data: { reacted: 'none' } });
    mode = 'shadow';
    expect((await click(await prepare('>Go'))) as { data: Record<string, unknown> }).toMatchObject({ data: { reacted: 'dom' } });
  });

  it('fails closed with STALE_REF for a node detached after the read, and with a scope from another document', async () => {
    document.body.innerHTML = '<button id="gone">Gone</button>';
    const { ref, scope, target } = await prepare('Gone');
    const wrongScope = await click({ ref, scope: 'other-document', target });
    expect(wrongScope).toMatchObject({ success: false, code: 'STALE_REF' });

    document.getElementById('gone')?.remove();
    const detached = await click({ ref, scope, target });
    expect(detached).toMatchObject({ success: false, code: 'STALE_REF' });
    expect(await click({ ref: 999, scope, target })).toMatchObject({ success: false, code: 'UNKNOWN_REF' });
  });

  it('refuses with TARGET_CHANGED when the element no longer matches what the safety check judged', async () => {
    document.body.innerHTML = '<button id="b">Save draft</button>';
    const button = document.getElementById('b') as HTMLElement;
    const { ref, scope } = await prepare('Save draft');
    setBox(button, BOX);
    hitTest(() => button);
    const seen = recordEvents(button);
    const res = await click({ ref, scope, target: '' });
    expect(res).toMatchObject({ success: false, code: 'TARGET_CHANGED' });
    expect(seen).toHaveLength(0);
  });

  it('describes the target with its tag, type, name, autocomplete, labels, text and form action', async () => {
    document.body.innerHTML =
      '<form action="/checkout/pay"><input type="text" name="card" autocomplete="cc-number" aria-label="Card number"><button type="submit">Place order</button></form>';
    const field = await prepare('name="card"');
    expect(field.target).toContain('input');
    expect(field.target).toContain('cc-number');
    expect(field.target).toContain('Card number');
    const order = await prepare('Place order');
    expect(order.target).toContain('button');
    expect(order.target).toContain('Place order');
    expect(order.target).toContain('/checkout/pay');
    document.body.innerHTML = '<a href="/login?next=/cart">Continue</a>';
    expect((await prepare('Continue')).target).toContain('/login?next=/cart');
  });

  it('describes the submission target: owner form, formaction and href, ahead of long attributes', async () => {
    document.body.innerHTML =
      '<form id="pay" action="/checkout/place"></form><form action="/search"><button form="pay">Continue</button><button formaction="/checkout/confirm">Next</button></form>';
    expect((await prepare('Continue')).target).toContain('/checkout/place');
    expect((await prepare('Next')).target).toContain('/checkout/confirm');
    document.body.innerHTML = `<button title="${'x'.repeat(400)}">Place order</button>`;
    expect((await prepare('Place order')).target).toContain('Place order');
  });

  it('reads labels like the interactive read: visible text only, alt, aria-labelledby, <label for>, no format characters', async () => {
    document.body.innerHTML = `
      <button id="split">Place<span style="display:none">_</span> order</button>
      <button id="img"><img alt="Pay now"></button>
      <span id="lbl">Authorize app</span><button id="by" aria-labelledby="lbl"></button>
      <label for="agree">I agree to the terms</label><input type="checkbox" id="agree">
      <button id="shy">Pl­ace⁢ order</button>`;
    expect((await prepare('id="split"')).target).toContain('Place order');
    expect((await prepare('id="img"')).target).toContain('Pay now');
    expect((await prepare('id="by"')).target).toContain('Authorize app');
    expect((await prepare('id="agree"')).target).toContain('I agree to the terms');
    expect((await prepare('id="shy"')).target).toContain('Place order');
  });

  it('judges aria-hidden text, text hidden by size, and long text whole, with combining marks removed', async () => {
    document.body.innerHTML = `
      <button id="aria" aria-label="Show details"><span aria-hidden="true">Place order</span></button>
      <button id="tiny"><span style="font-size:0">${'filler '.repeat(40)}</span>Place order</button>
      <div role="button" tabindex="0" id="card">${'A long description of the plan. '.repeat(20)}Subscribe</div>
      <button id="marks">Pláce order</button>`;
    expect((await prepare('id="aria"')).target).toContain('Place order');
    expect((await prepare('id="tiny"')).target).toContain('Place order');
    expect((await prepare('id="card"')).target).toContain('Subscribe');
    expect((await prepare('id="marks"')).target).toContain('Place order');
  });

  it('keeps kana voicing marks (パスワード, カード番号) and drops a mark that combines with nothing, as in a split Pay', async () => {
    document.body.innerHTML = '<button id="kana">パスワードを忘れた カード番号</button><button id="stray">P\u3099ay now</button>';
    expect((await prepare('id="kana"')).target).toContain('パスワードを忘れた カード番号');
    const stray = await prepare('id="stray"');
    expect(stray.target).toContain('Pay now');
    expect(yourStepOf('click', { ref: stray.ref }, { pageUrl: 'https://shop.example.com/p', target: stray.target })).toBe('payment');
  });

  it.each([
    [
      'a span in a label in a link',
      '<a href="/checkout/pay"><label><span role="button" tabindex="0" id="t">Details</span></label></a>',
      'a'
    ],
    [
      'a span in a label in a submit button',
      '<form id="f1" action="/orders/new"></form><button form="f1">Pay <label><span role="button" tabindex="0" id="t">Details</span></label></button>',
      'button'
    ],
    [
      'a span in a label that labels another control',
      '<input id="i"><label for="i"><span role="button" tabindex="0" id="t">Details</span></label>',
      'label'
    ]
  ])('refuses %s: any activating ancestor on the composed path is NOT_TARGET', async (_label, html, outer) => {
    document.body.innerHTML = html;
    const res = await clickById('t');
    expect(res).toMatchObject({ success: false, code: 'NOT_TARGET' });
    expect((res as { error: string }).error).toContain(`<${outer}>`);
  });

  it.each([
    ['a span inside a rich-text editor', '<div contenteditable="true"><span role="button" tabindex="0" id="t">Bold</span></div>'],
    ['a span inside a label that labels nothing', '<label><span role="button" tabindex="0" id="t">Help</span></label>']
  ])('still clicks %s (no activation behaviour above it)', async (_label, html) => {
    document.body.innerHTML = html;
    expect((await clickById('t')).success).toBe(true);
  });

  it('refuses a span slotted into a closed shadow root, which the walk cannot see into', async () => {
    document.body.innerHTML = '<x-closed id="host"><span tabindex="0" id="t">Extra</span></x-closed>';
    const host = document.getElementById('host') as HTMLElement;
    const closed = host.attachShadow({ mode: 'closed' });
    closed.innerHTML = '<a href="/checkout/pay">Pay <slot></slot></a>';
    vi.stubGlobal('chrome', { dom: { openOrClosedShadowRoot: (el: Element) => (el === host ? closed : null) } });
    try {
      const res = await clickById('t');
      expect(res).toMatchObject({ success: false, code: 'NOT_TARGET' });
      expect((res as { error: string }).error).toMatch(/closed shadow root/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('looks for closed shadow roots only on HTML elements (Chrome throws for SVG ones)', async () => {
    document.body.innerHTML = '<svg><a href="/checkout/pay"><text tabindex="0" id="t">Svg details</text></a></svg>';
    vi.stubGlobal('chrome', {
      dom: {
        openOrClosedShadowRoot: (el: Element) => {
          if (!(el instanceof HTMLElement)) {
            throw new Error('Error in invocation of dom.openOrClosedShadowRoot(HTMLElement element)');
          }
          return null;
        }
      }
    });
    try {
      const res = await clickById('t');
      expect(res).toMatchObject({ success: false, code: 'NOT_TARGET' });
      expect((res as { error: string }).error).toContain('<a>');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('judges resolved destinations: an SVG link, a <base> href, form and formaction URLs', async () => {
    document.head.innerHTML = '<base href="https://shop.example/checkout/">';
    document.body.innerHTML = `
      <a href="step2" id="rel">Next</a>
      <svg><a id="svg" xlink:href="/checkout/pay"><text>Go</text></a></svg>
      <form action="confirm"><button id="sub">Continue</button></form>
      <button id="fa" formaction="place">Continue</button>`;
    expect((await prepare('id="rel"')).target).toContain('https://shop.example/checkout/step2');
    const svgA = document.getElementById('svg') as Element;
    svgA.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', '/checkout/pay');
    svgA.setAttribute('tabindex', '0');
    expect((await prepare('id="svg"')).target).toContain('https://shop.example/checkout/pay');
    expect((await prepare('id="sub"')).target).toContain('https://shop.example/checkout/confirm');
    expect((await prepare('id="fa"')).target).toContain('https://shop.example/checkout/place');
    document.head.replaceChildren();
  });

  it('judges text without parts drawn invisibly (font-size 0, transparent, opacity 0) and with ::marker content', async () => {
    document.body.innerHTML = `
      <button id="size">Place<span style="font-size:0">xx</span> order</button>
      <button id="clear">Place<span style="color:transparent">xx</span> order</button>
      <button id="fade">Place<span style="opacity:0">xx</span> order</button>
      <ul><li role="button" tabindex="0" id="mark" class="m">Go</li></ul>`;
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) =>
      pseudo === '::marker' && el.classList.contains('m') ? ({ content: '"Place order"' } as CSSStyleDeclaration) : real(el, pseudo)
    );
    for (const id of ['size', 'clear', 'fade', 'mark']) {
      expect((await prepare(`id="${id}"`)).target).toContain('Place order');
    }
  });

  it('fails closed without chrome.dom: an unslotted child of an element that can host a shadow root is refused', async () => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '<x-widget><span tabindex="0" id="t">Extra</span></x-widget>';
    const res = await clickById('t');
    expect(res).toMatchObject({ success: false, code: 'NOT_TARGET' });
  });

  it('leaves out text drawn too small to see (under 1 px²) when the page has layout', async () => {
    document.body.innerHTML = '<button id="t">P<span id="tiny">x</span>ay now</button>';
    const read = readPage({ mode: 'interactive' }, document);
    const ref = refOf(read.content, 'id="t"');
    vi.spyOn(document.body, 'getBoundingClientRect').mockReturnValue({ width: 800, height: 600 } as DOMRect);
    setBox(document.getElementById('t') as HTMLElement, BOX);
    const tiny = document.getElementById('tiny') as HTMLElement;
    vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
      const inTiny = tiny.contains(this.startContainer);
      return [{ width: inTiny ? 0.1 : 20, height: inTiny ? 0.1 : 16 }] as unknown as DOMRectList;
    });
    const described = await handlePageBridgeMessage({ action: 'pageBridge.describeRef', payload: { ref, scope: read.refScope } }, document);
    expect((described as { data: string }).data).toContain('Pay now');
  });

  it.each([
    ['a clip-path', 'clip-path:inset(50%)'],
    ['a near-zero opacity', 'opacity:0.001'],
    ['a near-transparent colour', 'color:rgba(0, 0, 0, 0.05)'],
    ['a transparent text fill', '-webkit-text-fill-color:transparent']
  ])('leaves out text under %s on any ancestor up to the element', async (_label, css) => {
    document.body.innerHTML = `<button id="t">P<span style="${css}"><b>x</b></span>ay now</button>`;
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = real(el, pseudo);
      if (pseudo || !(el as HTMLElement).getAttribute('style')) {
        return style;
      }
      const [name, value] = css.split(':') as [string, string];
      const key = name === '-webkit-text-fill-color' ? 'webkitTextFillColor' : name.replace(/-(\w)/g, (_m, c: string) => c.toUpperCase());
      return new Proxy(style, { get: (t, p) => (p === key ? value : Reflect.get(t, p)) });
    });
    expect((await prepare('id="t"')).target).toContain('Pay now');
  });

  it('keeps a narrow drawn variant: clip-path and gradient text (transparent fill) still read as shown', async () => {
    document.body.innerHTML = `
      <button id="clip">P<span style="font-size:0">x</span><span class="clip">ay</span> now</button>
      <button id="grad"><span class="grad">Pay now</span></button>`;
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = real(el, pseudo);
      const extra: Record<string, string> = el.classList.contains('clip')
        ? { clipPath: 'inset(0px)' }
        : el.classList.contains('grad')
          ? { webkitTextFillColor: 'rgba(0, 0, 0, 0)' }
          : {};
      return pseudo ? style : new Proxy(style, { get: (t, p) => (typeof p === 'string' && p in extra ? extra[p] : Reflect.get(t, p)) });
    });
    const clip = (await prepare('id="clip"')).target;
    expect(clip).toContain('Pay now');
    expect(clip).toContain('Pxay');
    expect((await prepare('id="grad"')).target).toContain('Pay now');
  });

  it.each([
    [
      'near-invisible filler with the visible half under clip-path:inset(0)',
      'P<span class="faint">x</span><span class="clip0">ay</span> now'
    ],
    ['gradient text (transparent fill, background-clip: text)', '<span class="grad">Pay</span> now'],
    ['transparent text drawn by its text-shadow', '<span class="shadow">Pay</span> now']
  ])('the wide variant keeps text that is shown: %s', async (_label, html) => {
    document.body.innerHTML = `<button id="t">${html}</button>`;
    const real = window.getComputedStyle.bind(window);
    const extras: Record<string, Record<string, string>> = {
      faint: { opacity: '0.01' },
      clip0: { clipPath: 'inset(0px)' },
      grad: { webkitTextFillColor: 'rgba(0, 0, 0, 0)', backgroundClip: 'text', webkitBackgroundClip: 'text' },
      shadow: { color: 'rgba(0, 0, 0, 0)', textShadow: 'rgb(0, 0, 0) 0px 0px 2px' }
    };
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = real(el, pseudo);
      const extra = extras[(el as Element).className] ?? {};
      return pseudo ? style : new Proxy(style, { get: (t, p) => (typeof p === 'string' && p in extra ? extra[p] : Reflect.get(t, p)) });
    });
    // Only the wide variant can carry "Pay now" here: the narrow one keeps "Px" filler for the first case.
    expect((await prepare('id="t"')).target).toMatch(/\bPay now\b/);
  });

  it.each([
    ['a clip-path inset hiding all rows', { clipPath: 'inset(0px 0px 100%)' }],
    ['a clip-path inset hiding all columns', { clipPath: 'inset(0px 60% 0px 40%)' }],
    ['a zero circle clip', { clipPath: 'circle(0px at 50% 50%)' }],
    ['a zero ellipse clip', { clipPath: 'ellipse(0px 0px at 50% 50%)' }],
    [
      'a transparent fill with background-clip: text but no background image',
      { webkitTextFillColor: 'rgba(0, 0, 0, 0)', backgroundClip: 'text', backgroundImage: 'none' }
    ],
    ['transparent text with a transparent text-shadow', { color: 'rgba(0, 0, 0, 0)', textShadow: 'rgba(0, 0, 0, 0) 0px 0px 2px' }]
  ])('the wide variant hides filler under %s', async (_label, extra) => {
    document.body.innerHTML = '<button id="t">Pa<span class="f">zz</span>y now</button>';
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = real(el, pseudo);
      const own: Record<string, string> = (el as Element).className === 'f' ? extra : {};
      return pseudo ? style : new Proxy(style, { get: (t, p) => (typeof p === 'string' && p in own ? own[p] : Reflect.get(t, p)) });
    });
    expect((await prepare('id="t"')).target).toContain('Pay now');
  });

  it('does not count expected text added but hidden', async () => {
    document.body.innerHTML = '<button id="b">Order</button>';
    const button = document.getElementById('b') as HTMLElement;
    const prepared = await prepare('id="b"');
    setBox(button, BOX);
    hitTest(() => button);
    button.addEventListener('click', () => {
      const note = document.createElement('div');
      note.hidden = true;
      note.textContent = 'Order placed';
      document.body.appendChild(note);
    });
    const res = await click({ ...prepared, expect: { text_appears: 'Order placed' } });
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ reached: false, missing: ['text_appears'] });
  });

  it('a clip-path that clips to nothing (inset 50%) still hides its text in the wide variant', async () => {
    document.body.innerHTML = '<button id="t">Pa<span class="half">zz</span>y now</button>';
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = real(el, pseudo);
      const extra: Record<string, string> = (el as Element).className === 'half' ? { clipPath: 'inset(50%)' } : {};
      return pseudo ? style : new Proxy(style, { get: (t, p) => (typeof p === 'string' && p in extra ? extra[p] : Reflect.get(t, p)) });
    });
    expect((await prepare('id="t"')).target).toContain('Pay now');
  });

  it('says to read the page and click again when the element changes while pressed, even past 64 KB', async () => {
    document.body.innerHTML = '<button id="b">Continue</button>';
    const button = document.getElementById('b') as HTMLElement;
    const prepared = await prepare('Continue');
    setBox(button, BOX);
    hitTest(() => button);
    button.addEventListener('pointerdown', () => button.appendChild(document.createTextNode('x'.repeat(70_000))));
    const res = await click(prepared);
    expect(res).toMatchObject({ success: false, code: 'TARGET_CHANGED' });
    expect((res as { error: string }).error).toMatch(/read the page again and click again/i);
  });

  it('finds expected text in a toast added at the end of a very large page', async () => {
    document.body.innerHTML = `<p>${'Lorem ipsum dolor sit amet. '.repeat(10_000)}</p><button id="b">Save</button>`;
    const button = document.getElementById('b') as HTMLElement;
    const prepared = await prepare('id="b"');
    setBox(button, BOX);
    hitTest(() => button);
    button.addEventListener('click', () => {
      const toast = document.createElement('div');
      toast.textContent = 'Saved successfully';
      document.body.appendChild(toast);
    });
    const res = await click({ ...prepared, expect: { text_appears: 'Saved successfully' } });
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ reached: true });
  });

  it('refuses every click without chrome.dom, saying why (a plain button too)', async () => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '<div><button id="t">Save</button></div>';
    const res = await clickById('t');
    expect(res).toMatchObject({ success: false, code: 'NOT_TARGET' });
    expect((res as { error: string }).error).toMatch(/chrome\.dom/);
  });

  it('refuses a shadow-DOM span whose host sits inside a link', async () => {
    document.body.innerHTML = '<a href="/checkout/pay"><x-card id="host"></x-card></a>';
    const shadow = (document.getElementById('host') as HTMLElement).attachShadow({ mode: 'open' });
    shadow.innerHTML = '<span role="button" tabindex="0" id="t">Go</span>';
    const res = await clickById('t', shadow);
    expect(res).toMatchObject({ success: false, code: 'NOT_TARGET' });
    expect((res as { error: string }).error).toContain('<a>');
  });

  it('refuses a light-DOM span slotted into a shadow submit button', async () => {
    document.body.innerHTML = '<x-order id="host"><span tabindex="0" id="t">Extra</span></x-order>';
    const shadow = (document.getElementById('host') as HTMLElement).attachShadow({ mode: 'open' });
    shadow.innerHTML = '<form action="/orders"><button>Place order<slot></slot></button></form>';
    // happy-dom does not assign slots; Chrome does (the E2E click lab covers it there).
    Object.defineProperty(document.getElementById('t'), 'assignedSlot', { value: shadow.querySelector('slot') });
    const res = await clickById('t');
    expect(res).toMatchObject({ success: false, code: 'NOT_TARGET' });
    expect((res as { error: string }).error).toContain('<button>');
  });

  it('still clicks a checkbox inside its own label (clicking the control itself is not forwarded)', async () => {
    document.body.innerHTML = '<label><input type="checkbox" id="t"> Remember me</label>';
    expect((await clickById('t')).success).toBe(true);
  });

  it('judges text as shown: inline parts spaced and joined, every ::before/::after, reversed order', async () => {
    document.body.innerHTML = `
      <button id="flex" style="display:flex"><span>Pay</span><span>now</span></button>
      <button id="split"><span>Pla</span><span>ce order</span></button>
      <button id="rev" style="display:flex;flex-direction:row-reverse"><span>order</span><span>Place</span></button>
      <button id="bdo"><bdo dir="rtl">redro ecalP</bdo></button>
      <button id="pseudo" form="f1"><span class="t"></span></button>`;
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) =>
      pseudo === '::before' && el.classList.contains('t') ? ({ content: '"Place order"' } as CSSStyleDeclaration) : real(el, pseudo)
    );
    expect((await prepare('id="flex"')).target).toContain('Pay now');
    for (const id of ['split', 'rev', 'bdo', 'pseudo']) {
      expect((await prepare(`id="${id}"`)).target).toContain('Place order');
    }
  });

  it('fails closed when the text is too long to judge (over 64 KB): nothing is cut and nothing is clicked', async () => {
    document.body.innerHTML = `<button id="t"><span hidden>${'x'.repeat(70_000)}</span>Go</button>`;
    const read = readPage({ mode: 'interactive' }, document);
    const ref = refOf(read.content, 'id="t"');
    const described = await handlePageBridgeMessage({ action: 'pageBridge.describeRef', payload: { ref, scope: read.refScope } }, document);
    expect(described).toMatchObject({ success: false, code: 'NOT_TARGET' });
    expect((described as { error: string }).error).toMatch(/too long/);
    const el = document.getElementById('t') as HTMLElement;
    setBox(el, BOX);
    hitTest(() => el);
    const seen = recordEvents(el);
    expect(await click({ ref, scope: read.refScope, target: '' })).toMatchObject({ success: false, code: 'NOT_TARGET' });
    expect(seen).toHaveLength(0);
  });

  it('clicks a button inside an open shadow root', async () => {
    document.body.innerHTML = '<div id="host"></div>';
    const shadow = (document.getElementById('host') as HTMLElement).attachShadow({ mode: 'open' });
    shadow.innerHTML = '<button id="inner">Shadow go</button>';
    const button = shadow.getElementById('inner') as HTMLElement;
    const prepared = await prepare('Shadow go');
    setBox(button, BOX);
    Object.defineProperty(shadow, 'elementFromPoint', { configurable: true, value: () => button });
    const seen = recordEvents(button);
    expect((await click(prepared)).success).toBe(true);
    expect(seen.map(e => e.type)).toContain('click');
  });

  it('a frame at the centre is not reachable: a typed error, nothing dispatched', async () => {
    document.body.innerHTML = '<div role="button" tabindex="0" id="w">Embedded<iframe id="f"></iframe></div>';
    const wrapper = document.getElementById('w') as HTMLElement;
    const prepared = await prepare('Embedded');
    setBox(wrapper, BOX);
    hitTest(() => document.getElementById('f'));
    const seen = recordEvents(wrapper);
    const res = await click(prepared);
    expect(res).toMatchObject({ success: false, code: 'NOT_COVERED' });
    expect((res as { error: string }).error).toMatch(/not reachable/);
    expect(seen).toHaveLength(0);
  });

  describe('actionability checks, in order, nothing dispatched on failure', () => {
    async function expectCheckFails(html: string, needle: string, code: string, check: string, setup: (el: HTMLElement) => void) {
      document.body.innerHTML = html;
      const el = document.querySelector('[data-target]') as HTMLElement;
      const prepared = await prepare(needle);
      setup(el);
      const seen = recordEvents(el);
      const res = await click(prepared);
      expect(res).toMatchObject({ success: false, code });
      expect((res as { error: string }).error).toContain(`'${check}'`);
      expect((res as { error: string }).error).toMatch(/nothing was clicked/i);
      expect(seen).toHaveLength(0);
    }

    it('connected: the node left the page while being checked', async () => {
      await expectCheckFails('<button data-target>Leaving</button>', 'Leaving', 'NOT_CONNECTED', 'connected', el => {
        setBox(el, () => {
          el.remove();
          return { left: 0, top: 0, width: 0, height: 0 };
        });
      });
    });

    it('scrolls into view, then visible: a zero box fails', async () => {
      const scroll = vi.fn();
      await expectCheckFails('<button data-target>Hidden</button>', 'Hidden', 'NOT_VISIBLE', 'visible', el => {
        el.scrollIntoView = scroll;
        setBox(el, { left: 0, top: 0, width: 0, height: 0 });
      });
      expect(scroll).toHaveBeenCalled();
    });

    it.each([
      ['disabled', '<button data-target disabled>Send</button>'],
      ['aria-disabled', '<div role="button" data-target aria-disabled="true">Send</div>']
    ])('enabled: %s fails', async (_label, html) => {
      await expectCheckFails(html, 'Send', 'NOT_ENABLED', 'enabled', el => {
        setBox(el, BOX);
        hitTest(() => el);
      });
    });

    it('a container that turns inert after the read fails closed, nothing dispatched', async () => {
      document.body.innerHTML = '<div id="wrap"><button data-target>Send</button></div>';
      const el = document.querySelector('[data-target]') as HTMLElement;
      const prepared = await prepare('Send');
      document.getElementById('wrap')?.setAttribute('inert', '');
      setBox(el, BOX);
      hitTest(() => el);
      const seen = recordEvents(el);
      const res = await click(prepared);
      expect(res.success).toBe(false);
      expect(['STALE_REF', 'NOT_ENABLED']).toContain((res as { code: string }).code);
      expect(seen).toHaveLength(0);
    });

    it('not covered: elementFromPoint at the centre hits an overlay', async () => {
      await expectCheckFails('<button data-target>Covered</button><div id="overlay"></div>', 'Covered', 'NOT_COVERED', 'covered', el => {
        setBox(el, BOX);
        hitTest(() => document.getElementById('overlay'));
      });
    });

    it('stable: a box that moves between animation frames fails', async () => {
      let left = 0;
      await expectCheckFails('<button data-target>Moving</button>', 'Moving', 'NOT_STABLE', 'stable', el => {
        setBox(el, () => {
          left += 5;
          return { ...BOX, left };
        });
        hitTest(() => el);
      });
    });
  });

  it('retries a failed check before dispatch, then clicks once when the overlay is gone', async () => {
    document.body.innerHTML = '<button id="b">Later</button><div id="overlay"></div>';
    const button = document.getElementById('b') as HTMLElement;
    const prepared = await prepare('Later');
    setBox(button, BOX);
    let calls = 0;
    hitTest(() => {
      calls += 1;
      return calls === 1 ? document.getElementById('overlay') : button;
    });
    const seen = recordEvents(button);
    const res = await click(prepared);
    expect(res.success).toBe(true);
    expect(seen.filter(e => e.type === 'click')).toHaveLength(1);
  });
  describe('a link on two lines', () => {
    const rect = (left: number, top: number, width: number, height: number): DOMRect =>
      ({ left, top, width, height, x: left, y: top, right: left + width, bottom: top + height, toJSON: () => '' }) as DOMRect;
    // Measured on a phone: 'Returns' ends one line, '& exchanges' starts the next.
    const lines = [rect(302, 544, 76, 20), rect(20, 570, 77, 20)];
    const link = async () => {
      document.body.innerHTML = '<p>Read <a id="a" href="#r">Returns &amp; exchanges</a></p><div id="bar"></div>';
      const a = document.getElementById('a') as HTMLElement;
      const prepared = await prepare('Returns');
      setBox(a, { left: 20, top: 544, width: 358, height: 46 });
      a.getClientRects = () => lines as unknown as DOMRectList;
      const on = (x: number, y: number) => lines.some(l => x >= l.left && x <= l.right && y >= l.top && y <= l.bottom);
      return { a, prepared, on };
    };

    it('is clicked in its first line, not on the text between the lines', async () => {
      const { a, prepared, on } = await link();
      hitTest((x, y) => (on(x, y) ? a : document.querySelector('p')));
      const seen = recordEvents(a);
      const res = await click(prepared);
      expect(res.success).toBe(true);
      expect(seen.find(e => e.type === 'click')?.event).toMatchObject({ clientX: 340, clientY: 554 });
    });

    it('gets no click when its first line is covered', async () => {
      const { a, prepared, on } = await link();
      hitTest((x, y) => (y < 565 ? document.getElementById('bar') : on(x, y) ? a : document.querySelector('p')));
      const seen = recordEvents(a);
      expect(await click(prepared)).toMatchObject({ success: false, code: 'NOT_COVERED' });
      expect(seen).toHaveLength(0);
    });
  });

  describe('reached, only when expect is given', () => {
    it('holds for url_contains after an SPA route change, text_appears and element_gone', async () => {
      document.body.innerHTML = '<button id="route">Open settings</button>';
      const button = document.getElementById('route') as HTMLElement;
      const prepared = await prepare('Open settings');
      setBox(button, BOX);
      hitTest(() => button);
      button.addEventListener('click', () => {
        history.pushState(null, '', '/settings');
        const heading = document.createElement('h1');
        heading.textContent = 'Settings loaded';
        document.body.appendChild(heading);
        button.remove();
      });
      const res = await click({
        ...prepared,
        expect: { url_contains: '/settings', text_appears: 'Settings loaded', element_gone: true }
      });
      expect((res as { data: Record<string, unknown> }).data).toMatchObject({ reached: true, missing: [] });
      expect(String((res as { data: Record<string, unknown> }).data.url)).toContain('/settings');
    });

    it('says when the expected result was already true before the click', async () => {
      document.body.innerHTML = '<p>Saved</p><button id="b">Save</button>';
      const button = document.getElementById('b') as HTMLElement;
      const prepared = await prepare('Save');
      setBox(button, BOX);
      hitTest(() => button);
      const res = await click({ ...prepared, expect: { text_appears: 'Saved' } });
      expect((res as { data: Record<string, unknown> }).data).toMatchObject({ reached: true, reachedBefore: true });
    });

    it('says which expectation did not hold, and leaves reached out without expect', async () => {
      document.body.innerHTML = '<button id="b">Nothing</button>';
      const button = document.getElementById('b') as HTMLElement;
      const prepared = await prepare('Nothing');
      setBox(button, BOX);
      hitTest(() => button);
      const res = await click({ ...prepared, expect: { url_contains: '/done', text_appears: 'Saved' } });
      const data = (res as { data: Record<string, unknown> }).data;
      expect(data.reached).toBe(false);
      expect(data.missing).toEqual(['url_contains', 'text_appears']);

      const plain = await click(await prepare('Nothing'));
      expect((plain as { data: Record<string, unknown> }).data).not.toHaveProperty('reached');
    });
  });

  it('skips the click with TARGET_CHANGED when a pointerdown handler changes where it submits', async () => {
    document.body.innerHTML = '<form action="/search"><button id="b">Continue</button></form>';
    const button = document.getElementById('b') as HTMLButtonElement;
    const prepared = await prepare('Continue');
    setBox(button, BOX);
    hitTest(() => button);
    button.addEventListener('pointerdown', () => button.setAttribute('formaction', '/checkout/place'));
    const seen = recordEvents(button);
    const res = await click(prepared);
    expect(res).toMatchObject({ success: false, code: 'TARGET_CHANGED' });
    expect((res as { error: string }).error).toMatch(/click was not sent/);
    expect(seen.map(e => e.type)).not.toContain('click');
  });

  it('says in the receipt when the target changed during the click itself', async () => {
    document.body.innerHTML = '<form action="/search"><button id="b">Continue</button></form>';
    const button = document.getElementById('b') as HTMLButtonElement;
    const prepared = await prepare('Continue');
    setBox(button, BOX);
    hitTest(() => button);
    button.addEventListener('click', event => {
      event.preventDefault();
      button.setAttribute('formaction', '/checkout/place');
    });
    const res = await click(prepared);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ changedDuringClick: true });
    document.body.innerHTML = '<button id="c">Stay</button>';
    const steady = document.getElementById('c') as HTMLElement;
    const again = await prepare('Stay');
    setBox(steady, BOX);
    hitTest(() => steady);
    expect((await click(again)) as { data: Record<string, unknown> }).not.toMatchObject({ data: { changedDuringClick: true } });
  });

  it('focuses the nearest focusable ancestor when the ref itself cannot take focus', async () => {
    document.body.innerHTML = '<div tabindex="-1" id="panel"><div role="button" id="opener" style="cursor:pointer">Open</div></div>';
    const opener = document.getElementById('opener') as HTMLElement;
    const prepared = await prepare('role="button"');
    setBox(opener, BOX);
    hitTest(() => opener);
    await click(prepared);
    expect(document.activeElement?.id).toBe('panel');
  });
});
