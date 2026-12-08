import Foundation

/// The page-side half of read_page's field masking, shared with the extension's rules (Extension/src/content/page-bridge-core.ts,
/// Extension/src/shared/tools/action-class.ts): a field whose name, id, autocomplete, labels or value say it holds a
/// password, one-time code, card or ID number, or token never has its value shown, and a run of one-character boxes
/// (a code split box by box) is masked as a whole. The code-box cases are the shared table docs/wukongmind/safety-fixtures.json.
extension AgentBridge {
    /// JavaScript declarations spliced into readPageScript: defines isSensitiveField(el).
    static let sensitiveFieldScript = #"""
    // Words in a field's name, id, autocomplete or labels, normalised (accents dropped, NFKC, camelCase split, lower case,
    // dashes and underscores as one space).
    const SENSITIVE_FIELD = /\b((card|cc) ?(num(ber)?|no)|cc (name|given|additional|family|exp|csc|type)|cvv|cvc|csc|security ?code|expir\w*|exp( ?(date|month|year|mm|yy))?|otp|totp|one ?time|sms ?code|2fa|verification ?code|pin|routing|pass(word|wd|code)?|pwd|pw|ssn|social|sin ?(num(ber)?|no)|iban|account|acct|mot de passe|(security|secret|challenge) ?questions?|(?<!page )token|(access|auth|api|csrf|xsrf|secret|bearer|refresh|session|id|reset) ?token|(api|private|secret|access) ?key|secret|passphrase|recovery ?code)\d*\b|\bsin ?#|\b(cvv|cvc|otp)|password|passwd|passwort|credit ?card|card ?number|contrasena|kartennummer|パスワード|비밀번호|卡号|卡號|安全码|安全碼|验证码|驗證碼|有效期|密码|密碼|账号|帳號|账户|帳戶|身份证|身分證|动态码|動態碼|安全问题|安全問題|カード番号|セキュリティコード|пароль|numero de tarjeta|numero de carte|codigo de (verificacion|seguridad)|暗証番号|認証コード|카드 ?번호|인증 ?번호/;
    const isSensitiveFieldText = (text) => {
      const clean = text.normalize("NFD").replace(/[̀-ͯ]/g, "").normalize("NFKC")
        .replace(/[­​-‏‪-‮⁠-⁩﻿]/g, "");
      const norm = (s) => s.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().replace(/[_\s\p{Pd}]+/gu, " ");
      const split = clean.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
      return SENSITIVE_FIELD.test(split === clean ? norm(clean) : norm(clean) + "\n" + norm(split));
    };
    const fieldText = (el) => {
      const attrs = ["type", "name", "id", "autocomplete", "aria-label", "placeholder", "title"].map((n) => el.getAttribute(n) || "");
      const labels = el.labels ? Array.from(el.labels, (l) => l.textContent || "") : [];
      const named = (el.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean)
        .map((id) => { const n = document.getElementById(id); return n ? n.textContent || "" : ""; });
      return [...attrs, ...labels, ...named].join(" ");
    };
    // A value shaped like a card number (13-19 digits passing the Luhn check) or a US SSN, unless the field is labelled
    // as a zip, postal, order, tracking or phone number.
    const looksLikeSecretValue = (value, text) => {
      const digits = value.replace(/[\s-]/g, "");
      if (/^(\d{3}-\d{2}-\d{4}|\d{9})$/.test(value.trim()) && !/zip|postal|\border\b|tracking|(^|[^a-z])(tele|cell)?(phone|mobile|tel)([^a-z]|$)/i.test(text)) return true;
      if (!/^\d{13,19}$/.test(digits)) return false;
      let sum = 0;
      for (let i = 0; i < digits.length; i += 1) {
        const d = Number(digits[digits.length - 1 - i]) * (i % 2 ? 2 : 1);
        sum += d > 9 ? d - 9 : d;
      }
      return sum % 10 === 0;
    };
    const isNumericField = (el) => el.getAttribute("inputmode") === "numeric" || el.type === "tel" || el.type === "number"
      || /^(\d|\[0-9\])/.test(el.getAttribute("pattern") || "");
    // One box of a code split character by character.
    const isCodeBox = (el) => !!el && el.tagName === "INPUT" && el.maxLength === 1 && el.type !== "checkbox" && el.type !== "radio";
    // The box a row's sibling holds: itself, or the only element inside it, directly or in one more wrapper (a label).
    const boxIn = (peer) => {
      if (isCodeBox(peer)) return peer;
      const one = peer.childElementCount === 1 ? peer.firstElementChild : null;
      if (isCodeBox(one)) return one;
      const deeper = one && one.childElementCount === 1 ? one.firstElementChild : null;
      return isCodeBox(deeper) ? deeper : null;
    };
    // Sits between boxes without ending the run: a hidden input, or a leaf with no letters or digits or at most 2
    // characters (a dash, a dot, an icon), or a short label numbering a box ("Digit 3").
    const isBoxSeparator = (peer) => {
      if (peer.tagName === "INPUT") return peer.type === "hidden";
      if (peer.childElementCount > 0 || ["SELECT", "TEXTAREA", "BUTTON"].includes(peer.tagName)) return false;
      const text = (peer.textContent || "").trim();
      return text.length <= 2 || !/[\p{L}\p{N}]/u.test(text) || (text.length <= 20 && /^\D*\d+\D*$/.test(text));
    };
    // Two or more boxes side by side hold one code when any is numeric or sensitive, or when there are four or more.
    const inCodeBoxRun = (el) => {
      for (let node = el, depth = 0; node && depth < 3; node = node.parentElement, depth += 1) {
        if (boxIn(node) !== el || !node.parentElement) continue;
        const run = [el];
        for (const step of ["previousElementSibling", "nextElementSibling"]) {
          for (let peer = node[step]; peer && run.length < 8; peer = peer[step]) {
            const box = boxIn(peer);
            if (box) run.push(box);
            else if (!isBoxSeparator(peer)) break;
          }
        }
        if (run.length >= 4 || (run.length >= 2 && run.some((box) => isNumericField(box) || isSensitiveFieldText(fieldText(box))))) return true;
      }
      return false;
    };
    // A form field or editable host whose value must not reach the model.
    const isSensitiveField = (el) => {
      const editable = el.getAttribute("contenteditable") !== null && el.getAttribute("contenteditable") !== "false";
      if (!editable && !["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)) return false;
      const text = fieldText(el);
      const length = el.maxLength;
      const code = (isNumericField(el) && ([3, 4, 6].includes(length) || el.getAttribute("pattern") === "\\d{6}"))
        || (length >= 4 && length <= 8 && /\bcode\b/i.test(text) && !/zip|postal|promo|coupon|discount|gift|country|area|currency|language|region|dial/i.test(text))
        || (length >= 9 && length <= 11 && /\bsin\b/i.test(text));
      const values = el.tagName === "SELECT" ? [] : [el.value || "", el.getAttribute("value") || ""];
      return code || isSensitiveFieldText(text) || values.some((v) => looksLikeSecretValue(v, text)) || (isCodeBox(el) && inCodeBoxRun(el));
    };
    """#
}
