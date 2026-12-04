// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

  afterEach(() => {
    vi.restoreAllMocks();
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

  it('masks an SSN-shaped value in fields whose names only contain phone or mobile inside a word', () => {
    document.body.innerHTML = `<div id="root">
      <input name="headphones_serial" value="123-45-6789">
      <input name="automobile_vin" value="987654321">
    </div>`;
    for (const mode of MODES) {
      expect(read(mode), mode).not.toContain('123-45-6789');
      expect(read(mode), mode).not.toContain('987654321');
    }
  });

  it('strips more invisible characters and knows more languages', () => {
    for (const text of ['pass⁣word', 'card‪number', 'パスワード', '비밀번호', 'Passwort', 'Mot de passe', 'Contraseña', 'Kartennummer']) {
      expect(isSensitiveFieldText(text), text).toBe(true);
    }
  });

  it('knows placeholder words for passwords, cards and codes in Russian, Spanish, French, Japanese and Korean', () => {
    for (const text of [
      'Пароль',
      'Número de tarjeta',
      'Numéro de carte',
      'Código de verificación',
      'Código de seguridad',
      '暗証番号',
      '認証コード',
      '카드 번호',
      '인증 번호',
      'Numero de tarjeta',
      'numero de carte',
      'Codigo de seguridad',
      'Contrasena',
      '카드번호',
      '인증번호'
    ]) {
      expect(isSensitiveFieldText(text), text).toBe(true);
    }
  });

  it('masks account, acct, social and SIN labels in every form (over-masking beats leaking)', () => {
    for (const text of [
      'Account #',
      'Account Nr.',
      'Account',
      'Social insurance number',
      'acct_no',
      'SIN number',
      'SIN #',
      'sin_no',
      'account_number',
      'Social Security Number'
    ]) {
      expect(isSensitiveFieldText(text), text).toBe(true);
    }
    document.body.innerHTML = `<div id="root">
      <label>Account # <input value="000123456789"></label>
      <label>Social insurance number <input value="046 454 286"></label>
      <label>Account <input value="DE-ACC-77881"></label>
    </div>`;
    for (const mode of MODES) {
      const content = read(mode);
      for (const secret of ['000123456789', '046 454 286', 'DE-ACC-77881']) {
        expect(content, `${mode} leaks ${secret}`).not.toContain(secret);
      }
    }
  });

  it('still treats as sensitive everything the A1b matcher did', () => {
    // A1b's matcher, kept verbatim as an oracle: nothing it masked may be unmasked.
    const a1b =
      /\b((card|cc) ?(num(ber)?|no)|cc (name|given|additional|family|exp|csc|type)|cvv|cvc|csc|security ?code|expir\w*|exp( ?(date|month|year|mm|yy))?|otp|totp|one ?time|sms ?code|2fa|verification ?code|pin|routing|pass(word|wd|code)?|pwd|pw|ssn|social|iban|account)\d*\b|卡号|卡號|安全码|安全碼|验证码|驗證碼|有效期|密码|密碼|账号|帳號|账户|帳戶|身份证|身分證|动态码|動態碼|カード番号/;
    const a1bNormalise = (text: string) =>
      text
        .normalize('NFKC')
        .replace(/[­​-‏⁠﻿]/g, '')
        .replace(/([a-z\d])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .replace(/[_\s\p{Pd}]+/gu, ' ');
    const corpus = [
      'Card number',
      'card_number',
      'cardNum',
      'cvv2',
      'cardCvv',
      'card_cvc',
      'security_code',
      'Security code',
      'Expiration date',
      'expiry',
      'otp_code',
      'otpCode',
      'sms-code',
      '2fa_code',
      'pass',
      'pwd_field',
      'pin',
      'routing',
      '卡号',
      '安全码',
      '验证码',
      '有效期',
      '密码',
      'CVC',
      'exp_month',
      'exp_year',
      'Exp MM/YY',
      'totp',
      'passcode',
      'CardNumber2',
      'card‑number',
      'Ｃａｒｄ ｎｕｍｂｅｒ',
      'card​number',
      'cc­number',
      '账户',
      '身份证',
      '动态码',
      'カード番号',
      'cardnumber',
      'cvc',
      'one-time-code',
      'ssn',
      'password',
      'cc-exp',
      'new-password',
      'IBAN',
      'cc-exp-month',
      'Account #',
      'Account Nr.',
      'Account',
      'My account',
      'account name',
      'Social insurance number',
      'social links',
      'Social media handle',
      'cc-name',
      'cc-csc',
      'cc-type',
      'pw',
      'passwd',
      'One time code',
      'Verification code',
      'MM/YY exp date',
      'SMScode',
      'PASScode',
      'userSMScode',
      'CCnumber',
      'CCnum',
      'CCno',
      'PASSword'
    ];
    for (const text of corpus) {
      if (a1b.test(a1bNormalise(text))) {
        expect(isSensitiveFieldText(text), text).toBe(true);
      }
    }
  });

  it('masks a whole group of one-character code boxes: tel, number, or text with one-time-code on one box', () => {
    document.body.innerHTML = `<div id="root">
      <div>${'<input type="tel" maxlength="1">'.repeat(3)}</div>
      <div>${'<input type="number" maxlength="1">'.repeat(3)}</div>
      <div><input type="text" maxlength="1" autocomplete="one-time-code">${'<input type="text" maxlength="1">'.repeat(2)}</div>
      <div>${'<input type="text" maxlength="1">'.repeat(2)}</div>
    </div>`;
    const inputs = document.querySelectorAll<HTMLInputElement>('input');
    inputs.forEach((input, i) => {
      input.value = i < 9 ? `${'739158246'[i]}` : 'Q';
      input.setAttribute('value', input.value);
    });
    for (const mode of MODES) {
      const content = read(mode);
      expect(content, mode).not.toMatch(/value="?\d/);
    }
    for (const mode of MODES.slice(0, 2)) {
      // A plain group of one-letter text boxes (an initials field, say) stays readable.
      expect(read(mode).match(/value="Q"/g)?.length, mode).toBe(2);
    }
  });

  it('masks a single code field labelled with the word code, but not a zip code', () => {
    document.body.innerHTML = `<div id="root">
      <label>Enter the code we sent <input name="f1" maxlength="6" value="ABC123"></label>
      <input name="code" maxlength="8" value="XYZ98765">
      <label>Zip code <input name="zip" maxlength="5" value="94105"></label>
    </div>`;
    for (const mode of MODES) {
      const content = read(mode);
      expect(content, mode).not.toContain('ABC123');
      expect(content, mode).not.toContain('XYZ98765');
      expect(content, mode).toContain('94105');
    }
  });

  it('keeps ZIP+4, bare nine digits next to zip, order or tracking labels, and mixed-dash numbers readable', () => {
    document.body.innerHTML = `<div id="root">
      <input name="f1" value="94105-1234">
      <label>Postal code <input name="f2" value="941051234"></label>
      <label>Order <input name="f3" value="123456789"></label>
      <label>Tracking <input name="f4" value="987654321"></label>
      <input name="f5" value="123-456789">
      <input name="f6" value="234-56-7890">
      <input name="f7" value="345678901">
    </div>`;
    for (const mode of MODES) {
      const content = read(mode);
      for (const kept of ['94105-1234', '941051234', '123456789', '987654321', '123-456789']) {
        expect(content, `${mode} hides ${kept}`).toContain(kept);
      }
      expect(content, mode).not.toContain('234-56-7890');
      expect(content, mode).not.toContain('345678901');
    }
  });

  it('in html mode, strips option labels, selectedcontent and linked datalist options of sensitive fields', () => {
    document.body.innerHTML = `<div id="root">
      <select name="cvc"><button><selectedcontent>SelCont-77</selectedcontent></button><option label="Lbl-55" value="55">x</option></select>
      <input name="password" list="pwlist"><datalist id="pwlist"><option value="DlSecret-1">DlText-1</option></datalist>
      <input name="city" list="cities"><datalist id="cities"><option value="Berlin"></option></datalist>
    </div>`;
    const html = read('html');
    for (const secret of ['SelCont-77', 'Lbl-55', 'DlSecret-1', 'DlText-1']) {
      expect(html, `html leaks ${secret}`).not.toContain(secret);
    }
    expect(html).toContain('value="Berlin"');
  });

  it('masks all-caps names the A1b normalisation caught, on the page too', () => {
    document.body.innerHTML = `<div id="root">${['SMScode', 'PASScode', 'CCno']
      .map(name => `<input name="${name}" maxlength="6" value="SEC123">`)
      .join('')}</div>`;
    for (const mode of MODES) {
      expect(read(mode), mode).not.toContain('SEC123');
    }
  });

  it('finds an aria-labelledby label in the shadow root or, failing that, in the document', () => {
    document.body.innerHTML = '<div id="root"><span id="lbl">Password</span><div id="host"></div></div>';
    const shadow = (document.getElementById('host') as HTMLElement).attachShadow({ mode: 'open' });
    shadow.innerHTML = '<input aria-labelledby="lbl" value="SHPW-1">';
    for (const mode of ['interactive', 'structure'] as const) {
      expect(read(mode), mode).not.toContain('SHPW-1');
    }
  });

  it('masks only adjacent one-character boxes as a group, and any run of four or more', () => {
    const digit = '<input maxlength="1" inputmode="numeric">';
    document.body.innerHTML = `<div id="root">
      <div>${digit}<input name="note" value="Gap">${digit}</div>
      <div>${'<input type="text" maxlength="1">'.repeat(4)}</div>
    </div>`;
    document.querySelectorAll<HTMLInputElement>('input[maxlength]').forEach((input, i) => {
      input.value = `K${i}`;
    });
    for (const mode of MODES.slice(0, 2)) {
      const content = read(mode);
      expect(content.match(/value="K[01]"/g)?.length, mode).toBe(2);
      expect(content, mode).not.toMatch(/K[2-5]/);
    }
  });

  it('judges a long row of one-character boxes in linear work', () => {
    const count = 400;
    document.body.innerHTML = `<div id="root"><div>${'<input type="text" maxlength="1" aria-label="Cell">'.repeat(count)}</div></div>`;
    const reads = vi.spyOn(Element.prototype, 'getAttribute');
    read('interactive');
    expect(reads.mock.calls.length).toBeLessThan(count * 100);
  });

  it('matches SIN only with a number word or a 9-11 character field, and order only as a word', () => {
    expect(isSensitiveFieldText('Sin azúcar')).toBe(false);
    document.body.innerHTML = `<div id="root">
      <label>SIN <input maxlength="9" value="046454286"></label>
      <label>Sin comentarios <input value="Hola"></label>
      <label>Border width <input value="123456789"></label>
    </div>`;
    for (const mode of MODES) {
      const content = read(mode);
      expect(content, mode).not.toContain('046454286');
      expect(content, mode).toContain('Hola');
      // "border" is not "order": a nine-digit value there is SSN-shaped and stays masked.
      expect(content, mode).not.toContain('123456789');
    }
  });

  it('keeps a code-box run going across separators: dashes, separator wrappers and sr-only labels', () => {
    const tel = '<input type="tel" maxlength="1">';
    const numeric = '<input maxlength="1" inputmode="numeric">';
    const text = '<input type="text" maxlength="1">';
    const layouts = {
      telDash: `${tel}<span>-</span>`.repeat(6),
      numericDash: `${numeric}<span>-</span>`.repeat(6),
      wrapperDiv: Array.from({ length: 6 }, () => `<div>${tel}</div>`).join('<div>-</div>'),
      srLabel: Array.from({ length: 6 }, (_, i) => `<label class="sr-only">Digit ${i + 1}</label>${tel}`).join(''),
      halves: `<input type="text" maxlength="1" autocomplete="one-time-code">${text.repeat(2)}<span>-</span>${text.repeat(3)}`
    };
    for (const [name, layout] of Object.entries(layouts)) {
      document.body.innerHTML = `<div id="root"><div>${layout}</div></div>`;
      document.querySelectorAll<HTMLInputElement>('input').forEach((input, i) => {
        input.value = `${(i * 7 + 3) % 10}`;
        input.setAttribute('value', input.value);
      });
      for (const mode of MODES) {
        expect.soft(read(mode), `${name} ${mode}`).not.toMatch(/value="?\d/);
      }
    }
  });

  it('ends a code-box run at a visible label longer than 2 characters', () => {
    const numeric = '<input maxlength="1" inputmode="numeric">';
    const text = '<input type="text" maxlength="1">';
    document.body.innerHTML = `<div id="root">
      <div>${numeric}<label>Quantity</label>${numeric}</div>
      <div>${text.repeat(2)}<label>Middle initial</label>${text.repeat(2)}</div>
      <div>${text.repeat(2)}<span>Suffix</span>${text.repeat(2)}</div>
    </div>`;
    document.querySelectorAll<HTMLInputElement>('input').forEach(input => {
      input.value = 'Q';
      input.setAttribute('value', 'Q');
    });
    for (const mode of MODES) {
      expect(read(mode).match(/value="Q"/g)?.length, mode).toBe(10);
    }
  });

  it('keeps a code-box run going across short visible separators and hidden long labels', () => {
    const text = '<input type="text" maxlength="1">';
    const tel = '<input type="tel" maxlength="1">';
    const layouts = {
      dash: `${text.repeat(3)}<span>-</span>${text.repeat(3)}`,
      enDash: `${text.repeat(3)}<span>–</span>${text.repeat(3)}`,
      slash: `${text.repeat(3)}<label>/</label>${text.repeat(3)}`,
      space: `${text.repeat(3)}<span> </span>${text.repeat(3)}`,
      shortLabel: `${text.repeat(3)}<label>to</label>${text.repeat(3)}`,
      displayNone: `${tel}<label style="display:none">Enter the second digit</label>${tel}`,
      ariaHidden: `${tel}<label aria-hidden="true">Enter the second digit</label>${tel}`,
      clipped: `${tel}<label style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)">Enter the second digit</label>${tel}`
    };
    for (const [name, layout] of Object.entries(layouts)) {
      document.body.innerHTML = `<div id="root"><div>${layout}</div></div>`;
      document.querySelectorAll<HTMLInputElement>('input').forEach((input, i) => {
        input.value = `${(i * 7 + 3) % 10}`;
        input.setAttribute('value', input.value);
      });
      for (const mode of MODES) {
        expect.soft(read(mode), `${name} ${mode}`).not.toMatch(/value="?\d/);
      }
    }
  });

  it('keeps a code-box run going across per-box labels, visible or hidden in any common way', () => {
    const labelled = (box: string, label: (i: number) => string, attrs = '') =>
      Array.from(
        { length: 6 },
        (_, i) => `<label for="d${i}"${attrs}>${label(i + 1)}</label>${box.replace('<input', `<input id="d${i}"`)}`
      ).join('');
    const numeric = '<input maxlength="1" inputmode="numeric">';
    const text = '<input type="text" maxlength="1">';
    const tel = '<input type="tel" maxlength="1">';
    const long = 'Enter this digit of the code';
    const layouts = {
      visibleNumeric: labelled(numeric, i => `Digit ${i}`),
      visibleText: labelled(text, i => `Digit ${i} of 6`),
      offScreen: labelled(text, i => `Digit ${i} of 6`, ' style="position:absolute;left:-9999px"'),
      fontSizeZero: labelled(text, i => `Digit ${i} of 6`, ' style="font-size:0"'),
      textIndent: `${tel}<span style="text-indent:-9999px">${long}</span>${tel}`,
      transparent: `${tel}<span style="color:transparent">${long}</span>${tel}`,
      clipPathFull: `${tel}<span style="position:absolute;clip-path:inset(100%)">${long}</span>${tel}`,
      clipOnePixel: `${tel}<span style="position:absolute;clip:rect(1px, 1px, 1px, 1px)">${long}</span>${tel}`,
      govukClass: `${tel}<span class="govuk-visually-hidden">${long}</span>${tel}`,
      cdkClass: `${tel}<span class="cdk-visually-hidden">${long}</span>${tel}`,
      prefixedSrOnly: `${tel}<span class="u-sr-only">${long}</span>${tel}`
    };
    for (const [name, layout] of Object.entries(layouts)) {
      document.body.innerHTML = `<div id="root"><div>${layout}</div></div>`;
      document.querySelectorAll<HTMLInputElement>('input').forEach((input, i) => {
        input.value = `${(i * 7 + 3) % 10}`;
        input.setAttribute('value', input.value);
      });
      for (const mode of MODES) {
        expect.soft(read(mode), `${name} ${mode}`).not.toMatch(/value="?\d/);
      }
    }
  });

  it('keeps a code-box run going across punctuation-only separators and svg icons', () => {
    const text = '<input type="text" maxlength="1">';
    const layouts = {
      dashes: `${text.repeat(3)}<span>---</span>${text.repeat(3)}`,
      dots: `${text.repeat(3)}<span> · · · </span>${text.repeat(3)}`,
      svgTitle: `${text.repeat(3)}<span><svg viewBox="0 0 8 2"><title>dash</title><desc>A short horizontal line</desc><rect width="8" height="2"></rect></svg></span>${text.repeat(3)}`
    };
    for (const [name, layout] of Object.entries(layouts)) {
      document.body.innerHTML = `<div id="root"><div>${layout}</div></div>`;
      document.querySelectorAll<HTMLInputElement>('input').forEach((input, i) => {
        input.value = `${(i * 7 + 3) % 10}`;
        input.setAttribute('value', input.value);
      });
      for (const mode of MODES) {
        expect.soft(read(mode), `${name} ${mode}`).not.toMatch(/value="?\d/);
      }
    }
  });

  it('ends a code-box run at a visible label for a field outside the run', () => {
    const numeric = '<input maxlength="1" inputmode="numeric">';
    document.body.innerHTML = `<div id="root">
      <div>${numeric}<label for="qty">Quantity</label>${numeric}</div>
      <p><input id="qty" name="qty"></p>
    </div>`;
    document.querySelectorAll<HTMLInputElement>('input[maxlength]').forEach(input => {
      input.value = 'Q';
      input.setAttribute('value', 'Q');
    });
    for (const mode of MODES) {
      expect(read(mode).match(/value="Q"/g)?.length, mode).toBe(2);
    }
  });

  it('keeps a code-box run going across per-box labels without for, aria-labelledby texts and wrapping labels', () => {
    const text = '<input type="text" maxlength="1">';
    const numeric = '<input maxlength="1" inputmode="numeric">';
    const six = (make: (i: number) => string) => Array.from({ length: 6 }, (_, i) => make(i + 1)).join('');
    const layouts = {
      labelNoFor: six(i => `<label>Digit ${i}</label>${text}`),
      labelNoForNumeric: six(i => `<label>Digit ${i}</label>${numeric}`),
      labelledBy: six(i => `<span id="l${i}">Digit ${i} of 6</span><input type="text" maxlength="1" aria-labelledby="l${i}">`),
      labelledBySeveral: `<span id="hint">Enter the code we sent</span>${six(i => `<span id="l${i}">Digit ${i}</span><input type="text" maxlength="1" aria-labelledby="hint l${i}">`)}`,
      labelledByNested: six(
        i => `<div><span><span id="l${i}">Digit ${i} of 6</span></span></div><input type="text" maxlength="1" aria-labelledby="l${i}">`
      ),
      labelNestedBox: six(i => `<label><span>Digit ${i}</span><span>${text}</span></label>`),
      labelWithHiddenInput: six(i => `<label>Digit ${i}<input type="hidden" name="d${i}">${text}</label>`),
      clipTextNoImage: `${text}<span style="color:transparent;background-clip:text;-webkit-background-clip:text">Enter the next digit</span>${text.repeat(3)}`,
      wrappingLabel: six(i => `<label><span>Digit ${i}</span>${text}</label>`),
      wrappedLabelAndBox: six(i => `<div><label>Digit ${i}</label></div><div>${text}</div>`)
    };
    for (const [name, layout] of Object.entries(layouts)) {
      document.body.innerHTML = `<div id="root"><div>${layout}</div></div>`;
      document.querySelectorAll<HTMLInputElement>('input[maxlength]').forEach((input, i) => {
        input.value = `${(i * 7 + 3) % 10}`;
        input.setAttribute('value', input.value);
      });
      for (const mode of MODES) {
        expect.soft(read(mode), `${name} ${mode}`).not.toMatch(/value="?\d/);
      }
    }
  });

  it('ends a code-box run at visible text inside a font-size 0 wrapper, a gradient heading or not-sr-only', () => {
    const text = '<input type="text" maxlength="1">';
    const pair = text.repeat(2);
    const layouts = {
      fontSizeHack: `${pair}<div style="font-size:0"> <span style="font-size:14px">Middle initial</span> </div>${pair}`,
      gradientHeading: `${pair}<h3 style="background-image:linear-gradient(red, blue);background-clip:text;-webkit-background-clip:text;color:transparent">Middle initial</h3>${pair}`,
      notSrOnly: `${pair}<span class="not-sr-only">Middle initial</span>${pair}`
    };
    for (const [name, layout] of Object.entries(layouts)) {
      document.body.innerHTML = `<div id="root"><div>${layout}</div></div>`;
      document.querySelectorAll<HTMLInputElement>('input').forEach(input => {
        input.value = 'Q';
        input.setAttribute('value', 'Q');
      });
      for (const mode of MODES) {
        expect.soft(read(mode).match(/value="Q"/g)?.length, `${name} ${mode}`).toBe(4);
      }
    }
  });

  it('counts per-box labels only against the boxes of their own run', () => {
    const text = '<input type="text" maxlength="1">';
    const pair = text.repeat(2);
    const labelled = Array.from({ length: 6 }, (_, i) => `<label>Digit ${i + 1}</label>${text}`).join('');
    const layouts: Record<string, [string, number]> = {
      twoInitials: [`<label>Initial 1</label>${pair}<label>Initial 2</label>${pair}`, 4],
      codeThenInitials: [`${labelled}<span>Initials</span>${text.repeat(3)}`, 3],
      codeThenBackupCode: [`${labelled}<p>Or enter the backup code</p>${text.repeat(6)}`, 0],
      codeThenInitialSuffix: [`${labelled}<label>Initial</label>${text}<label>Suffix</label>${text}`, 2],
      alternatingGaps: [[1, 2, 0, 3, 4, 0, 5, 6].map(i => `${i ? `<label>Digit ${i}</label>` : ''}${text}`).join(''), 0],
      twoMissingInARow: [[1, 0, 3, 0, 5, 6].map(i => `${i ? `<label>Digit ${i}</label>` : ''}${text}`).join(''), 0],
      doubleLabels: [Array.from({ length: 6 }, (_, i) => `<label>Digit ${i + 1}</label><label>digit ${i + 1}</label>${text}`).join(''), 0],
      farSeventhLabel: [`${labelled}${text.repeat(3)}<label>Digit 7</label>${text}`, 0],
      lastLabelFarFromCode: [
        `${Array.from({ length: 5 }, (_, i) => `<label>Digit ${i + 1}</label>${text}`).join('')}${text.repeat(3)}<label>Digit 6</label>${text}`,
        0
      ],
      splitAtFourBoxes: [
        `${Array.from({ length: 3 }, (_, i) => `<label>Digit ${i + 1}</label>${text}`).join('')}${text.repeat(3)}<label>Digit 4</label>${text}<label>Digit 5</label>${text}`,
        0
      ],
      labelsInARow: [`${text}${Array.from({ length: 6 }, (_, i) => `<label>Digit ${i + 1}</label>`).join('')}${text.repeat(5)}`, 0],
      everyGapTwo: [Array.from({ length: 4 }, (_, i) => `<label>Digit ${i + 1}</label>${text.repeat(2)}`).join(''), 0],
      srOnlyAlternate: [
        Array.from({ length: 6 }, (_, i) => `<label${i % 2 ? ' class="sr-only"' : ''}>Digit ${i + 1}</label>${text}`).join(''),
        0
      ],
      twoCodesFourBoxesApart: [`${labelled}${text.repeat(4)}${labelled}`, 0],
      missingLabel: [[1, 2, 3, 0, 5, 6].map(i => `${i ? `<label>Digit ${i}</label>` : ''}${text}`).join(''), 0],
      missingLabelExtraBox: [[1, 2, 3, 0, 0, 5, 6].map(i => `${i ? `<label>Digit ${i}</label>` : ''}${text}`).join(''), 0],
      forLabelFirst: [
        `<label for="d1">Digit 1</label><input id="d1" type="text" maxlength="1">${Array.from({ length: 5 }, (_, i) => `<label>Digit ${i + 2}</label>${text}`).join('')}`,
        0
      ],
      labelsAfterTrailingBox: [`${Array.from({ length: 6 }, (_, i) => `${text}<label>Digit ${i + 1}</label>`).join('')}${text}`, 0],
      labelsAfterBoxEachSide: [`${text}${Array.from({ length: 6 }, (_, i) => `${text}<label>Digit ${i + 1}</label>`).join('')}${text}`, 0],
      // The Suffix box sits right before the first per-box label, so it is masked with the code: splitting it off would
      // leak a digit whenever the labels sit after their boxes (next case).
      initialSuffixThenCode: [`<label>Initial</label>${text}<label>Suffix</label>${text}${labelled}`, 1],
      initialSuffixThenCodeLabelsAfter: [
        `${text}<label>Initial</label>${text}<label>Suffix</label>${Array.from({ length: 6 }, (_, i) => `${text}<label>Digit ${i + 1}</label>`).join('')}`,
        2
      ],
      codeAfterLabelsThenInitialSuffix: [
        `${Array.from({ length: 6 }, (_, i) => `${text}<label>Digit ${i + 1}</label>`).join('')}<label>Initial</label>${text}<label>Suffix</label>${text}`,
        2
      ]
    };
    for (const [name, [layout, shown]] of Object.entries(layouts)) {
      document.body.innerHTML = `<div id="root"><div>${layout}</div></div>`;
      document.querySelectorAll<HTMLInputElement>('input').forEach(input => {
        input.value = 'Q';
        input.setAttribute('value', 'Q');
      });
      for (const mode of MODES) {
        expect.soft(read(mode).match(/value="Q"/g)?.length ?? 0, `${name} ${mode}`).toBe(shown);
      }
    }
  });

  it('judges thousands of lone same-key labels between code boxes in linear time without deep recursion', () => {
    const box = '<input type="text" maxlength="1">';
    document.body.innerHTML = `<div id="root"><div>${`<label>Digit</label>${box.repeat(4)}`.repeat(5000)}</div></div>`;
    const control = Object.getOwnPropertyDescriptor(HTMLLabelElement.prototype, 'control');
    let controlReads = 0;
    vi.spyOn(HTMLLabelElement.prototype, 'control', 'get').mockImplementation(function (this: HTMLLabelElement) {
      controlReads += 1;
      return control?.get?.call(this) ?? null;
    });
    expect(() => read('interactive')).not.toThrow();
    expect(controlReads).toBeLessThan(5000 * 20);
  });

  it('masks a code-box row when judging its labels throws (fails closed)', () => {
    const layout = Array.from({ length: 6 }, (_, i) => `<label>Digit ${i + 1}</label><input type="text" maxlength="1">`).join('');
    document.body.innerHTML = `<div id="root"><div>${layout}</div></div>`;
    document.querySelectorAll<HTMLInputElement>('input').forEach(input => {
      input.value = 'Q';
      input.setAttribute('value', 'Q');
    });
    vi.spyOn(HTMLLabelElement.prototype, 'control', 'get').mockImplementation(() => {
      throw new Error('hostile page');
    });
    for (const mode of MODES) {
      expect(read(mode), mode).not.toContain('value="Q"');
    }
  });

  it('ends a code-box run at another form control or real content', () => {
    document.body.innerHTML = `<div id="root"><div>
      <input type="text" maxlength="1"><span>-</span><input type="text" maxlength="1">
      <p>Middle initial and suffix are optional</p>
      <input type="text" maxlength="1"><button>Go</button><input type="text" maxlength="1">
    </div></div>`;
    document.querySelectorAll<HTMLInputElement>('input').forEach(input => {
      input.value = 'J';
    });
    for (const mode of MODES.slice(0, 2)) {
      expect(read(mode).match(/value="J"/g)?.length, mode).toBe(4);
    }
  });
});
