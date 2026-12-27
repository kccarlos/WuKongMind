// Deterministic action classes for agent tool calls (design-chrome-extension.md, section B). Pure: same input, same
// class. Best effort by design; the tool registry enforces the result strictly. When unsure, the answer is 'write'.
// Layer: shared (zero DOM globals, zero chrome.* calls).

import { isPublicSuffix, registrableDomainOf } from '@/shared/public-suffix';
import type { SiteRule } from '@/shared/types';
import type { YourStepKind } from '@/shared/types/agent';

/** 'yourStep' (payment, password and one-time-code fields, permission and OAuth consent, page prompts) is handed over. */
export type ToolActionClass = 'read' | 'write' | 'yourStep';

export interface ToolActionContext {
  /** URL of the page the task works on; '' when unknown. */
  readonly pageUrl: string;
  /** True when the task has read content from another site or tab than the page: later sends may carry it out. */
  readonly readBeyondPage?: boolean;
  /** The tab's live URLs (current and pending) when known; Your step judges these before `pageUrl`. */
  readonly liveUrls?: readonly string[];
  /** For click, type, select_option and press_key: the ref'd (or focused) element as the page bridge describes it (tag, type, name, autocomplete, labels, form action, text). */
  readonly target?: string;
  /** True for a URL offered to the agent as is: on a page it read, in its tab list or in the user's prompt. */
  readonly offeredUrl?: (url: string) => boolean;
  /** True for a token (a topic id) that appeared in the user's prompt or a page or forum result the agent read. */
  readonly offeredText?: (text: string) => boolean;
}

const READ_TOOLS = new Set([
  'read_page',
  'screenshot',
  'network_log',
  'wait_for',
  // Moving the pointer; a site Block still refuses it, and on checkout, consent or sign-in pages it hands over.
  'hover',
  // Moving the view; content it loads is read, nothing is sent. Not handed over: it reads as read_page does.
  'scroll',
  // Local styling the user can undo by reloading; nothing leaves the browser.
  'inject_css',
  'reload_page',
  // Asks on its own every time, in both modes.
  'cookies_get',
  // The agent's own workspace inside the extension, not the user's sites.
  'file_read',
  'file_write',
  'file_list',
  'search_forum',
  'search_comments',
  'list_latest',
  'read_topic',
  'summarize_topic',
  'read_aloud',
  'watch_topic',
  'script_list',
  'script_read',
  'page_tools_list',
  'site_learning_report'
]);

// Button and link text that names a change, in the three UI languages (en, zh-CN, zh-TW).
const WRITE_WORDS_EN = /\b(submit|send|delete|post|publish|reply|upload|unsubscribe|transfer)\b/i;
const WRITE_WORDS_ZH = /提交|发送|發送|送出|删除|刪除|发布|發布|發佈|回复|回覆|上传|上傳|转账|轉帳|确认|確認/;

// Your step signals (design section B). Fields the user fills in themselves, checked in this order.
const STEP_FIELDS: ReadonlyArray<[YourStepKind, RegExp]> = [
  ['password', /pass(word|wd)|\bpwd\b|密码|密碼/i],
  ['code', /one-time-code|\botp\b|verification[-_ ]?code|\b(2fa|totp)\b|验证码|驗證碼/i],
  ['payment', /\bcc-(number|csc|exp|name|type)|card-?number|\b(cvc|cvv)\b/i]
];
// Words in a field's name, id, autocomplete or labels whose filled-in value must never reach the model (normalised: NFKC,
// lower case, camelCase and acronyms split, dashes, `_` and spaces as one space, soft hyphens, zero-width and bidi
// characters dropped). High-signal stems also match inside one-word names (newpassword, creditcardnumber, otpcode).
const SENSITIVE_FIELD_WORDS =
  '(card|cc) ?(num(ber)?|no)|cc (name|given|additional|family|exp|csc|type)|cvv|cvc|csc|security ?code|expir\\w*|exp( ?(date|month|year|mm|yy))?|otp|totp|one ?time|sms ?code|2fa|verification ?code|pin|routing|pass(word|wd|code)?|pwd|pw|ssn|social|sin ?(num(ber)?|no)|iban|account|acct|mot de passe|(security|secret|challenge) ?questions?';
const SENSITIVE_FIELD = new RegExp(
  `\\b(${SENSITIVE_FIELD_WORDS})\\d*\\b|\\bsin ?#|\\b(cvv|cvc|otp)|password|passwd|passwort|credit ?card|card ?number|contrasena|kartennummer|パスワード|비밀번호|卡号|卡號|安全码|安全碼|验证码|驗證碼|有效期|密码|密碼|账号|帳號|账户|帳戶|身份证|身分證|动态码|動態碼|安全问题|安全問題|(?<![加保])密保(问题|問題)?(?![护護障存管])|カード番号|セキュリティコード|пароль|numero de tarjeta|numero de carte|codigo de (verificacion|seguridad)|暗証番号|認証コード|카드 ?번호|인증 ?번호`
);

// URLs in a target: tokens starting with a scheme or a slash (Password/PIN is a label, not a URL).
const URL_TOKEN = /(?<!\S)(?:[a-z][\w+.-]*:\/\/|\/)\S*/gi;
// URL path segments of forms that take a password, a code or a card: sign-in, verification and card pages. Judged on the
// path alone: the host (login.example.com) and the query (?next=/login) say nothing about this form.
const PRIVATE_PATH =
  /(^|[/._-])(otp|totp|2fa|mfa|pin|passcode|password|passwd|verify|verification|security-?code|two[-_]?factor|2-?step|challenge|cvv|cvc|card|log-?in|sign-?in|sign_in)\d*([/._-]|$)/i;
const urlPath = (url: string): string =>
  /^[a-z][\w+.-]*:\/\//i.test(url) && URL.canParse(url) ? new URL(url).pathname : (url.split(/[?#]/)[0] ?? '');

/** Put ahead of type's target when the page bridge judges the field, or with submit a field of its form, private. */
export const PRIVATE_FIELD_MARK = '[private field]';

/** In a target: Enter there sends a message, or does what only the page's own code knows (enterActOf). Never granted. */
export const ENTER_MARKS = { send: '[enter sends]', asks: '[enter unknown]' } as const;

/**
 * Identifiers split into words: `_` and `-` as spaces, camelCase and acronym boundaries spaced (`authorize_recurring_charge`,
 * `confirmPurchase`, `i-agree`), since `_` is a word character and `\bauthorize\b` misses it otherwise. With keepUrls,
 * tokens that start with a scheme or a slash stay whole. Known: "OAuth" splits to "O Auth", which no word list uses.
 */
export function splitIdentifiers(text: string, keepUrls = false): string {
  return text.replace(/\S+/g, token =>
    keepUrls && /^(?:[a-z][\w+.-]*:\/\/|\/)/i.test(token)
      ? token
      : token
          .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, '$1 $2')
          .replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2')
          .replace(/[_-]+/g, ' ')
  );
}

// The text plus its split copy when that differs, so nothing that matched before stops matching.
function withWords(text: string, keepUrls = false): string {
  const split = splitIdentifiers(text, keepUrls);
  return split === text ? text : `${text} ${split}`;
}

const strongPay = (text: string): boolean => PAY_WORDS.test(text.replace(/\bsubscribe\b/gi, ''));

// Matched both with and without the acronym split: `OTPCode` needs it, `SMScode` and `CCno` need it off. Both forms go
// through one regex test, joined by a newline that no pattern crosses.
/** Payment or consent words strong enough for a button away from the field; a lone "Subscribe" (a channel, a newsletter) is not. */
export function isStrongPayOrConsentText(text: string): boolean {
  return isStrongPayText(text) || CONSENT_WORDS.test(withWords(text));
}

/** Checkout commit words, without shopping-ad words ("Buy now", "Shop now", "Add to cart"): what counts in an article's ad slots. */
export function isCheckoutCommitText(text: string): boolean {
  return strongPay(withWords(text).replace(/\b(buy|shop)(\s+now)?\b|\badd\s+to\s+(cart|bag|basket)\b/gi, ''));
}

/** Payment words without a lone "Subscribe": what still counts on a fixed bar, where cookie banners also sit. */
export function isStrongPayText(text: string): boolean {
  return strongPay(withWords(text));
}

/** The payment, consent and sensitive-field words in a text, so a long text can be cut without losing them. */
export function yourStepWords(text: string): string[] {
  const words = withWords(text);
  return [PAY_WORDS, CONSENT_WORDS, /\bagree\b|同意/i, ...STEP_FIELDS.map(([, pattern]) => pattern)].flatMap(
    p => words.match(p)?.[0] ?? []
  );
}

export function isSensitiveFieldText(text: string, words: RegExp = SENSITIVE_FIELD): boolean {
  // Latin accents are dropped (número, contraseña), as the target description drops them; Hangul and kana recompose.
  const clean = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFKC')
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '');
  const split = clean.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  const normalise = (variant: string) =>
    variant
      .replace(/([a-z\d])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .replace(/[_\s\p{Pd}]+/gu, ' ');
  const plain = normalise(clean);
  return words.test(split === clean ? plain : `${plain}\n${normalise(split)}`);
}
// Button and link text and page APIs that pay, grant a permission or answer a page prompt.
const PAY_WORDS =
  /\b(pay|buy|purchase|check\s*out|place\s+(your\s+)?order|confirm\s+(order|purchase|payment)|subscribe|donate|book\s+now|(complete|submit)\s+order|order\s+now|continue\s+to\s+payment|jetzt\s+kaufen|zahlungspflichtig\s+bestellen|comprar)\b|購入|注文を確定|결제|구매|支付|付款|购买|購買|结账|結帳|下单|下單|提交订单|提交訂單/i;
// Letters that look Latin (Cyrillic, Greek, Armenian, Cherokee, Latin extensions), folded before click targets are
// matched ("Рlace order" with a Cyrillic Р). A subset of Unicode TR39 confusables covering the letters of the pay,
// consent and field words.
const LOOKALIKE_FROM = 'АВЕКМНОРСТХаеорсухіјѕΑΒΕΖΗΙΚΜΝΟΡΤΥΧαορικντυχεһԁԀսӏӀҮүІЈЅϲϹϳԛԝԜɡɑıȷօհոցՏՕᎪᏴᏟᎬᏀᎻᎫᏦᏞᎷᎮᏚᎢᏙᎳᏔᏃϱϰ';
const LOOKALIKE_TO = 'ABEKMHOPCTXaeopcyxijsABEZHIKMNOPTYXaopikvtuxehdDulIYyIJScCjqwWgaijohngSOABCEGHJKLMPSTVWWZpk';
const foldLookalikes = (word: string): string =>
  /[a-z]/i.test(word) || [...word].every(c => !/\p{L}/u.test(c) || LOOKALIKE_FROM.includes(c))
    ? [...word].map(c => LOOKALIKE_TO[LOOKALIKE_FROM.indexOf(c)] ?? c).join('')
    : word;
const PERMISSION_APIS =
  /\b(requestPermission|getUserMedia|getDisplayMedia|getCurrentPosition|watchPosition|requestStorageAccess)\s*\(|credentials\s*\.\s*(get|create)\s*\(/;
const CONSENT_WORDS = /\b(authori[sz]e|grant)\b|allow access|授权|授權/i;
// A call to a function named for acting (`clickByText(`, `page.press(`, `helpers.confirm(`), not `querySelector(`.
const ACTING_CALL =
  /(?:^|[^\w$])(click|press|tap|submit|confirm|choose|select|buy|pay|purchase|checkout|order|authori[sz]e|grant|allow)\w*\s*\(/i;
const PAGE_PROMPT = /\b(window|self|globalThis)\s*\.\s*prompt\b|(?<![./])\bprompt\s*\(/;
// Checkout, payment and OAuth consent URLs.
const PAYMENT_URL = /\/(checkout|pay|payment|payments|purchase)\b|\bpaypal\.com|checkout\.stripe\.com|\bpay\.google\.com|\balipay\.com/i;
const CONSENT_URL = /\/o\/oauth2\/|\/oauth2?\/(authorize|auth)\b|\/consent\b/i;
// Sign-in pages, where typing into any field may be a password.
const LOGIN_URL = /\/(log-?in|sign-?in|sign_in)\b/i;
// The only properties and calls a run_js may use on a checkout, consent or sign-in page and still count as a read.
const READ_PROPS = new Set(
  'querySelector querySelectorAll getElementById closest textContent innerText getAttribute checked length map filter find some every trim join slice includes toLowerCase title body href stringify parse from'.split(
    ' '
  )
);
const READ_NAMES = new Set('document JSON Array String Number Boolean undefined'.split(' '));

// Page APIs that send data away from the page: forms, network calls, navigation and new requests (images, links,
// windows, markup, CSS, workers, imported code).
const SEND_APIS = [
  /\.(submit|requestSubmit|click)\b(?!-)/,
  /type\s*=\s*["']?submit/i,
  /(?<!wukong\.)\bfetch(Later)?\b/,
  // Functions that run code, also when passed by reference (`[s].map(eval)`, `[s, 0].map(setTimeout)`).
  /\b(eval|Function)\b|\bset(Timeout|Interval)\b(?!\s*\()/,
  /\b(XMLHttpRequest|sendBeacon|WebSocket|EventSource|RTCPeerConnection|WebTransport|postMessage|serviceWorker)\b/,
  /\blocation\s*=(?!=)/,
  /\blocation\s*\.\s*(\w+\s*=(?!=)|assign\b|replace\b)/,
  /\bopen\s*\(/,
  /\b(window|self|globalThis|top|parent|opener)\s*\.\s*open\b/,
  /\.(src|href|action|formAction|srcset|srcdoc|poster|ping|codebase|baseVal)\s*=(?!=)/,
  /(?<!\bstyle\s*)\.background\s*=(?!=)|\.data\s*=\s*["'`]/,
  // Attributes that load URLs, run code or set CSS, and attribute names the text does not show.
  /setAttribute(NS)?\s*\(\s*["'`](src|href|action|formaction|srcset|srcdoc|style|poster|data|ping|background|codebase|manifest|xlink:href|on\w+)["'`]/i,
  /setAttribute(NS)?\s*\(\s*[^"'`\s]/,
  /Object\.(assign|defineProperty|defineProperties)\s*\(\s*(?!\{)/,
  /\bnew\s+(Audio|Worker|SharedWorker|CSSStyleSheet)\b/,
  /\bimportScripts\b/,
  // Markup that loads images, frames and scripts once parsed.
  /\.(innerHTML|outerHTML)\s*\+?=(?!=)/,
  /\b(insertAdjacentHTML|createContextualFragment|setHTMLUnsafe|parseHTMLUnsafe|execCommand)\b/,
  /\bdocument\s*\.\s*(write|writeln)\b/,
  /createElement(NS)?\s*\([^)]*?["'`](script|iframe|frame|object|embed|link|meta|base|portal|image|use)["'`]/i,
  /createElement(NS)?\s*\(\s*[^"'`\s]/,
  // CSS that loads URLs.
  /\burl\s*\(/,
  /(?<!new\s+)\bURL\s*\(/,
  /\bimage-set\s*\(|@import\b/i,
  /\b(cssText|insertRule|replaceSync|adoptedStyleSheets)\b/,
  // A click or synthetic event can follow a link or submit a form to another site.
  /\bdispatchEvent\b/,
  // Handlers called directly, also framework props (`props.onClick(`) and through call, apply or bind.
  /\.on[A-Za-z]+\s*(\(|\.\s*(call|apply|bind)\b)/,
  // Markup parsed off the page loads its images once inserted; sanitized markup (setHTML) still loads them.
  /^(?=[\s\S]*\bparseFromString\b)(?=[\s\S]*\b(append|prepend|appendChild|insertBefore|replaceChildren|replaceWith|before|after|adoptNode|importNode)\s*\()/,
  /\b(setHTML|parseHTML)\b/,
  // Worklets load modules from URLs.
  /\baddModule\b/,
  // jQuery events, requests and remote markup.
  /\.(trigger(Handler)?|ajax|getJSON|getScript)\s*\(|(\$|\bjQuery)\s*\.\s*get\s*\(|\.load\s*\(\s*[^)\s]/,
  // The Navigation API.
  /\bnavigation\s*\.\s*navigate\b/,
  // Obfuscation: code built from strings, imported, or reached by computed names.
  /\b(window|self|globalThis|document|location|navigator|top|parent|frames|opener)\s*(\?\.)?\s*\[/,
  /\]\s*(\?\.)?\s*\(/,
  /\[\s*["'`](fetch|src|href|action|srcset|srcdoc|poster|ping|data|location|open|innerHTML|outerHTML|cookie|submit|click)["'`]\s*\]/,
  /\b(eval|import)\s*\(/,
  /\b(Async|AsyncGenerator|Generator)?Function\s*\(/,
  /\bconstructor\s*[([]|["'`]constructor["'`]/,
  /\bReflect\s*\.\s*(get|set|apply|construct)\b/,
  /\bset(Timeout|Interval|Immediate)\s*\(\s*["'`]/,
  /\bString\s*\.\s*(fromCharCode|fromCodePoint)\b/,
  // `with` makes any bare name a property the text does not show. Matched on the raw text where only a statement can
  // start (after ; { } ) : a line terminator, a comment, else or do), with spaces or comments before its `(`, so a
  // desync cannot hide it and `'.with (x)'` stays a read.
  /(^|[;{}):\n\r\u2028\u2029/]|\belse|\bdo)\s*with(\s|\/\*[\s\S]*?\*\/|\/\/[^\n\r\u2028\u2029]*)*\(/
];

// A computed key built with +, matched on the code with string contents blanked so CSS selectors such as
// '[data-id="' + id + '"]' do not count.
const BUILT_KEY = /\[[^\]]*["'`]\s*\+/;

// Page APIs that submit, send data away, upload, or change what the site stores.
const WRITE_APIS = [
  ...SEND_APIS,
  /\bDataTransfer\b/,
  /document\.cookie\s*=(?!=)/,
  /\.setItem\s*\(/,
  // Typed values change the page, also through the native setter or the value attribute.
  /\.value\s*=(?!=)/,
  /\.(checked|selected|selectedIndex|default(Value|Checked|Selected))\s*=(?!=)/,
  /^(?=[\s\S]*(textarea|contenteditable))(?=[\s\S]*\.(textContent|innerText)\s*=(?!=))/i,
  /\bgetOwnPropertyDescriptor\b|\.set\s*\.\s*call\b/,
  /setAttribute\s*\(\s*["'`]value/i
];

// The code with \u, \u{} and \x escapes decoded, so `fe\u0074ch(` reads as `fetch(`.
function decodeEscapes(code: string): string {
  return code.replace(/\\u\{([0-9a-f]+)\}|\\u([0-9a-f]{4})|\\x([0-9a-f]{2})/gi, (match, braced, u4, x2) => {
    const point = Number.parseInt(braced ?? u4 ?? x2, 16);
    return point <= 0x10ffff ? String.fromCodePoint(point) : match;
  });
}

// A timer whose callback is not a function written in the code may run a string: `setTimeout(s, 0)`. Comments, strings
// and templates are blanked first; a name that also appears inside one counts as a string.
function hasStringTimer(text: string): boolean {
  const code = text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g, ' ');
  const timers = code.matchAll(
    /\bset(?:Timeout|Interval)\s*\(\s*(?!function\b|async\s*(?:\(|[\w$]+\s*=>|function\b)|\([^()]*\)\s*=>|[\w$]+\s*=>)(?:([\w$]+)\s*[,)])?/g
  );
  const count = (source: string, name: string) => source.match(identifier(name))?.length ?? 0;
  const timerCount = (source: string) => count(source, 'setTimeout') + count(source, 'setInterval');
  // A regex literal or a quote inside `${}` can pair quotes wrongly and blank a timer call itself.
  if (timerCount(text) > timerCount(code)) {
    return true;
  }
  return [...timers].some(({ 1: name, index }) => !name || count(text, name) !== count(code, name) || !isFunctionName(code, name, index));
}

// Every standalone use of a name, `$` included.
const identifier = (name: string) => new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`, 'g');
const FUNCTION_VALUE = /^\s*=\s*(async\s*)?(\([^()]*\)\s*=>|[\w$]+\s*=>|function\b)/;
const PROMISE_EXECUTOR = /\bnew\s+Promise\s*\(\s*(async\s*)?(function\b[^(]*)?$/;

// A name passed to a timer is a function only when the code binds it exactly once, as a function declaration, a
// const, let or var holding a function, or a parameter of an inline `new Promise(...)` executor that encloses the
// timer (`new Promise(r => setTimeout(r, 500))`), and otherwise only calls it or passes it to timers. Any other use
// (reassigned, shadowed, a property) counts as a string.
function isFunctionName(code: string, name: string, timerAt: number): boolean {
  let bindings = 0;
  for (const { index: at } of code.matchAll(identifier(name))) {
    const before = code.slice(0, at);
    const after = code.slice(at + name.length);
    const open = before.lastIndexOf('(');
    const close = after.indexOf(')');
    const inList = open > before.lastIndexOf(')') && close >= 0 && !after.slice(0, close).includes('(');
    const pre = code.slice(0, open);
    if (/\bset(?:Timeout|Interval)\s*\(\s*$/.test(before) && /^\s*[,)]/.test(after)) {
      continue;
    }
    if (/\bfunction\s*\*?\s*$/.test(before) || (/\b(const|let|var)\s+$/.test(before) && FUNCTION_VALUE.test(after))) {
      bindings++;
    } else if (!/\.\s*$/.test(before) && /^\s*\(/.test(after)) {
    } else if (PROMISE_EXECUTOR.test(before) && /^\s*=>/.test(after)) {
      bindings += enclosesTimer(code, at + name.length, timerAt) ? 1 : 2;
    } else if (inList && PROMISE_EXECUTOR.test(pre) && (/function\b[^(]*$/.test(pre) || /^\s*=>/.test(after.slice(close + 1)))) {
      bindings += enclosesTimer(code, at + name.length + close + 1, timerAt) ? 1 : 2;
    } else {
      return false;
    }
  }
  return bindings === 1;
}

// True when the code between a parameter list and the timer stays inside that function's body.
function enclosesTimer(code: string, from: number, to: number): boolean {
  let depth = 0;
  let opened = false;
  for (const char of code.slice(from, to)) {
    depth += '([{'.includes(char) ? 1 : ')]}'.includes(char) ? -1 : 0;
    opened ||= depth > 0;
    if (depth < 0 || (depth === 0 && (opened || char === ',' || char === ';'))) {
      return false;
    }
  }
  return true;
}

function matchesAny(code: string, patterns: readonly RegExp[]): boolean {
  return [code, decodeEscapes(code)].some(
    text =>
      patterns.some(pattern => pattern.test(text))
      || BUILT_KEY.test(text.replace(/(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g, '$1$1'))
      || hasStringTimer(text)
  );
}

/** True when run_js code may send data off the page (network, navigation, forms), so Allow must not skip the card. */
export function codeMaySendOffPage(code: unknown): boolean {
  return typeof code !== 'string' || matchesAny(code, SEND_APIS);
}

/** Same scheme, port and registrable domain: a request that stays on the page's own site. */
export function sameSiteAndPort(a: string, b: string): boolean {
  try {
    return sameSite(a, b) && new URL(a).port === new URL(b).port;
  } catch {
    return false;
  }
}

function sameSite(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    const domain = registrableDomainOf(ua.hostname);
    return Boolean(domain) && ua.protocol === ub.protocol && domain === registrableDomainOf(ub.hostname);
  } catch {
    return false;
  }
}

function classifyHttpRequest(args: Record<string, unknown>, context: ToolActionContext): ToolActionClass {
  const method = typeof args.method === 'string' ? args.method.trim().toUpperCase() || 'GET' : 'GET';
  const headers = args.headers !== null && typeof args.headers === 'object' ? Object.keys(args.headers) : [];
  const sendsCookies = args.send_cookies === true || headers.some(name => name.toLowerCase() === 'cookie');
  const overridesMethod = headers.some(name => /^x-(http-)?method/i.test(name));
  const url = typeof args.url === 'string' ? args.url : '';
  const isRead = (method === 'GET' || method === 'HEAD') && args.body === undefined && !sendsCookies && !overridesMethod;
  // A GET can carry data in its URL (and a same-site open redirect can pass it on), so it goes ahead unasked only to the
  // page's own site and only while the task has read nothing beyond the page.
  return isRead && !context.readBeyondPage && sameSite(url, context.pageUrl) ? 'read' : 'write';
}

// The target as click, press_key and type judge it: Hangul recomposed, fillers as blanks, zero-widths dropped, and the
// raw text plus a copy with look-alike letters folded to Latin (only in words with a Latin letter or only look-alikes),
// plus a copy with identifiers split into words. keepUrls (type, select_option: their field check strips URL tokens)
// keeps URL tokens whole so path words do not leak out as field words; click and press_key split every token, as their
// real URLs are absolute and a bare "/authorize_x" is page text.
function judgedTarget(text: string, keepUrls = false): string {
  const raw = text
    .normalize('NFKC')
    .replace(/[\u115F\u1160\u3164\uFFA0]/gu, ' ')
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '');
  return withWords(
    `${raw} ${raw
      .split(/([\s\p{P}]+)/u)
      .map(foldLookalikes)
      .join('')}`,
    keepUrls
  );
}

// What a button, link or form in `target` would do: pay, consent, or lead to a checkout, consent or sign-in page.
function triggerStep(target: string): YourStepKind | undefined {
  const consent = CONSENT_WORDS.test(target) || /\bagree\b|同意/i.test(target);
  const button = PAY_WORDS.test(target) ? 'payment' : consent ? 'permission' : urlStep(target);
  return button ?? (LOGIN_URL.test(target) ? 'password' : undefined);
}

function urlStep(text: string): YourStepKind | undefined {
  return PAYMENT_URL.test(text) ? 'payment' : CONSENT_URL.test(text) ? 'permission' : undefined;
}

// Fields count when the code changes the page or reads a value; payment and consent words count only when the code
// writes, so reading a pricing table or a notice stays a read. Calling a permission or prompt API is always acting.
function codeStep(code: string): YourStepKind | undefined {
  const text = decodeEscapes(code);
  const writes = codeWrites(code);
  const field = STEP_FIELDS.find(([, pattern]) => pattern.test(text))?.[0];
  if (field && (writes || /\.value\b/.test(text))) {
    return field;
  }
  if (writes && PAY_WORDS.test(text)) {
    return 'payment';
  }
  if (PERMISSION_APIS.test(text) || (writes && CONSENT_WORDS.test(text))) {
    return 'permission';
  }
  return PAGE_PROMPT.test(text) ? 'prompt' : writes ? urlStep(text) : undefined;
}

/**
 * What the user must do themselves for this call, or undefined when it is not a Your step call.
 * shortcut: judged from the tool name, its arguments and the tab's live URL. Missed: page tools typing on a sign-in
 * page, fields named in ways the text does not show
 * (a variable selector, `form.elements[2]`) off a sign-in page, payment, consent and sign-in pages on URLs without a
 * telltale path or host, a run_js click whose target only the page knows, and payment or consent words in code that
 * shows no write API (a page helper such as `clickByText('Pay')` is a write, not Your step). The click tool is judged
 * on its resolved target element (type, autocomplete, form action, text); a password word anywhere in it (a "Forgot
 * password" link) hands over too. Upgrade run_js when it gets the same resolved target.
 */
export function yourStepOf(toolName: string, args: Record<string, unknown>, context: ToolActionContext): YourStepKind | undefined {
  const url = typeof args.url === 'string' ? args.url : '';
  if (toolName === 'http_request') {
    return classifyHttpRequest(args, context) === 'write' ? urlStep(url) : undefined;
  }
  // Opening, switching and closing tabs keep their read or write class: reading a cart or docs page is not paying.
  if (PAGE_FREE_TOOLS.has(toolName) || (READ_TOOLS.has(toolName) && toolName !== 'hover')) {
    return undefined;
  }
  // run_js, page_tool_call and unknown tools act on the page: on a checkout, consent or sign-in page (judged on the
  // live tab URL), everything but a plain read is the user's step.
  const pages = context.liveUrls?.length ? context.liveUrls : [context.pageUrl];
  const pageStep = pages.map(urlStep).find(Boolean);
  const onSignIn = pages.some(page => LOGIN_URL.test(page));
  // press_key: the focused element, plus the form Enter would submit (its fields and submit button).
  if (toolName === 'click' || toolName === 'press_key') {
    const target = judgedTarget(context.target ?? '');
    const field = STEP_FIELDS.find(([, pattern]) => pattern.test(target))?.[0];
    return field ?? triggerStep(target) ?? pageStep ?? (onSignIn ? 'password' : undefined);
  }
  // Typing: private fields (the same signals that mask read_page values, judged on the field's own description), and a
  // submit to a checkout, consent or sign-in form, are the user's step; any write on those pages too.
  // The field's kind is the bridge's verdict (PRIVATE_FIELD_MARK), its words outside URLs, or a URL (the form's action)
  // with a sign-in, verification or card path segment; a generic path such as /account/search stays a write.
  // A choice in a select counts as a submit: pages often submit or move on when it changes.
  if (toolName === 'type' || toolName === 'select_option') {
    const target = judgedTarget(context.target ?? '', true);
    const urls = target.match(URL_TOKEN) ?? [];
    const isPrivate =
      target.includes(PRIVATE_FIELD_MARK)
      || isSensitiveFieldText(target.replace(URL_TOKEN, ' '))
      || urls.some(url => PRIVATE_PATH.test(urlPath(url)));
    // The kind the card names: the field's own words first, so an email field in a form posting to /otp is not "the
    // code"; then a sign-in page or form (the password); then a step the form's URL names; else a private field.
    const kindIn = (text: string): YourStepKind | undefined => STEP_FIELDS.find(([, pattern]) => pattern.test(text))?.[0];
    const signIn = onSignIn || urls.some(url => LOGIN_URL.test(urlPath(url))) ? 'password' : undefined;
    const field = isPrivate ? (kindIn(target.replace(URL_TOKEN, ' ')) ?? signIn ?? kindIn(target) ?? 'private') : undefined;
    const submit = args.submit === true || toolName === 'select_option' ? triggerStep(target) : undefined;
    return field ?? submit ?? pageStep ?? (onSignIn ? 'password' : undefined);
  }
  if (toolName === 'hover') {
    return pageStep ?? (onSignIn ? 'password' : undefined);
  }
  const step = toolName === 'run_js' && typeof args.code === 'string' ? codeStep(args.code) : undefined;
  if (step || toolName !== 'run_js') {
    return step ?? pageStep;
  }
  if (!pageStep && !onSignIn) {
    return undefined;
  }
  // A write is always handed over here; the read allowlist can only hand over more, never let a write through.
  const plainRead = classifyCode(args.code) === 'read' && isPlainRead(args.code as string);
  return plainRead ? undefined : (pageStep ?? 'password');
}

// A token accept list: the code is split into strings, comments, numbers, names and punctuators, and anything outside
// the closed sets below is not a read. No assignment except `const|let NAME =` at the start or right after a `;`
// (so a declaration after a newline without a `;` is handed over), no computed access but `[n]`, no templates,
// escapes, regex literals, braces or `++`. Every property is a known read and every name a known global, a declared
// name or an arrow parameter that starts a member chain and ends with its arrow (`r.textContent`; `[s].map(alert)`
// is refused). Comments are only whitespace here: no rule reads a line break, so ASI cannot reorder what is checked.
// Field values are never plain reads: on these pages they may hold a password, a card number or a code.
const PLAIN_PUNCTUATORS = new Set('. ?. ( ) , ; => ! && || ?? ? : === !== == != < > <= >= + - * [ ] ...'.split(' '));
const PLAIN_KEYWORDS = new Set('return if typeof true false null'.split(' '));
const TOKEN =
  /\s+|\/\/[^\n\r\u2028\u2029]*|\/\*[\s\S]*?\*\/|(["'])(?:\\[\s\S]|(?!\1)[^\\\n\r])*\1|\d+(?:\.\d+)?(?![\w$.])|[A-Za-z_$][\w$]*|>>>=|\.\.\.|\?\.(?!\d)|[!=]==|<<=|>>=|>>>|=>|[=!<>]=|&&|\|\||\?\?|\+\+|--|[-+*/%&|^]=|<<|>>|\*\*|[-+*%&|^~<>=!?:;,.()[\]{}]/y;

function isPlainRead(code: string): boolean {
  const tokens: string[] = [];
  const breakBefore = new Set<number>();
  let lineBreak = false;
  for (let at = 0; at < code.length; ) {
    TOKEN.lastIndex = at;
    const token = TOKEN.exec(code)?.[0];
    if (token === undefined) {
      return false;
    }
    at += token.length;
    if (/^(\s|\/[/*])/.test(token)) {
      lineBreak ||= /[\n\r\u2028\u2029]/.test(token);
    } else {
      if (lineBreak) {
        breakBefore.add(tokens.length);
      }
      lineBreak = false;
      tokens.push(token);
    }
  }
  const isId = (token?: string): token is string => token !== undefined && /^[A-Za-z_$]/.test(token);
  const isName = (token?: string): token is string => isId(token) && !PLAIN_KEYWORDS.has(token) && token !== 'const' && token !== 'let';
  // The parameters of each arrow, by the index of its `=>`, and where they are declared.
  const arrows = new Map<number, string[]>();
  const declaredAt = new Set<number>();
  for (const [i, token] of tokens.entries()) {
    if (token !== '=>') {
      continue;
    }
    const names: string[] = [];
    let j = i - 1;
    const list = tokens[j] === ')';
    for (j -= list ? 1 : 0; isName(tokens[j]) || (list && tokens[j] === ','); j -= list ? 1 : 0) {
      if (tokens[j] !== ',') {
        names.push(tokens[j] as string);
        declaredAt.add(j);
      }
      if (!list) {
        break;
      }
    }
    if (list ? tokens[j] !== '(' : names.length === 0) {
      return false;
    }
    arrows.set(i, names);
  }
  const declared = new Set<string>();
  const scopes: { names: string[]; depth: number }[] = [];
  const endScopes = (depth: number): void => {
    while ((scopes.at(-1)?.depth ?? -1) >= depth) {
      scopes.pop();
    }
  };
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    // An arrow body ends at a line break (ASI) or a ternary colon, unless the break follows the `=>`.
    if (token === ':' || (breakBefore.has(i) && prev !== '=>')) {
      endScopes(depth);
    }
    if (/^["'\d]/.test(token) || declaredAt.has(i)) {
      continue;
    }
    if (!isId(token)) {
      if (!PLAIN_PUNCTUATORS.has(token)) {
        return false;
      }
      if (token === '.' || token === '?.') {
        if (!READ_PROPS.has(next ?? '')) {
          return false;
        }
        i++;
      } else if (token === '[') {
        // After a value it is member access, only `[n]`; elsewhere an array literal.
        const member =
          prev !== undefined
          && (/^["'\d]/.test(prev) || prev === ')' || prev === ']' || (isId(prev) && !['return', 'typeof', 'if'].includes(prev)));
        if (member && !(/^\d+$/.test(next ?? '') && tokens[i + 2] === ']')) {
          return false;
        }
        depth++;
      } else if (token === '(') {
        depth++;
      } else if (token === ')' || token === ']') {
        depth--;
        endScopes(depth + 1);
      } else if (token === ',' || token === ';') {
        endScopes(depth);
      } else if (token === '=>') {
        scopes.push({ names: arrows.get(i) ?? [], depth });
      } else if (token === '...' && !isName(next)) {
        return false;
      }
      continue;
    }
    if (token === 'const' || token === 'let') {
      if (depth !== 0 || (i > 0 && prev !== ';') || !isName(next) || tokens[i + 2] !== '=') {
        return false;
      }
      declared.add(next);
      i += 2;
      continue;
    }
    const chain = next === '.' || next === '?.';
    if (
      !(
        PLAIN_KEYWORDS.has(token)
        || READ_NAMES.has(token)
        || declared.has(token)
        || (chain && scopes.some(scope => scope.names.includes(token)))
      )
    ) {
      return false;
    }
  }
  return true;
}

function codeWrites(code: string): boolean {
  return WRITE_WORDS_EN.test(code) || WRITE_WORDS_ZH.test(code) || matchesAny(code, WRITE_APIS);
}

function classifyCode(code: unknown): ToolActionClass {
  if (typeof code !== 'string') {
    return 'write';
  }
  // shortcut: run_js is judged from its source text only, so it cannot be complete. Caught: direct sends (fetch, XHR,
  // beacons, sockets, workers, import, navigation, forms, clicks, events), resource-loading properties and attributes,
  // markup (innerHTML, insertAdjacentHTML, document.write, script and frame elements), CSS url(), @import and
  // stylesheets, and obfuscation signals (computed access on window, document, location and navigator, string keys
  // built with +, computed calls, eval, Function, `with`, string timers, String.fromCharCode, \u and \x escapes), handlers
  // called directly (`.onclick()`, React `props.onClick()`), parsed or sanitized markup inserted (DOMParser, setHTML),
  // worklet modules and jQuery events and requests. Missed: an aliased global read by a variable key and called later
  // (`const w = window; const f = w[k]; f(url)`), a variable key assigned on an element (`el[k] = url`), CSS or markup
  // assembled from fragments (`'ur' + 'l('`), a handler passed through an alias (`const h = el.onclick; h()`),
  // a timer's function name changed by code the text does not show (a page script), and
  // anything else the text hides. Over-matched on purpose: `.once(` and `.one(` look like handler calls. Upgrade when
  // the action layer (section A) reports the resolved target element and its text, or run_js gets a send-blocking
  // world in both environments.
  // A page helper named for acting on a payment or consent word may pay or grant: ask first.
  const helperActs = (PAY_WORDS.test(code) || CONSENT_WORDS.test(code)) && ACTING_CALL.test(decodeEscapes(code));
  return codeWrites(code) || helperActs ? 'write' : 'read';
}

export function classifyToolAction(toolName: string, args: Record<string, unknown>, context: ToolActionContext): ToolActionClass {
  // ask_user_step: the model hands a step to the user; it never acts on the page itself.
  if (toolName === 'ask_user_step' || yourStepOf(toolName, args, context)) {
    return 'yourStep';
  }
  if (READ_TOOLS.has(toolName)) {
    return 'read';
  }
  if (toolName === 'http_request') {
    return classifyHttpRequest(args, context);
  }
  if (toolName === 'run_js') {
    return classifyCode(args.code);
  }
  if (toolName === 'navigate' || toolName === 'tabs') {
    if (args.action === 'close') {
      return 'write';
    }
    // Leaving the site after reading another tab or site can carry what was read out in the URL.
    const url = typeof args.url === 'string' ? args.url : '';
    return url && context.readBeyondPage && !sameSite(url, context.pageUrl) ? 'write' : 'read';
  }
  // script_save, script_update, script_delete, notify, page_tool_call (page claims are unverified), unknown tools.
  return 'write';
}

// Page actions that can follow a link or submit a form; type only with submit. Their target names where they lead.
const SUBMITTING_TOOLS = new Set(['click', 'press_key', 'select_option']);
const LINK_ELEMENT = /^(a|area)\s/;
const TARGET_URL = /\bhttps?:\/\/[^\s"'<>]+/gi;
// A URL or host named inside a query or fragment (an open redirect's target): scheme-relative, absolute or www.
const NAMED_HOST = /(?:\b[a-z][a-z0-9+.-]*:)?\/\/([^\s/?#&"'<>\\]+)|\bwww\.[^\s/?#&"'<>\\]+/gi;
// In the isolated run_js world (the default) the CSP lets these reach only the page's own origin (run-js-bridge.ts).
const FENCED_CONNECTIONS = /\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\b/g;
// Any use of the wukong object but its files API: wukong.fetch is relayed past the fence, also through an alias.
const WUKONG_SEND = /\bwukong\b(?!\s*\.\s*files\b)/;

// A bare host as a query value (to=evil.example/x), not a file name (report.pdf).
const BARE_HOST_VALUE = /=((?:[a-z0-9-]+\.)+[a-z]{2,})(?=[/&#]|$)/gi;
// Not .md, .zip or .mov: those are real top-level domains.
const FILE_EXTENSION = /\.(html?|php|aspx?|jsp|pdf|txt|csv|json|xml|js|css|png|jpe?g|gif|svg|webp|docx?|xlsx?|mp[34])$/i;

// The path, query and fragment of `url`, percent-decoded up to three times; '' for a URL that does not parse.
function decodedPathAndQuery(url: string): string {
  const parsed = parsedUrl(url);
  if (!parsed) {
    return '';
  }
  let text = `${parsed.pathname} ${parsed.search}${parsed.hash}`;
  for (let round = 0; round < 3 && /%[0-9a-f]{2}/i.test(text); round += 1) {
    try {
      text = decodeURIComponent(text.replace(/\+/g, ' '));
    } catch {
      break;
    }
  }
  return text;
}

function parsedUrl(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

// The URLs and hosts named in a URL's path, query and fragment (an open redirect's target), decoded up to three
// times, as URLs with the outer scheme.
function namedInQuery(url: string): string[] {
  const parsed = parsedUrl(url);
  if (!parsed) {
    return [];
  }
  const text = decodedPathAndQuery(url);
  const hosts = [...text.matchAll(NAMED_HOST)].map(([match, host]) => host ?? match);
  const bare = [...text.matchAll(BARE_HOST_VALUE)].map(([, host]) => host ?? '').filter(host => !FILE_EXTENSION.test(host));
  return [...hosts, ...bare].map(host => `${parsed.protocol}//${host}/`);
}

// Read tools that still send something to a site: free text in these fields, or a URL that was not offered.
const SENT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  search_forum: ['query', 'category', 'after', 'before'],
  search_comments: ['query', 'category', 'after', 'before'],
  read_topic: ['query']
};
const URL_READ_TOOLS = new Set(['read_topic', 'summarize_topic', 'read_aloud', 'watch_topic']);

function readSendsSomething(toolName: string, args: Record<string, unknown>, context: ToolActionContext): boolean {
  const text = (SENT_FIELDS[toolName] ?? []).some(field => typeof args[field] === 'string' && args[field].trim() !== '');
  const url = URL_READ_TOOLS.has(toolName) && typeof args.url === 'string' && context.offeredUrl?.(args.url) !== true;
  // Even a short id can carry a code to a forum the attacker runs: only an id the agent was offered goes ahead.
  const rawId = typeof args.topic_id === 'string' || typeof args.topic_id === 'number' ? String(args.topic_id).trim() : '';
  const id = rawId !== '' && context.offeredText?.(rawId) !== true;
  return text || url || id;
}

function runJsMaySendOffPage(args: Record<string, unknown>): boolean {
  const code = args.code;
  // The page world has no fence: code that may send, or that changes the page (its handlers may send), counts.
  if (args.environment === 'page' || typeof code !== 'string') {
    return codeMaySendOffPage(code) || classifyCode(code) === 'write';
  }
  return WUKONG_SEND.test(code) || codeMaySendOffPage(code.replace(FENCED_CONNECTIONS, 'fenced'));
}

/**
 * Whether a call could send data to a site other than the page's own (eval finding 3); `decideToolAction` asks first
 * when it could. `targets` are the call's sites as `siteTargetsOfToolCall` lists them.
 *
 * - Navigation (navigate, tabs open) to another site goes ahead only when its URL was offered to the agent as is (on a
 *   page it read, in its tab list or in the user's prompt, `context.offeredUrl`), so the agent added nothing to it. A
 *   same-site URL whose path, query or fragment names another site (an open redirect) counts as going there.
 * - A link click follows the page's own href and goes ahead. A form the call may submit to another site counts.
 * - Any request to another site counts, as does run_js that may send anything off the page: in the isolated world,
 *   past its same-origin fetch fence (any use of `wukong` but its files API); in the page world, any code that may
 *   send or changes the page, since the page's own handlers then run unfenced.
 * - Once the task has read another site or tab, any call that sends something counts, wherever it goes: navigation
 *   to any URL that was not offered, and forum reads that send free text (a search query), a URL not offered or a
 *   topic id that did not appear in what the agent was offered.
 *   (Their `url` reaches only fixed hosts or the open forum, so before such a read it needs no check.)
 * - Other reads and local tools never count.
 *
 * shortcut: judged on the element as described before the call; a form action that page JS changes afterwards is outside
 * this gate (the page can send its own data anyway). URLs in an element's text count like its form action, and hosts
 * named in a query without a scheme or www. are not seen.
 */
export function callLeavesPageSite(
  toolName: string,
  args: Record<string, unknown>,
  targets: readonly string[],
  context: ToolActionContext
): boolean {
  const onSite = (url: string): boolean => url === context.pageUrl || sameSiteAndPort(url, context.pageUrl);
  const goesThere = (url: string): boolean => !onSite(url) || namedInQuery(url).some(named => !onSite(named));
  const url = typeof args.url === 'string' ? args.url : '';
  if (toolName === 'navigate' || toolName === 'tabs') {
    // The tools refuse anything but http(s) and about:blank themselves.
    if (!/^https?:\/\/[^/]/i.test(url.trim())) {
      return false;
    }
    // After reading another site or tab, even a same-site path can carry what was read.
    if (context.readBeyondPage) {
      return context.offeredUrl?.(url) !== true;
    }
    return onSite(url) ? goesThere(url) : context.offeredUrl?.(url) !== true;
  }
  if (READ_TOOLS.has(toolName)) {
    return context.readBeyondPage === true && readSendsSomething(toolName, args, context);
  }
  if (targets.length === 0) {
    return false;
  }
  if (context.readBeyondPage || !targets.every(onSite) || (url && goesThere(url))) {
    return true;
  }
  if (toolName === 'run_js') {
    return runJsMaySendOffPage(args);
  }
  if (!SUBMITTING_TOOLS.has(toolName) && !(toolName === 'type' && args.submit === true)) {
    return false;
  }
  const target = context.target ?? '';
  return !(toolName === 'click' && LINK_ELEMENT.test(target)) && (target.match(TARGET_URL) ?? []).some(goesThere);
}

/**
 * The hosts a page action could send to, for the card that asks: every other site its element's URLs lead to or name in
 * their query. A link names none, as its click follows the page's own href. Once the task has read another site or tab,
 * the page itself receives what was read.
 */
export function receivingHosts(toolName: string, context: ToolActionContext): string[] {
  const target = context.target ?? '';
  const urls = toolName === 'click' && LINK_ELEMENT.test(target) ? [] : (target.match(TARGET_URL) ?? []);
  const away = urls.flatMap(url => [url, ...namedInQuery(url)]).filter(url => !sameSiteAndPort(url, context.pageUrl));
  const hosts = new Set([...away, ...(context.readBeyondPage ? [context.pageUrl] : [])].map(url => parsedUrl(url)?.host ?? ''));
  return [...hosts].filter(Boolean);
}

/** What an "Allow for this task" grant covers: page actions together, requests apart, any other tool on its own. */
export type TaskGrantKind = 'page' | 'request' | 'other';
const PAGE_ACTION_TOOLS = new Set(['click', 'type', 'select_option', 'press_key']);

/**
 * The codes with which the page refuses an action always before it sent anything. Not among them: TARGET_CHANGED (a
 * click also gives it once its pointer events went out), NOT_TARGET and SENSITIVE_FIELD (select_option also gives them
 * once it focused the select, and the page's own handlers may have acted on that).
 */
const REFUSED_UNSENT = [
  'STOPPED',
  'NOT_CONNECTED',
  'NOT_VISIBLE',
  'NOT_ENABLED',
  'NOT_COVERED',
  'NOT_STABLE',
  'STALE_REF',
  'UNKNOWN_REF',
  'UNKNOWN_OPTION',
  'AMBIGUOUS_OPTION',
  'UNSUPPORTED_KEY'
] as const;
export type RefusedUnsentCode = (typeof REFUSED_UNSENT)[number];

/** True when a page action's step summary is one of these codes: nothing was sent. Any other failure may have had an effect. */
export function isRefusedUnsent(toolName: string, summary: string): boolean {
  return PAGE_ACTION_TOOLS.has(toolName) && REFUSED_UNSENT.some(code => code === summary);
}

export function taskGrantKeyKind(toolName: string): TaskGrantKind {
  return PAGE_ACTION_TOOLS.has(toolName) ? 'page' : toolName === 'http_request' ? 'request' : 'other';
}

/**
 * The one registrable domain a "Allow for this task" grant for this call is keyed by: every target, every URL its
 * element leads to and every site named in the query or fragment of its URL or element URLs (an open redirect) share
 * it. '' when the call cannot be granted: no site or two sites; a call that leaves the page (`leavesPageSite`) while its
 * only visible site is the page's own, since it then goes somewhere unseen (a path or bare-host redirect); script saves
 * (they outlive the run); run_js that may send off the page; an Enter that sends, or whose effect only the page knows
 * (ENTER_MARKS); and every call once the task has read another site or tab
 * (what was read there could leave with it, so each such call asks).
 */
export function grantSiteOfCall(
  toolName: string,
  args: Record<string, unknown>,
  targets: readonly string[],
  context: ToolActionContext,
  leavesPageSite: boolean
): string {
  if (context.readBeyondPage || toolName.startsWith('script_') || (toolName === 'run_js' && runJsMaySendOffPage(args))) {
    return '';
  }
  if (Object.values(ENTER_MARKS).some(mark => context.target?.includes(mark))) {
    return '';
  }
  const sites = new Set(grantUrlsOfCall(args, targets, context).map(url => (url === EVERY_SITE ? '' : siteRuleKey(url))));
  const [site = ''] = sites;
  if (sites.size !== 1 || isSharedSuffix(site)) {
    return '';
  }
  return leavesPageSite && site === siteRuleKey(context.pageUrl) ? '' : site;
}

/**
 * True when the call may travel over plain http: a target or element URL is http (or ws), or one names an http URL in
 * its query or fragment (an open redirect). A grant is keyed by it one way, as `TaskContentSources` judges owners: one
 * made over https covers only calls that stay on https, so data on a TLS page never goes out over plain http unasked;
 * one made over http also covers the same site upgraded to https.
 */
export function grantIsPlaintext(
  _toolName: string,
  args: Record<string, unknown>,
  targets: readonly string[],
  context: ToolActionContext
): boolean {
  const leadsTo = leadsToOfCall(args, context);
  return [...targets, ...leadsTo].some(url => /^(http|ws):/i.test(url.trim())) || leadsTo.some(namesPlainUrlInQuery);
}

// The URL the call names and every URL its element leads to.
function leadsToOfCall(args: Record<string, unknown>, context: ToolActionContext): string[] {
  return [...(typeof args.url === 'string' ? [args.url] : []), ...(context.target?.match(TARGET_URL) ?? [])];
}

// Every target, every URL the call's element leads to and every host named in their query or fragment.
function grantUrlsOfCall(args: Record<string, unknown>, targets: readonly string[], context: ToolActionContext): string[] {
  const leadsTo = leadsToOfCall(args, context);
  return [...targets, ...leadsTo, ...leadsTo.flatMap(namedInQuery)];
}

function namesPlainUrlInQuery(url: string): boolean {
  return /(?:^|[^a-z0-9+.-])(?:http|ws):\/\//i.test(decodedPathAndQuery(url));
}

// Tools that never read or act on the current page: the sites they touch come from their arguments only.
const PAGE_FREE_TOOLS = new Set([
  'file_read',
  'file_write',
  'file_list',
  'notify',
  'script_list',
  'script_read',
  'script_save',
  'script_update',
  'script_delete',
  'navigate',
  'tabs',
  'http_request',
  'cookies_get'
]);

/** The key site rules use: the registrable domain of a URL or bare host, or '' when there is none. */
export function siteRuleKey(urlOrHost: string): string {
  const raw = urlOrHost.trim().replace(/^\.+/, '');
  try {
    const site = registrableDomainOf(new URL(raw.includes('://') ? raw : `http://${raw}`).hostname);
    return /^[a-z0-9.:-]+$/.test(site) ? site : '';
  } catch {
    return '';
  }
}

/** True for multi-label public suffixes (co.uk, github.io), which name no one site. Single labels (intranet) are hosts. */
export function isSharedSuffix(host: string): boolean {
  return host.includes('.') && isPublicSuffix(host);
}

/** The key a stored or typed rule uses: like siteRuleKey, but '' for multi-label public suffixes. */
export function storedSiteRuleKey(input: string): string {
  const key = siteRuleKey(input);
  return key && !isSharedSuffix(key) ? key : '';
}

/** Stands for every site, for scripts that match all URLs or connect anywhere. */
export const EVERY_SITE = '*';

// The host of a userscript @match pattern or @connect entry; EVERY_SITE when it is a wildcard.
// shortcut: only saving is checked; a script saved before its site was blocked keeps running there. Skip blocked sites
// in the script injector if users report it.
function scriptTargetHost(pattern: string): string {
  const trimmed = pattern.trim();
  const host = (/^[^:/]*:\/\/([^/]*)/.exec(trimmed)?.[1] ?? trimmed.split('/')[0] ?? '').replace(/^\*\./, '');
  return trimmed === '<all_urls>' || host.includes('*') ? EVERY_SITE : host;
}

/**
 * URLs and hosts a tool call reads or acts on, apart from another tab named by `tab_id` (the registry resolves that
 * one). EVERY_SITE means the call reaches every site.
 */
export function siteTargetsOfToolCall(toolName: string, args: Record<string, unknown>, pageUrls: readonly string[]): string[] {
  const targets = PAGE_FREE_TOOLS.has(toolName) ? [] : [...pageUrls];
  for (const value of [args.url, toolName === 'cookies_get' ? args.domain : undefined]) {
    if (typeof value === 'string') {
      targets.push(value);
    }
  }
  if (toolName === 'script_save' || toolName === 'script_update') {
    for (const list of [args.match_rules, args.connect, args.test_urls]) {
      for (const item of Array.isArray(list) ? list : []) {
        if (typeof item === 'string') {
          targets.push(scriptTargetHost(item));
        }
      }
    }
  }
  return targets.filter(Boolean);
}

const RULE_STRICTNESS: Record<SiteRule | 'none', number> = { allow: 0, none: 1, ask: 2, block: 3 };

/** The stricter of two rules. */
export function stricterSiteRule(a: SiteRule | undefined, b: SiteRule): SiteRule {
  return a !== undefined && RULE_STRICTNESS[a] > RULE_STRICTNESS[b] ? a : b;
}

/** The strictest rule over `sites`: Allow only when every site is Allowed; undefined when none applies. */
export function strictestSiteRule(sites: readonly string[], rules: Readonly<Record<string, SiteRule>> = {}): SiteRule | undefined {
  let strictest: SiteRule | 'none' | undefined;
  for (const site of sites) {
    const rule = Object.hasOwn(rules, site) ? rules[site] : undefined;
    const candidate = rule ?? 'none';
    if (strictest === undefined || RULE_STRICTNESS[candidate] > RULE_STRICTNESS[strictest]) {
      strictest = candidate;
    }
  }
  return strictest === 'none' ? undefined : strictest;
}

/** The first blocked site a userscript's @match patterns and @connect hosts reach, if any. */
export function blockedSiteOfScript(patterns: readonly string[], rules: Readonly<Record<string, SiteRule>> = {}): string | undefined {
  const hosts = patterns.map(scriptTargetHost);
  return hosts.includes(EVERY_SITE) ? Object.keys(rules).find(site => rules[site] === 'block') : blockedSiteOf(hosts, rules);
}

/** The first blocked site among `urls` (URLs or bare hosts), if any. */
export function blockedSiteOf(urls: readonly string[], rules: Readonly<Record<string, SiteRule>> = {}): string | undefined {
  return urls.map(siteRuleKey).find(site => site && Object.hasOwn(rules, site) && rules[site] === 'block');
}

/** Why a call that touches a blocked site was refused, in plain language for the model. */
export function siteBlockedReason(site: string): string {
  return `The user has blocked the agent on ${site} in WukongMind (Settings > Sites). Do not read or act on this site; tell the user if the task needs it.`;
}
