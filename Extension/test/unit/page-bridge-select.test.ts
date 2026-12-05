// @vitest-environment happy-dom

// select_option on refs (design-chrome-extension.md section A): a native <select> or an ARIA listbox chosen by visible
// text (exact, then ignoring case and spacing) or by value, after click's checks; input and change bubble so React sees
// the choice; an unknown option lists what there is; disabled, private and unsupported targets are refused.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handlePageBridgeMessage, readPage, resetPageBridgeState } from '../../src/content/page-bridge-core';
import { classifyToolAction } from '../../src/shared/tools/action-class';

const BOX = { left: 10, top: 20, width: 200, height: 30 };

function boxed(...els: Element[]): void {
  for (const el of els) {
    vi.spyOn(el, 'getBoundingClientRect').mockImplementation(
      () => ({ ...BOX, x: BOX.left, y: BOX.top, right: 210, bottom: 50, toJSON: () => BOX }) as DOMRect
    );
  }
  // The innermost one is on top: the listbox's centre is one of its options.
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: vi.fn(() => els[els.length - 1]) });
}

async function prepare(selector: string, onTop?: string): Promise<{ ref: number; scope: string; target: string; el: HTMLElement }> {
  const el = document.querySelector(selector) as HTMLElement;
  const read = readPage({ mode: 'interactive' }, document);
  const line = read.content.split('\n').find(l => l.includes(`id="${el.id}"`));
  const ref = Number(line?.match(/\[(\d+)\]/)?.[1]);
  if (!ref) {
    throw new Error(`No ref for #${el.id} in:\n${read.content}`);
  }
  const scope = read.refScope ?? '';
  const described = (await handlePageBridgeMessage(
    { action: 'pageBridge.describeRef', payload: { ref, scope, submit: true, type: true } },
    document
  )) as {
    data: string;
  };
  boxed(el, ...(onTop ? [document.querySelector(onTop) as Element] : []));
  return { ref, scope, target: described.data, el };
}

type Reply = { success: true; data: Record<string, unknown> } | { success: false; error: string; code: string };

function select(prepared: { ref: number; scope: string; target: string }, option: unknown): Promise<Reply> {
  const { ref, scope, target } = prepared;
  return handlePageBridgeMessage(
    { action: 'pageBridge.selectOption', payload: { ref, scope, target, option } } as never,
    document
  ) as Promise<Reply>;
}

const COUNTRIES = '<option value="">Choose…</option><option value="ca">Canada</option><option value="fr">France</option>';

describe('select_option on a ref', () => {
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

  it('chooses a native option by its visible text, focusing it and firing bubbling input then change', async () => {
    document.body.innerHTML = `<select id="country" name="country">${COUNTRIES}</select>`;
    const prepared = await prepare('#country');
    const seen: string[] = [];
    for (const type of ['focus', 'input', 'change']) {
      document.body.addEventListener(type, event => seen.push(`${type}:${(event.target as HTMLSelectElement).value}`), true);
    }
    const bubbled: string[] = [];
    document.body.addEventListener('change', () => bubbled.push('change'));
    document.body.addEventListener('input', () => bubbled.push('input'));

    const res = await select(prepared, 'Canada');

    expect(res.success).toBe(true);
    expect((prepared.el as HTMLSelectElement).value).toBe('ca');
    expect(seen).toEqual(['focus:', 'input:ca', 'change:ca']);
    expect(bubbled).toEqual(['input', 'change']);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ selected: 'Canada', matches: true });
  });

  it('matches exactly first, then ignoring case and spacing, then by value', async () => {
    document.body.innerHTML =
      '<select id="s" name="s"><option value="1">Apple</option><option value="2">apple</option><option value="3">Blood  Orange</option><option value="fr">Fig</option></select>';
    const prepared = await prepare('#s');
    const el = prepared.el as HTMLSelectElement;
    await select(prepared, 'apple');
    expect(el.value).toBe('2');
    await select(prepared, '  blood orange ');
    expect(el.value).toBe('3');
    const byValue = await select(prepared, 'fr');
    expect(el.value).toBe('fr');
    expect((byValue as { data: Record<string, unknown> }).data).toMatchObject({ selected: 'Fig', byValue: true });
  });

  it('matches a value ignoring case after an exact value, and visible text before any value', async () => {
    document.body.innerHTML =
      '<select id="s" name="s"><option value="free">Free</option><option value="pro_plus">Pro</option><option value="ID">Idaho</option><option value="id">Indonesia</option><option value="x">free</option></select>';
    const prepared = await prepare('#s');
    const el = prepared.el as HTMLSelectElement;
    const loose = await select(prepared, 'PRO_PLUS');
    expect(el.value).toBe('pro_plus');
    expect((loose as { data: Record<string, unknown> }).data).toMatchObject({ selected: 'Pro', byValue: true });
    await select(prepared, 'id');
    expect(el.value).toBe('id');
    await select(prepared, 'ID');
    expect(el.value).toBe('ID');
    // Visible text wins over a value: "free" is the text of the option whose value is x.
    await select(prepared, 'free');
    expect(el.value).toBe('x');
  });

  it('never echoes a card number in the receipt, picks a masked option by its shown text, and keeps sizes apart', async () => {
    document.body.innerHTML =
      '<select id="s" name="s"><option value="v">Visa 4242 4242 4242 4242</option><option value="a">Amex ending 1005</option><option value="1024">1024 GB</option><option value="2048">2048 GB</option></select>';
    const prepared = await prepare('#s');
    const el = prepared.el as HTMLSelectElement;
    const byValue = await select(prepared, 'v');
    expect(el.value).toBe('v');
    expect(JSON.stringify(byValue)).not.toContain('4242');
    await select(prepared, 'Amex ending ••••');
    expect(el.value).toBe('a');
    await select(prepared, '2048 GB');
    expect(el.value).toBe('2048');
    await select(prepared, '1024 gb');
    expect(el.value).toBe('1024');
  });

  it('saved cards that look the same once masked are the user’s step, so the model stops retrying', async () => {
    document.body.innerHTML =
      '<select id="s" name="s"><option value="a">Visa ending 4242</option><option value="b">Visa ending 1111</option></select>';
    const prepared = await prepare('#s');
    const reply = await select(prepared, 'Visa ending ••••');
    expect(reply).toMatchObject({ success: false, code: 'AMBIGUOUS_OPTION' });
    expect((reply as { error: string }).error).toContain('user’s step');
    expect((reply as { error: string }).error).not.toMatch(/4242|1111/);
    expect((prepared.el as HTMLSelectElement).value).toBe('a');
  });

  it('never matches a hidden duplicate, skips a disabled one, and refuses visible duplicates with different values', async () => {
    document.body.innerHTML = [
      '<select id="a" name="a"><option value="premium" hidden>Free</option><option value="free">Free</option></select>',
      '<select id="b" name="b"><option value="premium" style="display: none">Free</option><optgroup hidden label="G"><option value="gold">Free</option></optgroup><option value="free">Free</option></select>',
      '<select id="c" name="c"><option value="x" disabled>Free</option><option value="free">Free</option></select>',
      '<select id="d" name="d"><option value="free">Free</option><option value="premium">free</option><option value="trial">Free</option></select>'
    ].join('');
    for (const id of ['a', 'b', 'c']) {
      const prepared = await prepare(`#${id}`);
      const res = await select(prepared, 'Free');
      expect(res.success, id).toBe(true);
      expect((prepared.el as HTMLSelectElement).value, id).toBe('free');
    }
    const d = await prepare('#d');
    const seen: string[] = [];
    d.el.addEventListener('change', () => seen.push('change'));
    const res = (await select(d, 'Free')) as { success: false; code: string; error: string };
    expect(res.code).toBe('AMBIGUOUS_OPTION');
    expect(res.error).toMatch(/Nothing was selected/);
    expect(seen).toHaveLength(0);
  });

  it('choosing the option already chosen fires nothing and reports no reaction, as a browser does', async () => {
    document.body.innerHTML = `<select id="country" name="country">${COUNTRIES.replace('value="ca"', 'value="ca" selected')}</select>`;
    const prepared = await prepare('#country');
    const seen: string[] = [];
    for (const type of ['input', 'change']) prepared.el.addEventListener(type, () => seen.push(type));
    const res = await select(prepared, 'Canada');
    expect(seen).toEqual([]);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ selected: 'Canada', matches: true, reacted: 'none' });
  });

  it('a select whose form has a pay button is the user’s step when judged as the tool judges it, with its form', async () => {
    document.body.innerHTML =
      '<form action="/cart/update"><select id="ship" name="shipping" onchange="this.form.requestSubmit()"><option>Standard</option><option>Express</option></select><button>Place order</button></form>';
    const { target } = await prepare('#ship');
    expect(classifyToolAction('select_option', { ref: 1, option: 'Express' }, { pageUrl: 'https://shop.example.com/cart', target })).toBe(
      'yourStep'
    );
  });

  it('a select whose form holds a field the page judges private (a 6-digit code box) is the user’s step', async () => {
    document.body.innerHTML =
      '<form action="/save"><input name="x" inputmode="numeric" maxlength="6"><select id="s" name="s"><option>A</option><option>B</option></select></form>';
    const { target } = await prepare('#s');
    expect(classifyToolAction('select_option', { ref: 1, option: 'B' }, { pageUrl: 'https://shop.example.com/form', target })).toBe(
      'yourStep'
    );
  });

  it('judges again right before choosing: a page that moved to checkout since the check is refused, nothing chosen', async () => {
    document.body.innerHTML = `<select id="country" name="country">${COUNTRIES}</select>`;
    const prepared = await prepare('#country');
    const seen: string[] = [];
    prepared.el.addEventListener('change', () => seen.push('change'));
    window.history.pushState({}, '', '/checkout/shipping');
    try {
      const res = (await select(prepared, 'Canada')) as { success: false; error: string };
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/Nothing was selected/);
      expect(seen).toHaveLength(0);
      expect((prepared.el as HTMLSelectElement).value).toBe('');
    } finally {
      window.history.pushState({}, '', '/');
    }
  });

  it('never commits another option when a focus handler rebuilds the options after the check', async () => {
    document.body.innerHTML =
      '<select id="plan" name="plan"><option value="premium">Premium</option><option value="basic">Basic</option><option value="free">Free</option></select>';
    const prepared = await prepare('#plan');
    const el = prepared.el as HTMLSelectElement;
    el.selectedIndex = 1;
    el.addEventListener('focus', () => {
      el.innerHTML =
        '<option value="premium">Premium</option><option value="basic" selected>Basic</option><option value="free">Free</option>';
    });
    const seen: string[] = [];
    el.addEventListener('change', () => seen.push('change'));
    const res = (await select(prepared, 'Free')) as { success: false; code: string };
    expect(res.code).toBe('TARGET_CHANGED');
    expect(el.value).toBe('basic');
    expect(seen).toHaveLength(0);
  });

  it('uses the native setter of a customized built-in select, never a setter the page defined on its subclass', async () => {
    document.body.innerHTML = `<select id="country" name="country">${COUNTRIES}</select>`;
    const prepared = await prepare('#country');
    const subclass = Object.create(HTMLSelectElement.prototype);
    Object.defineProperty(subclass, 'selectedIndex', { configurable: true, get: () => 0, set: () => {} });
    Object.setPrototypeOf(prepared.el, subclass);
    const res = await select(prepared, 'Canada');
    expect(res.success).toBe(true);
    expect((prepared.el as HTMLSelectElement).value).toBe('ca');
  });

  it('refuses rather than fire events when no native setter can be found', async () => {
    document.body.innerHTML = `<select id="country" name="country">${COUNTRIES}</select>`;
    const prepared = await prepare('#country');
    const native = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex') as PropertyDescriptor;
    Object.defineProperty(HTMLSelectElement.prototype, 'selectedIndex', { configurable: true, get: native.get, set: undefined });
    try {
      const seen: string[] = [];
      prepared.el.addEventListener('change', () => seen.push('change'));
      const res = (await select(prepared, 'Canada')) as { success: false; error: string };
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/no native setter/);
      expect(res.error).not.toMatch(/page replaced/);
      expect(seen).toHaveLength(0);
    } finally {
      Object.defineProperty(HTMLSelectElement.prototype, 'selectedIndex', native);
    }
  });

  it('never reports a choice made on a select the page replaced during focus', async () => {
    document.body.innerHTML = `<div id="wrap"><select id="country" name="country">${COUNTRIES}</select></div>`;
    const prepared = await prepare('#country');
    prepared.el.addEventListener('focus', () => {
      const fresh = prepared.el.cloneNode(true) as HTMLSelectElement;
      prepared.el.replaceWith(fresh);
    });
    const res = (await select(prepared, 'Canada')) as { success: false; code: string };
    expect(res.code).toBe('TARGET_CHANGED');
    expect((document.getElementById('country') as HTMLSelectElement).value).toBe('');
  });

  it('refuses when focus changes the matched option’s value or text', async () => {
    document.body.innerHTML = `<select id="country" name="country">${COUNTRIES}</select>`;
    const prepared = await prepare('#country');
    const el = prepared.el as HTMLSelectElement;
    const canada = el.options[1] as HTMLOptionElement;
    el.addEventListener(
      'focus',
      () => {
        canada.value = 'premium';
      },
      { once: true }
    );
    const changedValue = (await select(prepared, 'Canada')) as { success: false; code: string };
    expect(changedValue.code).toBe('TARGET_CHANGED');
    expect(el.value).toBe('');
    canada.value = 'ca';
    // Focus fires only on an element that is not already focused.
    el.blur();
    el.addEventListener(
      'focus',
      () => {
        canada.textContent = 'Canada (closed)';
      },
      { once: true }
    );
    const changedText = (await select(prepared, 'Canada')) as { success: false; code: string };
    expect(changedText.code).toBe('TARGET_CHANGED');
    expect(el.value).toBe('');
  });

  it('refuses a listbox option moved out of its listbox by pointerdown, before the click', async () => {
    document.body.innerHTML =
      '<div id="colors" role="listbox" aria-label="Colour"><div id="o1" role="option" aria-selected="true">Red</div><div id="o2" role="option" aria-selected="false">Green</div></div><div id="elsewhere"></div>';
    const prepared = await prepare('#colors', '#o2');
    const green = document.getElementById('o2') as HTMLElement;
    green.addEventListener('pointerdown', () => document.getElementById('elsewhere')?.append(green));
    let clicks = 0;
    green.addEventListener('click', () => {
      clicks += 1;
    });
    const res = (await select(prepared, 'Green')) as { success: false; code: string };
    expect(res.code).toBe('TARGET_CHANGED');
    expect(clicks).toBe(0);
  });

  it('an option of a "Security question" listbox is the user’s step when judged as the tool judges it', async () => {
    document.body.innerHTML =
      '<div role="listbox" aria-label="Security question"><div id="pet" role="option">First pet?</div><div role="option">First car?</div></div>';
    const { target } = await prepare('#pet');
    expect(
      classifyToolAction('select_option', { ref: 1, option: 'First pet?' }, { pageUrl: 'https://shop.example.com/profile', target })
    ).toBe('yourStep');
  });

  it('a listbox ref matches only its own options, not those of a listbox nested inside it', async () => {
    document.body.innerHTML =
      '<div id="outer" role="listbox" aria-label="Outer"><div role="option">A</div><div role="listbox" aria-label="Inner"><div role="option">B</div></div></div>';
    const prepared = await prepare('#outer');
    const res = (await select(prepared, 'B')) as { success: false; code: string; error: string };
    expect(res.code).toBe('UNKNOWN_OPTION');
    expect(res.error).toContain('"A"');
    expect(res.error).not.toContain('"B"');
  });

  it('a React-controlled select keeps the chosen value: the page re-renders from the change it saw', async () => {
    document.body.innerHTML = `<select id="country" name="country">${COUNTRIES}</select><p id="echo"></p>`;
    const prepared = await prepare('#country');
    const el = prepared.el as HTMLSelectElement;
    // Controlled: state follows onChange (React listens to change on a select), and every render writes state back.
    let state = '';
    el.addEventListener('change', () => {
      state = el.value;
    });
    el.addEventListener('input', () => queueMicrotask(() => (el.value = state)));
    const res = await select(prepared, 'France');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(el.value).toBe('fr');
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ matches: true });
  });

  it('reports that the page reacted when the choice changes the page', async () => {
    document.body.innerHTML = `<div><select id="country" name="country">${COUNTRIES}</select><p id="echo"></p></div>`;
    const prepared = await prepare('#country');
    prepared.el.addEventListener('change', () => {
      (document.getElementById('echo') as HTMLElement).textContent = 'Shipping to Canada';
    });
    const res = await select(prepared, 'Canada');
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ reacted: 'dom' });
  });

  it('adds the option to a multiple select, keeping the others chosen', async () => {
    document.body.innerHTML = '<select id="tags" name="tags" multiple><option selected>Red</option><option>Blue</option></select>';
    const prepared = await prepare('#tags');
    await select(prepared, 'Blue');
    expect(Array.from((prepared.el as HTMLSelectElement).selectedOptions, o => o.text)).toEqual(['Red', 'Blue']);
  });

  it('an unknown option changes nothing and lists up to 10 option texts, quoted, then how many more', async () => {
    const options = Array.from({ length: 12 }, (_, i) => `<option>Item ${i + 1}</option>`).join('');
    document.body.innerHTML = `<select id="s" name="s"><option>Say "hi"\nreacted: yes</option>${options}</select>`;
    const prepared = await prepare('#s');
    const seen: string[] = [];
    prepared.el.addEventListener('change', () => seen.push('change'));
    const res = (await select(prepared, 'Item 99')) as { success: false; error: string; code: string };
    expect(res.success).toBe(false);
    expect(res.code).toBe('UNKNOWN_OPTION');
    // The requested text is not echoed: it would reach the summary, the step record and the export.
    expect(res.error).not.toContain('Item 99');
    expect(res.error).toContain('"Item 9"');
    expect(res.error).not.toContain('"Item 10"');
    expect(res.error).toContain('and 3 more');
    expect(res.error).not.toContain('\n');
    expect(res.error).toContain('Nothing was selected');
    expect(seen).toHaveLength(0);
    expect((prepared.el as HTMLSelectElement).selectedIndex).toBe(0);
  });

  it('needs an option', async () => {
    document.body.innerHTML = `<select id="country" name="country">${COUNTRIES}</select>`;
    const res = (await select(await prepare('#country'), '')) as { success: false; code: string };
    expect(res.code).toBe('invalidArguments');
  });

  it.each([
    ['a disabled select', `<select id="x" name="x" disabled>${COUNTRIES}</select>`, 'Canada', 'NOT_ENABLED'],
    [
      'a disabled option',
      '<select id="x" name="x"><option>Open</option><option disabled>Closed</option></select>',
      'Closed',
      'NOT_ENABLED'
    ],
    [
      'an option in a disabled group',
      '<select id="x" name="x"><option>A</option><optgroup disabled label="G"><option>B</option></optgroup></select>',
      'B',
      'NOT_ENABLED'
    ],
    [
      'an aria-readonly listbox',
      '<div id="x" role="listbox" aria-readonly="true" aria-label="Size"><div role="option">S</div></div>',
      'S',
      'NOT_ENABLED'
    ],
    [
      'a card expiry month select',
      '<select id="x" name="exp_month" autocomplete="cc-exp-month"><option>01</option><option>02</option></select>',
      '02',
      'SENSITIVE_FIELD'
    ],
    [
      'a security question select',
      '<label for="x">Security question</label><select id="x" name="q1"><option>First pet?</option></select>',
      'First pet?',
      'SENSITIVE_FIELD'
    ],
    [
      'a combobox',
      '<input id="x" role="combobox" aria-controls="lb" aria-label="City"><div id="lb" role="listbox"><div role="option">Paris</div></div>',
      'Paris',
      'NOT_TARGET'
    ],
    ['a button', '<button id="x">Canada</button>', 'Canada', 'NOT_TARGET']
  ])('refuses %s, changing nothing', async (_label, html, option, code) => {
    document.body.innerHTML = html;
    const prepared = await prepare('#x');
    const seen: string[] = [];
    document.body.addEventListener('change', () => seen.push('change'));
    document.body.addEventListener('click', () => seen.push('click'));
    const res = (await select(prepared, option)) as { success: false; code: string; error: string };
    expect(res.success).toBe(false);
    expect(res.code).toBe(code);
    expect(res.error).toMatch(/Nothing was selected/);
    expect(seen).toHaveLength(0);
  });

  it('refuses a stale target: the select changed after it was judged', async () => {
    document.body.innerHTML = `<select id="country" name="country">${COUNTRIES}</select>`;
    const prepared = await prepare('#country');
    prepared.el.setAttribute('name', 'shipping_country');
    const res = (await select(prepared, 'Canada')) as { success: false; code: string };
    expect(res.code).toBe('TARGET_CHANGED');
    expect((prepared.el as HTMLSelectElement).value).toBe('');
  });

  it('clicks the matching option of an ARIA listbox and reports the page marked it selected', async () => {
    document.body.innerHTML =
      '<div id="colors" role="listbox" aria-label="Colour"><div id="o1" role="option" aria-selected="true">Red</div><div id="o2" role="option" aria-selected="false">Green</div></div>';
    const prepared = await prepare('#colors', '#o2');
    const green = document.getElementById('o2') as HTMLElement;
    const seen: string[] = [];
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      green.addEventListener(type, () => seen.push(type));
    }
    green.addEventListener('click', () => {
      document.getElementById('o1')?.setAttribute('aria-selected', 'false');
      green.setAttribute('aria-selected', 'true');
    });
    const res = await select(prepared, 'green');
    expect(seen).toEqual(['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ selected: 'Green', matches: true, reacted: 'dom' });
  });

  it('clicks an ARIA option given by its own ref, and refuses an option text that is not that one', async () => {
    document.body.innerHTML =
      '<div role="listbox" aria-label="Size"><div id="small" role="option" aria-selected="false">Small</div><div id="large" role="option">Large</div></div>';
    const prepared = await prepare('#small');
    let clicks = 0;
    prepared.el.addEventListener('click', () => {
      clicks += 1;
    });
    const wrong = (await select(prepared, 'Large')) as { success: false; code: string; error: string };
    expect(wrong.code).toBe('UNKNOWN_OPTION');
    expect(wrong.error).toContain('"Small"');
    expect(clicks).toBe(0);
    const res = await select(prepared, 'Small');
    expect(clicks).toBe(1);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ selected: 'Small', matches: false });
  });

  it('reports the value a native choice changed, as a state change the DOM does not show', async () => {
    document.body.innerHTML = '<select id="conn" name="conn"><option value="">Choose…</option><option value="wifi">Wi-Fi</option></select>';
    const prepared = await prepare('#conn');
    const res = await select(prepared, 'Wi-Fi');
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({
      selected: 'Wi-Fi',
      matches: true,
      changed: [{ name: 'value', now: 'wifi', was: '' }]
    });
  });

  it('marks a listbox a combobox controls, so a choice that did not stick can name the key fallback', async () => {
    document.body.innerHTML =
      '<input id="city" role="combobox" aria-controls="cities" aria-expanded="true" aria-label="Airport">'
      + '<div id="cities" role="listbox" aria-label="Airports"><div id="zrh" role="option" aria-selected="false">Zurich Airport</div></div>';
    const prepared = await prepare('#cities', '#zrh');
    const res = await select(prepared, 'Zurich Airport');
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ selected: 'Zurich Airport', matches: false, combobox: true });
    document.body.innerHTML =
      '<div id="sizes" role="listbox" aria-label="Size"><div id="s" role="option" aria-selected="false">Small</div></div>';
    const plain = await select(await prepare('#sizes', '#s'), 'Small');
    expect((plain as { data: Record<string, unknown> }).data.combobox).toBeUndefined();
  });

  it('refuses a native <option> ref: the select receives the choice', async () => {
    document.body.innerHTML = `<select id="country" name="country" size="3">${COUNTRIES.replace('<option value="ca">', '<option id="ca" value="ca" role="option">')}</select>`;
    const prepared = await prepare('#ca');
    const res = (await select(prepared, 'Canada')) as { success: false; code: string; error: string };
    expect(res.code).toBe('NOT_TARGET');
    expect(res.error).toContain('<select>');
  });
});
