// @vitest-environment happy-dom

import { beforeEach, describe, expect, it } from 'vitest';
import { readPage, resetPageBridgeState } from '../../src/content/page-bridge-core';
import { isSensitiveFieldText } from '../../src/shared/tools/action-class';

const MODES = ['interactive', 'structure', 'html'] as const;

function read(mode: (typeof MODES)[number]): string {
  return readPage({ mode, selector: '#root' }, document).content;
}

describe('read_page masks sensitive form values', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    resetPageBridgeState(document);
  });

  it('masks sensitive fields in html mode, judged on the live node, without changing the live page', () => {
    document.body.innerHTML = `<div id="root">
      <label for="c">Card number</label><input id="c" name="field1" value="4111111111111111">
      <textarea name="password">hunter2-in-textarea</textarea>
      <div contenteditable="true" aria-label="password">typed-secret-host</div>
      <select name="cvc"><option value="999-opt">NineNineNine</option><option value="123-opt" selected>OneTwoThree</option></select>
      <input name="city" value="Berlin">
      <textarea name="comment">Plain draft</textarea>
    </div>`;
    const html = read('html');
    for (const secret of [
      '4111111111111111',
      'hunter2-in-textarea',
      'typed-secret-host',
      '999-opt',
      '123-opt',
      'NineNineNine',
      'OneTwoThree'
    ]) {
      expect(html, `html leaks ${secret}`).not.toContain(secret);
    }
    expect(html).not.toContain('selected');
    expect(html).toContain('value="Berlin"');
    expect(html).toContain('Plain draft');
    expect(html).toContain('[masked]');
    expect(document.getElementById('c')?.getAttribute('value')).toBe('4111111111111111');
    expect(document.querySelector('textarea')?.textContent).toBe('hunter2-in-textarea');
  });

  it('resolves aria-labelledby inside a shadow root', () => {
    document.body.innerHTML = '<div id="root"><div id="host"></div></div>';
    const shadow = (document.getElementById('host') as HTMLElement).attachShadow({ mode: 'open' });
    shadow.innerHTML = '<span id="l">Password</span><input aria-labelledby="l" value="shadow-secret">';
    for (const mode of ['interactive', 'structure'] as const) {
      const content = read(mode);
      expect(content, mode).not.toContain('shadow-secret');
      expect(content, mode).toContain('value=[masked]');
    }
  });

  it('masks names written as one word or with acronyms, but not passage or compass', () => {
    for (const name of ['creditcardnumber', 'creditcard', 'cvvcode', 'otpcode', 'OTPCode', 'PINNumber', 'newpassword']) {
      expect(isSensitiveFieldText(name), name).toBe(true);
    }
    for (const name of ['passage', 'compass', 'footprint', 'hotpot']) {
      expect(isSensitiveFieldText(name), name).toBe(false);
    }
  });

  it('masks split one-digit code boxes, also each in its own wrapper, but not a single one-digit numeric field', () => {
    const box = '<input maxlength="1" inputmode="numeric">';
    document.body.innerHTML = `<div id="root"><div>${box.repeat(6)}</div><div>${`<span>${box}</span>`.repeat(4)}</div><p><input maxlength="1" pattern="[0-9]" name="rating"></p></div>`;
    document.querySelectorAll<HTMLInputElement>('div input').forEach((input, i) => {
      input.value = `D${i}x`;
    });
    (document.querySelector('p input') as HTMLInputElement).value = '5';
    for (const mode of MODES.slice(0, 2)) {
      const content = read(mode);
      expect(content, mode).not.toMatch(/D\dx/);
      expect(content.match(/value=\[masked\]/g)?.length, mode).toBe(10);
      expect(content, mode).toContain('value="5"');
    }
  });

  it('masks values shaped like a card number (Luhn) or an SSN even without a label', () => {
    document.body.innerHTML = `<div id="root">
      <div>Card number</div><input name="field12" value="4111 1111 1111 1111">
      <input name="field13" value="4111-1111-1111-1111">
      <input name="field14" value="123-45-6789">
      <input name="order" value="4111 1111 1111 1112">
      <input name="phone" value="+1 555 0100">
    </div>`;
    for (const mode of MODES) {
      const content = read(mode);
      for (const secret of ['4111 1111 1111 1111', '4111-1111-1111-1111', '123-45-6789']) {
        expect(content, `${mode} leaks ${secret}`).not.toContain(secret);
      }
      // Fails the Luhn check, so it is not a card number.
      expect(content, mode).toContain('4111 1111 1111 1112');
      expect(content, mode).toContain('+1 555 0100');
    }
  });

  it('strips more invisible characters, knows more languages, and masks account and social only in context', () => {
    for (const text of ['pass⁣word', 'card‪number', 'パスワード', '비밀번호', 'Passwort', 'Mot de passe', 'Contraseña', 'Kartennummer']) {
      expect(isSensitiveFieldText(text), text).toBe(true);
    }
    for (const text of ['account_number', 'accountNo', 'bank account', 'Social Security Number', 'iban']) {
      expect(isSensitiveFieldText(text), text).toBe(true);
    }
    for (const text of ['account name', 'My account', 'social links', 'Social media handle']) {
      expect(isSensitiveFieldText(text), text).toBe(false);
    }
  });
});
