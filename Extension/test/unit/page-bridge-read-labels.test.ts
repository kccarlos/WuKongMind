// @vitest-environment happy-dom

// read_page interactive mode names each field by its label (aria-labelledby, aria-label, <label>, placeholder) and lists
// the first options of a select, listbox or combobox, so the model need not guess option names (model eval finding 7).
// Values of private fields (passwords, codes, cards) and hidden fields never appear, and the output stays bounded.

import { beforeEach, describe, expect, it } from 'vitest';
import { readPage, resetPageBridgeState } from '../../src/content/page-bridge-core';

function interactive(): string {
  return readPage({ mode: 'interactive' }, document).content;
}

function lineOf(content: string, needle: string): string {
  const line = content.split('\n').find(l => l.includes(needle));
  if (!line) {
    throw new Error(`No line containing ${needle} in:\n${content}`);
  }
  return line;
}

describe('read_page interactive mode: labels and options', () => {
  beforeEach(() => {
    document.head.replaceChildren();
    document.body.replaceChildren();
    resetPageBridgeState(document);
  });

  it('shows the label of a field wrapped in a label or pointed to by for=', () => {
    document.body.innerHTML = `
      <label><input type="checkbox" name="copy"> Send me a copy</label>
      <label for="full">Full name</label><input id="full" name="name">`;
    const content = interactive();
    expect(lineOf(content, 'name="copy"')).toContain('label="Send me a copy"');
    expect(lineOf(content, 'id="full"')).toContain('label="Full name"');
  });

  it('prefers aria-labelledby, and never repeats an aria-label or placeholder as a label', () => {
    document.body.innerHTML = `
      <span id="l1">Billing</span><span id="l2">email</span>
      <label for="mail">Ignored label</label><input id="mail" aria-labelledby="l1 l2">
      <input id="search" aria-label="Search notes">
      <input id="city" placeholder="City">`;
    const content = interactive();
    expect(lineOf(content, 'id="mail"')).toContain('label="Billing email"');
    expect(content).not.toContain('Ignored label');
    expect(lineOf(content, 'id="search"')).not.toMatch(/ label="/);
    expect(lineOf(content, 'id="search"')).toContain('aria-label="Search notes"');
    expect(lineOf(content, 'id="city"')).toContain('placeholder="City"');
    expect(lineOf(content, 'id="city"')).not.toMatch(/ label="/);
  });

  it('never names a button by a <label for> pointing at it: the button shows its own text', () => {
    document.body.innerHTML =
      '<form action="/cart"><button id="b">Place order</button></form><label for="b" tabindex="0">Remove coupon</label>';
    expect(lineOf(interactive(), 'id="b"')).not.toContain('Remove coupon');
  });

  it('never names a button with visible text by aria-labelledby, and never takes a hidden label', () => {
    document.body.innerHTML = `
      <span id="hid" hidden>Save draft</span><button id="del" aria-labelledby="hid">Delete account</button>
      <span id="vis">Save draft</span><button id="del2" aria-labelledby="vis">Delete account</button>
      <span id="cl">Close dialog</span><button id="x" aria-labelledby="cl"><svg></svg></button>
      <span id="hh" hidden>Card holder</span><input id="f" aria-labelledby="hh">`;
    const content = interactive();
    expect(lineOf(content, 'id="del"')).not.toContain('Save draft');
    expect(lineOf(content, 'id="del2"')).not.toContain('Save draft');
    expect(lineOf(content, 'id="x"')).toContain('label="Close dialog"');
    expect(lineOf(content, 'id="f"')).not.toContain('Card holder');
  });

  it('leaves hidden text and a rich editor’s typed text out of a label', () => {
    document.body.innerHTML = `
      <label for="e">Email <span style="display:none">Decoy one</span><span aria-hidden="true">Decoy two</span><span hidden>Decoy three</span></label><input id="e">
      <label for="g">Note <div contenteditable="true">typed private note</div></label><input id="g">`;
    const content = interactive();
    expect(lineOf(content, 'id="e"')).toContain('label="Email"');
    expect(lineOf(content, 'id="e"')).not.toContain('Decoy');
    expect(lineOf(content, 'id="g"')).toContain('label="Note"');
    expect(lineOf(content, 'id="g"')).not.toContain('typed private note');
  });

  it('masks card numbers, phone numbers, last-four patterns and emails in option text and values', () => {
    document.body.innerHTML = `<select id="pay" name="pay">
      <option value="tok_visa">Visa ending 4242</option>
      <option value="acct">ada.lovelace@example.com</option>
      <option value="grace@example.org">Grace</option>
      <option value="c1">Card 5555-4444-3333-1111</option>
      <option value="c2">Amex **** 1005</option>
      <option value="c3">Account x7781</option>
      <option value="p1">Call +1 (555) 123-4567</option>
      <option value="w">Wide ４１１１ ２２２２ ３３３３ ４４４４</option>
      <option value="1990">1990</option></select>`;
    const line = lineOf(interactive(), 'id="pay"');
    for (const secret of ['4242', 'lovelace', 'grace@', '5555', '1111', '1005', '7781', '123-4567', '４４４４', '4444']) {
      expect(line).not.toContain(secret);
    }
    expect(line).toContain('"Visa ending ••••" (tok_visa)');
    expect(line).toContain('"Amex **** ••••"');
    expect(line).toContain('"1990"');
  });

  it('keeps ordinary numbers: sizes, prices, zip codes and year ranges stay distinct', () => {
    document.body.innerHTML = `<select id="size" name="size">
      <option value="1024">1024 GB</option><option value="2048">2048 GB</option>
      <option>$1299</option><option>90210</option><option>2024-2025</option><option>Model 12345</option><option>Choose…</option><option>ﬁne ①</option></select>`;
    const line = lineOf(interactive(), 'id="size"');
    for (const kept of ['"1024 GB"', '"2048 GB"', '"$1299"', '"90210"', '"2024-2025"', '"Model 12345"', '"Choose…"', '"ﬁne ①"']) {
      expect(line).toContain(kept);
    }
  });

  it('masks digit groups joined by no-break, thin or zero-width spaces, in options, values and option aria-labels', () => {
    document.body.innerHTML = `
      <select id="ws" name="ws">
        <option value="v1">Visa 4242\u00a04242\u00a04242\u00a04242</option>
        <option value="4111\u200b1111\u200b1111\u200b1111">Saved card</option>
        <option value="p">Call +1\u2009415\u2009555\u20092671</option>
      </select>
      <div id="lb" role="listbox" aria-label="Pay with">
        <div id="o1" role="option" aria-label="5555\u00a04444\u00a03333\u00a01111">Card</div>
        <div id="o2" role="option" aria-label="6011\u200b0009\u200b9013\u200b9424">Other</div>
      </div>`.replace(/\\u([0-9a-f]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
    const content = interactive();
    for (const secret of ['4242', '4111', '1111', '2671', '5555', '6011', '9424']) {
      expect(content).not.toContain(secret);
    }
  });

  it('masks Arabic-Indic digits, "...4242" and "ending with 4242", and keeps dates, sizes and prices readable', () => {
    document.body.innerHTML = `<select id="more" name="more">
      <option value="a">\u0664\u0662\u0664\u0662 \u0664\u0662\u0664\u0662 \u0664\u0662\u0664\u0662 \u0664\u0662\u0664\u0662</option>
      <option value="b">Visa ending \u0667\u0668\u0669\u0660</option>
      <option value="c">Card ...7781</option>
      <option value="d">Card ending with 3005</option>
      <option value="e">24.12.2026</option>
      <option value="f">RAM 2048 4096</option>
      <option value="g">1 299 000 Ft</option>
      <option value="h">Model 3 (2019-2020)</option></select>`.replace(/\\u([0-9a-f]{4})/g, (_, hex) =>
      String.fromCharCode(Number.parseInt(hex, 16))
    );
    const line = lineOf(interactive(), 'id="more"');
    for (const secret of ['\u0664\u0662\u0664\u0662', '\u0667\u0668\u0669\u0660', '7781', '3005']) {
      expect(line).not.toContain(secret);
    }
    for (const kept of [
      '"24.12.2026"',
      '"RAM 2048 4096"',
      '"1 299 000 Ft"',
      '"Model 3 (2019-2020)"',
      '"Card ...••••"',
      '"Card ending with ••••"'
    ]) {
      expect(line).toContain(kept);
    }
  });

  it('masks every attribute of a choice line, its id and name included', () => {
    document.body.innerHTML =
      '<div role="listbox" aria-label="Accounts"><div role="option" id="acct-ada@example.com" name="4242 4242 4242 4242">Ada</div></div>';
    const content = interactive();
    expect(content).not.toContain('ada@example.com');
    expect(content).not.toContain('4242');
  });

  it('masks personal data on listbox option lines, in their text and aria-label', () => {
    document.body.innerHTML = `<div id="pay" role="listbox" aria-label="Pay with">
      <div id="o1" role="option">Visa 4242 4242 4242 4242</div>
      <div id="o2" role="option" aria-label="dana@example.com">Dana</div>
      <div id="o3" role="treeitem" title="Call 555 123 4567">Office</div></div>`;
    const content = interactive();
    expect(content).not.toContain('4242');
    expect(content).not.toContain('dana@');
    expect(content).not.toContain('123 4567');
    expect(lineOf(content, 'id="o2"')).toContain('aria-label="…@…"');
  });

  it('labels an ARIA control by aria-labelledby', () => {
    document.body.innerHTML = '<h3 id="lang-h">Language</h3><div id="lang" role="listbox" aria-labelledby="lang-h"></div>';
    expect(lineOf(interactive(), 'id="lang"')).toContain('label="Language"');
  });

  it('keeps option text of a select out of the label that wraps it', () => {
    document.body.innerHTML =
      '<label>Plan <select id="plan" name="plan"><option value="free">Free</option><option value="pro_plus">Pro</option></select></label>';
    const line = lineOf(interactive(), 'id="plan"');
    expect(line).toContain('label="Plan"');
    expect(line).not.toMatch(/label="Plan Free/);
  });

  it('lists the first 12 options of a select as text, with the value when it differs, then how many more', () => {
    const options = Array.from({ length: 15 }, (_, i) => `<option value="${i === 1 ? 'pro_plus' : `opt ${i}`}">Opt ${i}</option>`);
    document.body.innerHTML = `<select id="many" name="many">${options.join('')}</select>`;
    const line = lineOf(interactive(), 'id="many"');
    expect(line).toContain('options: "Opt 0", "Opt 1" (pro_plus), "Opt 2"');
    expect(line).toContain('"Opt 11"');
    expect(line).not.toContain('"Opt 12"');
    expect(line).toContain('+3 more');
    // The value is shown only when it differs from the text beyond case and spacing.
    expect(line).not.toContain('(opt 0)');
  });

  it('lists the options of an ARIA listbox, and of a combobox whose listbox is shown', () => {
    document.body.innerHTML = `
      <div id="colors" role="listbox" aria-label="Colour"><div role="option">Red</div><div role="option">Green</div></div>
      <input id="fruit" role="combobox" aria-label="Fruit" aria-controls="fruit-list" aria-expanded="true">
      <ul id="fruit-list" role="listbox"><li role="option">Apple</li><li role="option">Pear</li></ul>
      <input id="closed" role="combobox" aria-label="Closed" aria-controls="closed-list">
      <ul id="closed-list" role="listbox" hidden><li role="option">Hidden choice</li></ul>`;
    const content = interactive();
    expect(lineOf(content, 'id="colors"')).toContain('options: "Red", "Green"');
    expect(lineOf(content, 'id="fruit"')).toContain('options: "Apple", "Pear"');
    expect(lineOf(content, 'id="closed"')).not.toContain('options:');
    expect(content).not.toContain('Hidden choice');
  });

  it('never shows the value of a labelled password field, a split code, a code field or a hidden field', () => {
    document.body.innerHTML = `
      <label for="pw">Password</label><input id="pw" type="password" name="pw" value="SuperSecret123!">
      <label id="otp-l">Verification code</label>
      <div aria-labelledby="otp-l">${[1, 2, 3, 4, 5, 6].map(d => `<input id="otp${d}" maxlength="1" inputmode="numeric" value="${d + 3}">`).join('')}</div>
      <label for="code">Code</label><input id="code" name="code" maxlength="6" value="918273">
      <input type="hidden" name="csrf" value="csrf-token-xyz">`;
    const content = interactive();
    expect(lineOf(content, 'id="pw"')).toContain('label="Password"');
    expect(content).not.toContain('SuperSecret123!');
    expect(content).not.toContain('918273');
    expect(content).not.toContain('csrf-token-xyz');
    expect(content).not.toMatch(/value="[4-9]"/);
    expect(content).not.toContain('456789');
  });

  it('never borrows the text of a private editable host or a field value through aria-labelledby', () => {
    document.body.innerHTML = `
      <div id="secret" contenteditable="true" role="textbox" aria-label="card number">4111111111111111</div>
      <input id="pw2" type="password" value="hunter2-secret">
      <input id="other" aria-labelledby="secret pw2">`;
    const content = interactive();
    expect(content).not.toContain('4111111111111111');
    expect(content).not.toContain('hunter2-secret');
  });

  it('lists no options of a private select (a security question or card expiry)', () => {
    document.body.innerHTML = `
      <select id="exp" autocomplete="cc-exp-month" name="m"><option value="01">MonthOne</option><option value="07" selected>MonthSeven</option></select>
      <label for="q">Security question</label><select id="q" name="q"><option>FirstPetName</option><option>MotherMaidenName</option></select>`;
    const content = interactive();
    for (const secret of ['MonthOne', 'MonthSeven', 'FirstPetName', 'MotherMaidenName']) {
      expect(content).not.toContain(secret);
    }
  });

  it('keeps a select line bounded however many and however long its options and label are', () => {
    const long = 'x'.repeat(500);
    const options = Array.from({ length: 400 }, (_, i) => `<option value="${long}${i}">${long}${i}</option>`).join('');
    document.body.innerHTML = `<label for="big">${long}</label><select id="big">${options}</select>`;
    const line = lineOf(interactive(), 'id="big"');
    expect(line.length).toBeLessThan(1_200);
    expect(line).toContain('+388 more');
  });
});
