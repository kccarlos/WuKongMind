#!/usr/bin/env node
/* Tests of the built website without a browser: plain Node, no packages.

     node scripts/site/domtest.js /path/to/out/index.html

   It parses the built page into a small stand-in DOM, runs the page's real scripts against it (the inline
   head script first, then the deferred files, then DOMContentLoaded, as a browser orders them) and then
   presses, types and reloads the way a visitor would. Time is a counter the test moves by hand, so runs with
   motion (450 ms a step) and without (no waiting) are both exact.

   What this proves is the logic: state, storage, what is listed, what is asked, what is kept. What it cannot
   prove is anything a layout engine decides (sizes, wrapping, painting, real focus rings, real touch). */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// ---------------------------------------------------------------------------------------------------------
// A small DOM
// ---------------------------------------------------------------------------------------------------------
const VOID = new Set(['meta', 'link', 'img', 'input', 'br', 'hr', 'source', 'wbr']);
const RAW = new Set(['script', 'style']);
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
const decode = s => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (e in ENT ? ENT[e] : m));

class Ev {
  constructor(type, init) {
    this.type = type;
    this.bubbles = !init || init.bubbles !== false;
    this.defaultPrevented = false;
    this.target = null;
    Object.assign(this, init || {});
  }
  preventDefault() { this.defaultPrevented = true; }
}
class CustomEv extends Ev {
  constructor(type, init) { super(type, { bubbles: false }); this.detail = init && init.detail; }
}

class Target {
  constructor() { this._on = {}; }
  addEventListener(type, fn) { (this._on[type] = this._on[type] || []).push(fn); }
  removeEventListener(type, fn) { this._on[type] = (this._on[type] || []).filter(f => f !== fn); }
  _fire(ev) { (this._on[ev.type] || []).slice().forEach(fn => { ev.currentTarget = this; fn.call(this, ev); }); }
  dispatchEvent(ev) {
    ev.target = ev.target || this;
    let at = this;
    while (at) {
      at._fire(ev);
      if (!ev.bubbles) break;
      at = at._up();
    }
    return !ev.defaultPrevented;
  }
  _up() { return null; }
}

class Text {
  constructor(text) { this.nodeType = 3; this.data = text; this.parentNode = null; }
  get textContent() { return this.data; }
  cloneNode() { return new Text(this.data); }
}

class El extends Target {
  constructor(doc, tag) {
    super();
    this.nodeType = 1;
    this.ownerDocument = doc;
    this.tag = tag;
    this.tagName = tag.toUpperCase();
    this.attrs = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this._style = new Map();
    const el = this;
    this.style = new Proxy({}, {
      get: (o, k) => k === 'setProperty' ? (n, v) => el._style.set(n, String(v)) : k === 'getPropertyValue' ? n => el._style.get(n) || '' : el._style.get(k) || '',
      set: (o, k, v) => { el._style.set(k, String(v)); return true; }
    });
    this.classList = {
      contains: c => el._classes().includes(c),
      add: (...cs) => cs.forEach(c => { if (!el._classes().includes(c)) el.setAttribute('class', el._classes().concat(c).join(' ')); }),
      remove: (...cs) => el.setAttribute('class', el._classes().filter(c => !cs.includes(c)).join(' ')),
      toggle: (c, force) => {
        const want = force === undefined ? !el._classes().includes(c) : !!force;
        want ? el.classList.add(c) : el.classList.remove(c);
        return want;
      }
    };
    if (tag === 'dialog' && doc.env.opts.dialog !== false) {
      this.showModal = () => { if (el.open) throw new Error('showModal on an open dialog'); el.setAttribute('open', ''); };
      this.close = () => { if (!el.open) return; el.removeAttribute('open'); el.dispatchEvent(new Ev('close', { bubbles: false })); };
    }
    if (doc.env.opts.waapi !== false) {
      this.animate = (frames, o) => {
        const a = {};
        doc.env.animations.push({ el, frames, o });
        doc.env.win.setTimeout(() => a.onfinish && a.onfinish(), o.duration);
        return a;
      };
    }
  }
  _up() { return this.parentNode || (this.ownerDocument.documentElement === this ? this.ownerDocument : null); }
  _classes() { return (this.attrs.get('class') || '').split(/\s+/).filter(Boolean); }
  getAttribute(n) { return this.attrs.has(n) ? this.attrs.get(n) : null; }
  setAttribute(n, v) { this.attrs.set(n, String(v)); }
  hasAttribute(n) { return this.attrs.has(n); }
  removeAttribute(n) { this.attrs.delete(n); }
  get id() { return this.attrs.get('id') || ''; }
  set id(v) { this.attrs.set('id', v); }
  get className() { return this.attrs.get('class') || ''; }
  set className(v) { this.attrs.set('class', v); }
  get hidden() { return this.attrs.has('hidden'); }
  set hidden(v) { v ? this.attrs.set('hidden', '') : this.attrs.delete('hidden'); }
  get open() { return this.attrs.has('open'); }
  get lang() { return this.attrs.get('lang') || ''; }
  get href() { return this.attrs.get('href') || ''; }
  set href(v) { this.attrs.set('href', v); }
  get type() { return this.attrs.get('type') || ''; }
  set type(v) { this.attrs.set('type', v); }
  get name() { return this._name !== undefined ? this._name : this.attrs.get('name') || ''; }
  set name(v) { this._name = v; }
  get value() { return this._value !== undefined ? this._value : this.attrs.get('value') || ''; }
  set value(v) { this._value = String(v); }
  get checked() { return this._checked !== undefined ? this._checked : this.attrs.has('checked'); }
  set checked(v) {
    if (v && this.type === 'radio') this.ownerDocument.querySelectorAll('input[name="' + this.name + '"]').forEach(r => { r._checked = false; });
    this._checked = !!v;
  }
  get children() { return this.childNodes.filter(n => n.nodeType === 1); }
  get nextElementSibling() {
    const sibs = this.parentNode ? this.parentNode.children : [];
    return sibs[sibs.indexOf(this) + 1] || null;
  }
  get offsetWidth() { return 0; }
  get scrollHeight() { return 0; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  get textContent() { return this.childNodes.map(n => n.textContent).join(''); }
  set textContent(v) {
    this.childNodes.forEach(n => { n.parentNode = null; });
    this.childNodes = [];
    if (v !== '' && v != null) this.appendChild(new Text(String(v)));
  }
  appendChild(n) {
    if (n.parentNode) n.remove();
    n.parentNode = this;
    this.childNodes.push(n);
    return n;
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.childNodes = this.parentNode.childNodes.filter(n => n !== this);
    this.parentNode = null;
  }
  cloneNode(deep) {
    const c = new El(this.ownerDocument, this.tag);
    this.attrs.forEach((v, k) => c.attrs.set(k, v));
    if (deep) this.childNodes.forEach(n => c.appendChild(n.cloneNode(true)));
    return c;
  }
  contains(n) {
    for (; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  // As in a browser: only something focusable and shown takes the focus; anything else leaves it where it was.
  focus() {
    const can = this.attrs.has('tabindex') || ['button', 'input', 'select', 'textarea', 'summary'].includes(this.tag) || (this.tag === 'a' && this.attrs.has('href'));
    if (can && !this.closest('[hidden]') && this.ownerDocument.contains(this)) this.ownerDocument.activeElement = this;
  }
  click() { this.dispatchEvent(new Ev('click')); }
  _all(out) {
    this.children.forEach(c => { out.push(c); c._all(out); });
    return out;
  }
  matches(sel) { return parseSelector(sel).some(chain => matchChain(this, chain, chain.length - 1)); }
  closest(sel) {
    for (let e = this; e; e = e.parentNode) if (e.nodeType === 1 && e.matches(sel)) return e;
    return null;
  }
  querySelectorAll(sel) {
    const chains = parseSelector(sel);
    return this._all([]).filter(e => chains.some(chain => matchChain(e, chain, chain.length - 1)));
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}
Text.prototype.remove = El.prototype.remove;

class Doc extends Target {
  constructor(env) { super(); this.env = env; this.activeElement = null; this.documentElement = null; }
  _up() { return this.env.win; }
  get head() { return this.documentElement.children.find(c => c.tag === 'head'); }
  get body() { return this.documentElement.children.find(c => c.tag === 'body'); }
  createElement(tag) { return new El(this, tag.toLowerCase()); }
  getElementById(id) { return this.documentElement._all([this.documentElement]).find(e => e.id === id) || null; }
  querySelectorAll(sel) {
    const chains = parseSelector(sel);
    return this.documentElement._all([this.documentElement]).filter(e => chains.some(chain => matchChain(e, chain, chain.length - 1)));
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  contains(n) { return this.documentElement.contains(n); }
}

// Selectors: lists, descendant and child combinators, tag, #id, .class, [attr], [attr="value"], :not(simple).
const selCache = new Map();
function parseSelector(sel) {
  if (selCache.has(sel)) return selCache.get(sel);
  const chains = sel.split(',').map(part => {
    const chain = [];
    let comb = ' ';
    const re = /\s*(>)\s*|\s+|((?:[a-zA-Z][\w-]*|\*)?(?:#[\w-]+|\.[\w-]+|\[[^\]]+\]|:not\([^)]+\))*)/y;
    part = part.trim();
    let i = 0;
    while (i < part.length) {
      re.lastIndex = i;
      const m = re.exec(part);
      if (!m || m[0] === '') throw new Error('domtest: cannot read selector ' + JSON.stringify(sel));
      i = re.lastIndex;
      if (m[1]) comb = '>';
      else if (m[2] === undefined) comb = comb === '>' ? '>' : ' ';
      else {
        chain.push({ comb, tests: compound(m[2], sel) });
        comb = ' ';
      }
    }
    return chain;
  });
  selCache.set(sel, chains);
  return chains;
}
function compound(text, whole) {
  const tests = [];
  const re = /^([a-zA-Z][\w-]*|\*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]|:not\(([^)]+)\)/y;
  let i = 0;
  while (i < text.length) {
    re.lastIndex = i;
    const m = re.exec(text);
    if (!m) throw new Error('domtest: cannot read selector ' + JSON.stringify(whole));
    i = re.lastIndex;
    if (m[1]) { if (m[1] !== '*') { const t = m[1].toLowerCase(); tests.push(e => e.tag === t); } }
    else if (m[2]) { const id = m[2]; tests.push(e => e.id === id); }
    else if (m[3]) { const c = m[3]; tests.push(e => e._classes().includes(c)); }
    else if (m[4]) {
      const n = m[4], has = m[5] !== undefined || m[6] !== undefined || m[7] !== undefined, v = m[5] !== undefined ? m[5] : m[6] !== undefined ? m[6] : m[7];
      tests.push(has ? e => e.getAttribute(n) === v : e => e.hasAttribute(n));
    } else { const inner = compound(m[8], whole); tests.push(e => !inner.every(t => t(e))); }
  }
  return tests;
}
function matchChain(e, chain, i) {
  if (!chain[i].tests.every(t => t(e))) return false;
  if (i === 0) return true;
  const comb = chain[i].comb;
  let p = e.parentNode;
  if (comb === '>') return !!p && p.nodeType === 1 && matchChain(p, chain, i - 1);
  for (; p; p = p.parentNode) if (p.nodeType === 1 && matchChain(p, chain, i - 1)) return true;
  return false;
}

// The built pages are well formed (the build's own check fails on a tag out of balance), so this reader
// needs no error recovery: it stops on anything it does not expect.
function parseHTML(html, doc) {
  const root = { appendChild(n) { if (n.nodeType === 1) doc.documentElement = n; } };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/gi;
  let m, last = 0;
  while ((m = re.exec(html))) {
    if (m.index !== last) throw new Error('domtest: cannot read the HTML at offset ' + last + ': ' + JSON.stringify(html.slice(last, last + 60)));
    last = re.lastIndex;
    const top = stack[stack.length - 1];
    if (m[1]) {
      if (top.tag !== m[1].toLowerCase()) throw new Error('domtest: </' + m[1] + '> closes <' + top.tag + '>');
      stack.pop();
    } else if (m[2]) {
      const el = new El(doc, m[2].toLowerCase());
      (m[3] || '').replace(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g, (all, n, a, b, c) => { el.attrs.set(n.toLowerCase(), decode(a !== undefined ? a : b !== undefined ? b : c || '')); return ''; });
      top.appendChild(el);
      if (RAW.has(el.tag)) {
        const end = html.toLowerCase().indexOf('</' + el.tag, last);
        el.appendChild(new Text(html.slice(last, end)));
        last = re.lastIndex = html.indexOf('>', end) + 1;
      } else if (!m[4] && !VOID.has(el.tag)) stack.push(el);
    } else if (m[5] && top !== root) top.appendChild(new Text(decode(m[5])));
  }
  if (stack.length !== 1) throw new Error('domtest: <' + stack[stack.length - 1].tag + '> is never closed');
}

// ---------------------------------------------------------------------------------------------------------
// A page load
// ---------------------------------------------------------------------------------------------------------
/* opts: motion (default true), dark (the system theme), wide, storage (an object that outlives reloads),
   storageBlocked, clipboard (default true), vt (View Transitions, default true), dialog (default true),
   waapi (default true), voice (default true), observer (default true), hash, search,
   coarse (a touch screen), storageFull (reading works, writing throws), viewport (a visualViewport: { height, offsetTop, scale }),
   skip (script files not to run, as if they failed to load), before (a function run on the parsed document
   before any deferred script, to break something on purpose). */
function load(file, opts) {
  opts = Object.assign({ motion: true }, opts);
  const env = { file, opts, now: 1000000, timers: [], seq: 0, errors: [], clip: [], spoken: [], observers: [], animations: [], transitions: 0, media: {} };
  const store = opts.storage || (opts.storage = {});
  const win = env.win = new Target();
  const doc = env.doc = new Doc(env);
  parseHTML(fs.readFileSync(file, 'utf8'), doc);
  const media = q => /prefers-reduced-motion/.test(q) ? !opts.motion : /prefers-color-scheme: dark/.test(q) ? !!opts.dark : /min-width/.test(q) ? !!opts.wide : /pointer: coarse/.test(q) ? !!opts.coarse : false;
  Object.assign(win, {
    document: doc,
    console,
    JSON, Math, Object, Array, String, Number, RegExp, Promise, Error,
    Date: class extends Date { static now() { return env.now; } },
    CustomEvent: CustomEv,
    Event: Ev,
    innerHeight: 800,
    location: { pathname: '/', search: opts.search || '', hash: opts.hash || '', href: 'https://example.test/' + (opts.search || '') + (opts.hash || '') },
    history: { replaceState: (state, title, url) => { env.replaced = url; } },
    navigator: opts.clipboard === false ? {} : { clipboard: { writeText: t => { env.clip.push(t); return Promise.resolve(); } } },
    matchMedia: q => (env.media[q] = env.media[q] || { matches: media(q), _on: [], addEventListener(type, fn) { this._on.push(fn); } }),
    localStorage: {
      getItem: k => { if (opts.storageBlocked) throw new Error('storage is blocked'); return k in store ? store[k] : null; },
      setItem: (k, v) => { if (opts.storageBlocked || opts.storageFull) throw new Error('storage is blocked'); store[k] = String(v); },
      removeItem: k => { if (opts.storageBlocked) throw new Error('storage is blocked'); delete store[k]; }
    },
    setTimeout: (fn, ms) => { env.timers.push({ id: ++env.seq, at: env.now + (ms || 0), fn }); return env.seq; },
    clearTimeout: id => { env.timers = env.timers.filter(t => t.id !== id); }
  });
  if (opts.observer !== false) {
    win.IntersectionObserver = class {
      constructor(cb) { this.cb = cb; this.seen = []; env.observers.push(this); }
      observe(el) { this.seen.push(el); }
    };
  }
  if (opts.voice !== false) {
    win.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
    win.speechSynthesis = { speak: u => env.spoken.push(u), cancel: () => env.spoken.push('cancel') };
  }
  if (opts.viewport) win.visualViewport = Object.assign(new Target(), opts.viewport);
  // A media query that changes while the page is open (the visitor turns Reduce Motion on, or rotates the tablet).
  env.setMedia = (pattern, matches) => Object.keys(env.media).filter(q => pattern.test(q)).forEach(q => {
    env.media[q].matches = matches;
    env.media[q]._on.forEach(fn => fn({ matches }));
  });
  if (opts.vt !== false) doc.startViewTransition = fn => { env.transitions++; fn(); return {}; };
  // In a browser these work when called bare, as home.js calls addEventListener.
  ['addEventListener', 'removeEventListener', 'dispatchEvent'].forEach(k => { win[k] = Target.prototype[k].bind(win); });
  win.window = win.self = win.globalThis = win;
  const ctx = vm.createContext(win);
  const run = (code, name) => { try { vm.runInContext(code, ctx, { filename: name }); } catch (e) { env.errors.push(name + ': ' + e.message); } };
  const scripts = doc.querySelectorAll('script');
  // 404.html names its files from the root of the website; opts.root says which folder that root is.
  const local = src => opts.root && src.startsWith(opts.root[0]) ? path.join(opts.root[1], src.slice(opts.root[0].length)) : path.resolve(path.dirname(file), src);
  // Inline scripts run as the parser meets them; here that is the one in <head>.
  scripts.filter(s => !s.hasAttribute('src') && !s.hasAttribute('type')).forEach((s, i) => run(s.textContent, 'inline-' + i));
  env.afterHead = snapshotHead(env);
  if (opts.before) opts.before(env);
  scripts.filter(s => s.hasAttribute('src')).forEach(s => {
    const name = s.getAttribute('src').split('/').pop();
    if (!(opts.skip || []).includes(name)) run(fs.readFileSync(local(s.getAttribute('src')), 'utf8'), name);
  });
  doc.dispatchEvent(new Ev('DOMContentLoaded'));
  env.$ = s => doc.querySelector(s);
  env.$$ = s => doc.querySelectorAll(s);
  env.html = doc.documentElement;
  env.WK = win.WK;
  env.T = env.$('#wk-i18n') ? JSON.parse(env.$('#wk-i18n').textContent) : null;
  return env;
}
const flush = () => new Promise(r => setImmediate(r));
// Moves the clock, running every timer that falls due, in order, and letting promises settle between them.
async function advance(env, ms) {
  const until = env.now + ms;
  await flush();
  for (;;) {
    const due = env.timers.filter(t => t.at <= until).sort((a, b) => a.at - b.at || a.id - b.id)[0];
    if (!due) break;
    env.timers = env.timers.filter(t => t !== due);
    env.now = Math.max(env.now, due.at);
    due.fn();
    await flush();
  }
  env.now = until;
  await flush();
}
// A script that is on is a class on <html> (wk-s-<id>); its rule is in the style sheet. "styles" lists those classes,
// and holds a line for any <style> element, which nothing may add: the Content-Security-Policy allows no inline style.
const snapshotHead = env => ({
  theme: env.doc.documentElement.getAttribute('data-theme'),
  styles: env.doc.documentElement._classes().filter(c => /^wk-s-/.test(c)).concat(env.doc.querySelectorAll('style').map(() => 'a <style> element')).sort(),
  classes: env.doc.documentElement._classes().filter(c => !/^wk-s-/.test(c)).sort()
});
const applied = (env, id) => env.html.classList.contains('wk-s-' + id);
// html.motion is the setting under test, not a result, so comparisons leave it out.
const still = head => Object.assign({}, head, { classes: head.classes.filter(c => c !== 'motion') });

// The shared stylesheet the page links, wherever the page sits (a language folder is one level down).
const sheet = env => fs.readFileSync(path.resolve(path.dirname(env.file), env.$('link[rel="stylesheet"]').getAttribute('href')), 'utf8');

// What a visitor does
const click = (env, target) => {
  const el = typeof target === 'string' ? env.$(target) : target;
  if (!el) throw new Error('nothing to click: ' + target);
  if (el.hidden || el.closest('[hidden]')) throw new Error('clicked something hidden: ' + (typeof target === 'string' ? target : el.tag));
  el.click();
};
const choose = (env, sel) => {
  const r = env.$(sel);
  r.checked = true;
  r.dispatchEvent(new Ev('change'));
};
const type = async (env, text) => {
  env.$('#wk-input').value = text;
  env.$('#wk-form').dispatchEvent(new Ev('submit'));
  await flush();
};
const settle = env => advance(env, 20000);
const texts = els => els.map(e => e.textContent.replace(/\s+/g, ' ').trim());
const logRows = env => env.$('#wk-log').children.map(e => (e.getAttribute('data-ring') ? '[' + e.getAttribute('data-ring') + '] ' : '') + e._classes().join('.') + ': ' + e.textContent.replace(/\s+/g, ' ').trim());
const answers = env => texts(env.$$('#wk-log .msg:not(.me)'));
// The sentences of one answer as the bar joins them: by a space, except after a full-width full stop or question mark.
const glued = (...parts) => parts.join(' ').replace(/([。？]) /g, '$1');
// The first sentence of an answer: what the note above the bar shows of "Kept and turned on: …. It runs each time …".
const lead = text => text.split(/(?<=[.。])\s*(?=\S)/)[0];
// Everything a run can leave behind. The elapsed seconds in the status line are the one thing that differs
// between a run with motion and one without, so they are left out.
const snap = env => ({
  state: Object.assign(env.WK.state(), { live: env.WK.state().live.slice().sort() }),
  head: still(snapshotHead(env)),
  log: logRows(env),
  status: [env.$('#wk-status').getAttribute('data-ring'), env.$('#wk-status').hidden, env.$('#wk-status-text').textContent.replace(/[\d.]+ s$/, 'N s'), env.$('#wk-stop').hidden],
  ring: env.$('#wk-ring').getAttribute('data-ring'),
  note: [env.$('#wk-note').hidden, env.$('#wk-note-text').textContent],
  chips: texts(env.$$('#wk-chips .chip')),
  themeRadio: (env.$$('input[name="wk-theme"]').find(r => r.checked) || {}).value,
  sheets: [env.$('#wk-add').open, env.$('#wk-scripts').open],
  seals: env.$$('[data-did]').filter(e => !e.hidden).map(e => e.getAttribute('data-did')),
  audit: env.$('#wk-audit') ? texts(env.$('#wk-audit').children) : null,
  stored: env.$('#wk-audit-store') ? env.$('#wk-audit-store').textContent : null,
  storage: Object.assign({}, env.opts.storage)
});

// ---------------------------------------------------------------------------------------------------------
// The tests
// ---------------------------------------------------------------------------------------------------------
const home = path.resolve(process.argv[2] || 'index.html');
if (!fs.existsSync(home)) {
  console.error('usage: node scripts/site/domtest.js /path/to/out/index.html');
  process.exit(2);
}
const dir = path.dirname(home);
const pageOf = name => path.join(dir, name, 'index.html');
// The root of the built website. English is served there; another language is one folder down and loads the same
// style sheets and scripts from the root, where 404.html, sitemap.xml and assets/ also are.
const site = path.resolve(dir, path.dirname((fs.readFileSync(home, 'utf8').match(/<link rel="stylesheet" href="([^"]*styles\.css)"/) || [0, 'styles.css'])[1]));
const below = path.relative(site, dir).split(path.sep).join('/');  // '' for English, the language's folder otherwise
// The words three checks look for in the page's own sentences, by the page's language (the <html lang>): that the bar
// is a demo, that no AI is called, and that the bar works on this page. They used to be English words on every page.
// A language that is built but has no line here fails those checks; it does not pass unread.
const SAYS = {
  en: { demo: /demo/i, noAI: /no AI/i, works: /works on this page/ },
  'zh-Hans': { demo: /演示/, noAI: /不调用 ?(任何 ?)?AI/, works: /输入栏真的能用/ },
  'zh-Hant': { demo: /示範/, noAI: /(不會|沒有)呼叫(任何)? ?AI/, works: /這一列真的能用/ },
};
const NEVER = /[^\s\S]/;
const saysIn = env => SAYS[env.html.getAttribute('lang')] || { demo: NEVER, noAI: NEVER, works: NEVER };
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
let checks = 0;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const ok = (cond, what) => { checks++; if (!cond) throw new Error(what); };
const eq = (a, b, what) => { checks++; if (!same(a, b)) throw new Error(what + '\n      got  ' + JSON.stringify(a) + '\n      want ' + JSON.stringify(b)); };
const KEY = 'wukongmind.site';
const stored = env => env.opts.storage[KEY] ? JSON.parse(env.opts.storage[KEY]) : null;
// One line of the "On this page, so far" list, as the page's own templates word it.
// The list belongs to whichever page explains the demo; the bar's scenarios check it only where the page has it.
const row = (env, text, n, result) => {
  const list = env.$('#wk-audit');
  const vals = { text, n, result: list.getAttribute('data-' + result) };
  // One pass, and a function as the replacement: a sentence such as “$&” or “{n}” is shown as typed (finding N1).
  return list.getAttribute(n > 1 ? 'data-row' : 'data-row' + n).replace(/\{(text|n|result)\}/g, (_, k) => vals[k]);
};
// What the list must show at seven points of the bar's scenarios (ten checks). A scenario calls audit(env, point):
// it checks only where the page has the list, which the home page no longer does (the list moved to /developers/#site).
// So that these checks cannot pass by never running, the Developers scenario at the end of this file walks the same
// seven points on the page that has the list, and fails unless every one of them was checked there.
const AUDIT = {
  dark: env => {
    eq(snap(env).audit, [row(env, env.T.say.dark, 2, 'done')], 'the audit list');
    eq(snap(env).stored, env.$('#wk-audit-store').getAttribute('data-none'), 'the audit says nothing is stored');
  },
  stopped: env => eq(snap(env).audit, [row(env, env.T.say.long, 2, 'stopped')], 'the audit list'),
  kept: env => {
    eq(snap(env).audit.pop(), row(env, env.T.say.keep, 1, 'kept'), 'the audit list');
    eq(snap(env).stored, env.$('#wk-audit-store').getAttribute('data-both'), 'the audit says what is stored');
  },
  reset: env => {
    eq(snap(env).audit, [env.$('#wk-audit').getAttribute('data-none')], 'the audit list is empty');
    eq(snap(env).stored, env.$('#wk-audit-store').getAttribute('data-none'), 'the audit says nothing is stored');
  },
  theme: env => eq(snap(env).stored, env.$('#wk-audit-store').getAttribute('data-theme'), 'the audit names the theme choice'),
  unknown: (env, text) => eq(snap(env).audit, [row(env, text, 0, 'done')], 'the audit list'),
  // A run that an error ended is not listed as finished, and not as kept though the sentence asked for that.
  failed: (env, text) => eq(snap(env).audit.pop(), row(env, text, 2, 'failed'), 'the audit list says the run failed, at its second step')
};
const audited = new Set();
const audit = (env, point, text) => {
  if (!env.$('#wk-audit')) return;
  AUDIT[point](env, text);
  audited.add(point);
};
// Every sentence the page itself offers: the hero chips, the newsletter box, the request list, the slow run.
const offered = () => {
  const env = load(home);
  return [...new Set(env.$$('main [data-ask]').map(b => b.getAttribute('data-ask')))];
};

test('the page starts clean: scripts run without an error, nothing is stored, nothing is open', async () => {
  for (const motion of [true, false]) {
    const env = load(home, { motion });
    eq(env.errors, [], 'script errors');
    ok(!env.WK.err, 'no error was caught while starting: ' + env.WK.err);
    ok(env.html.classList.contains('js'), 'html.js is set');
    eq(env.html.classList.contains('motion'), motion, 'html.motion follows the reduced-motion setting');
    ok(env.WK.ok, 'site.js reports that it started');
    ok(env.$('#wk-panel').hidden, 'the panel starts closed');
    eq(env.opts.storage, {}, 'nothing is stored by loading the page');
    eq(env.$('#wk-ring').getAttribute('data-ring'), 'idle', 'the bar ring is idle');
    eq(env.html.getAttribute('data-theme'), null, 'no theme is forced');
    eq(env.timers.length, 0, 'no timer is left running on a page nobody touched');
  }
});

test('every request the page offers is understood, and ends the same with motion and without', async () => {
  const list = offered();
  ok(list.length >= 10, 'the page offers at least ten sentences, found ' + list.length);
  for (const text of list) {
    const ends = [];
    for (const o of [{ motion: true }, { motion: false }, { motion: true, vt: false, waapi: false }]) {
      const env = load(home, o);
      const btn = env.$$('main [data-ask]').find(b => b.getAttribute('data-ask') === text);
      click(env, btn);
      await settle(env);
      eq([env.errors, env.WK.err], [[], undefined], 'script errors for "' + text + '"');
      // A request started from the page runs in the bar; the panel opens only for an answer that has to be read.
      eq(!env.$('#wk-panel').hidden, /^(sum|read|faq|unknown)/.test(env.WK.read(text)), '"' + text + '" opens the panel only when its answer has to be read');
      eq(logRows(env)[0], 'msg.me: ' + text, 'the sentence is the first line of the conversation');
      ok(!answers(env).includes(env.T.a.unknown), '"' + text + '" is understood');
      ok(answers(env).length >= 1 || env.$('#wk-log .card') || env.$('#wk-add').open, '"' + text + '" gets an answer or a question');
      ok(!env.WK.state().running || env.$('#wk-add').open, '"' + text + '" comes to an end');
      eq(env.opts.storage, {}, '"' + text + '" stores nothing by itself');
      ends.push(snap(env));
    }
    eq(ends[1], ends[0], 'end state without motion differs for "' + text + '"');
    eq(ends[2], ends[0], 'end state without View Transitions and Web Animations differs for "' + text + '"');
  }
});

test('the chips in the panel are requests too, each understood, each the same with and without motion', async () => {
  const env0 = load(home);
  for (const id of Object.keys(env0.T.say)) {
    const ends = [];
    for (const motion of [true, false]) {
      const env = load(home, { motion });
      click(env, '#wk-ask');
      if (id === 'keep' || id === 'undo' || id === 'normal') { await type(env, id === 'normal' ? env.T.say.bigger : env.T.say.dark); await settle(env); }
      await type(env, env.T.say[id]);
      await settle(env);
      ok(!answers(env).includes(env.T.a.unknown), 'chip sentence "' + env.T.say[id] + '" is understood');
      ends.push(snap(env));
    }
    eq(ends[1], ends[0], 'chip "' + id + '" ends differently without motion');
  }
});

test('"Make it dark": steps are listed, the page turns dark, nothing is kept', async () => {
  const env = load(home);
  const length = env.$('main').textContent.replace(/\s+/g, ' ').trim().length.toLocaleString('en');
  click(env, env.$$('.say-chips .chip')[0]);
  await advance(env, 100);
  eq(env.$('#wk-status').getAttribute('data-ring'), 'working', 'the status ring is working during the run');
  ok(env.$('#wk-panel').hidden, 'a request started from the page leaves the panel closed');
  ok(!env.$('#wk-note').hidden && !env.$('#wk-note [data-wk="stop"]').hidden, 'Stop is on screen during the run, above the bar');
  eq(env.$('#wk-ask').textContent, env.T.doing.read, 'the bar names the step that is running');
  eq(env.html.getAttribute('data-theme'), null, 'the page has not changed before its step finished');
  await settle(env);
  eq(env.html.getAttribute('data-theme'), 'dark', 'the page is dark');
  eq(logRows(env), ['msg.me: ' + env.T.say.dark, '[done] tool: ' + env.T.tool.read + env.T.d.read.replace('{n}', length), '[done] tool: ' + env.T.tool.style + env.T.d.style.replace('{name}', env.T.sc.dark), 'msg: ' + glued(env.T.a.dark, env.T.a.tail)], 'the conversation');
  eq(env.$('#wk-status').getAttribute('data-ring'), 'done', 'the status ring is done');
  eq(env.$('#wk-status-text').textContent, env.T.st.done_n.replace('{n}', 2).replace('{s}', '0.9'), 'the status line counts two steps in 0.9 s');
  ok(env.$('#wk-stop').hidden, 'Stop leaves when the run is over');
  eq(env.opts.storage, {}, 'nothing is stored');
  eq(env.WK.state().live, ['dark'], 'the change is live, not kept');
  ok(!env.$('#wk-note').hidden, 'the bar shows the result');
  eq(env.$('#wk-note-text').textContent, env.T.a.dark, 'the result line');
  eq(env.$$('#wk-note button').filter(b => !b.hidden).map(b => b.getAttribute('data-wk')), ['steps', 'undo', 'keep'], 'with ways to see the steps, undo and keep');
  eq(env.$('#wk-ask').getAttribute('aria-label'), null, 'the bar has its own label again');
  click(env, '#wk-note [data-wk="steps"]');
  ok(!env.$('#wk-panel').hidden, '"See steps" opens the panel');
  eq(env.$('#wk-note-text').textContent, env.T.st.note_1, 'and the note goes back to counting what is not kept');
  eq(env.$$('input[name="wk-theme"]').find(r => r.checked).value, 'dark', 'the footer theme control shows dark');
  eq(snap(env).seals, ['1', '2', '3'], 'three "You did this here" seals');
  audit(env, 'dark');
  // The same request again changes nothing and says so.
  await type(env, env.T.say.dark);
  await settle(env);
  eq(answers(env).pop(), env.T.a.already, 'asking twice');
  // A reload forgets it.
  const again = load(home, { storage: env.opts.storage });
  eq(again.html.getAttribute('data-theme'), null, 'a reload undoes a change that was not kept');
});

test('one ring turns at a time', async () => {
  const env = load(home);
  click(env, env.$$('.say-chips .chip')[0]);
  for (let i = 0; i < 12; i++) {
    await advance(env, 100);
    const turning = env.$$('[data-ring="working"]').filter(e => !e.hasAttribute('data-still') && !e.closest('[hidden]'))
      .filter(e => !(e.closest('.dock') && env.html.classList.contains('wk-open')));
    ok(turning.length <= 1, 'more than one ring turns at ' + (i + 1) * 100 + ' ms: ' + turning.map(e => e.id || e.tag));
  }
  ok(env.$$('#wk-log .tool').every(r => r.hasAttribute('data-still')), 'step rows carry still rings');
});

test('Stop in the middle of a run: the step is marked stopped and nothing else runs', async () => {
  for (const motion of [true, false]) {
    const env = load(home, { motion });
    click(env, '.stop-demo [data-ask]');
    await advance(env, 2000);
    eq(env.$$('#wk-log .tool').length, 3, 'two steps done and a third running after two seconds (the slow run waits in real time even with reduced motion)');
    ok(!env.$('#wk-note [data-wk="stop"]').hidden, 'Stop is on screen');
    click(env, '#wk-note [data-wk="stop"]');
    await flush();
    const rows = logRows(env);
    eq(rows[rows.length - 1], 'msg: ' + env.T.a.stopped, 'the answer says it stopped');
    eq(rows[rows.length - 2], '[off] tool: ' + env.T.doing.read + env.T.d.stopped, 'the running step is marked stopped');
    await settle(env);
    eq(logRows(env), rows, 'nothing else ran after Stop');
    ok(!env.WK.state().running, 'the run is over');
    ok(env.$('#wk-stop').hidden, 'Stop leaves');
    eq(env.$('#wk-status-text').textContent, env.T.st.stopped, 'the status line says Stopped');
    ok(!env.$('[data-did="stop"]').hidden, 'the "You stopped it here" seal shows');
    audit(env, 'stopped');
    eq(env.opts.storage, {}, 'nothing is stored');
    // And the bar still works afterwards.
    await type(env, env.T.say.dark);
    await settle(env);
    eq(env.html.getAttribute('data-theme'), 'dark', 'a request after Stop runs');
  }
});

test('the slow run, left alone, reads all eight parts and changes nothing', async () => {
  const env = load(home);
  const before = snapshotHead(env);
  click(env, '.stop-demo [data-ask]');
  await settle(env);
  eq(env.$$('#wk-log .tool').length, 8, 'eight steps');
  eq(answers(env), [env.T.a.long.replace('{n}', 8)], 'the answer');
  eq(Object.assign(snapshotHead(env), { classes: 0 }), Object.assign(before, { classes: 0 }), 'the page is unchanged');
});

test('a second request while one runs is ignored, not queued', async () => {
  const env = load(home);
  click(env, '.stop-demo [data-ask]');
  await advance(env, 1000);
  await type(env, env.T.say.dark);
  click(env, env.$$('.say-chips .chip')[1]);
  await settle(env);
  eq(env.$$('#wk-log .me').length, 1, 'one request in the conversation');
  eq(env.html.getAttribute('data-theme'), null, 'the second request did not run');
});

test('"Keep it that way" shows the script; "Add and turn on" keeps it across a reload', async () => {
  const env = load(home);
  click(env, env.$$('.say-chips .chip')[0]);
  await settle(env);
  click(env, '#wk-note [data-wk="keep"]');
  await settle(env);
  ok(env.$('#wk-add').open, 'the Add script sheet is open');
  eq(env.$('#wk-ring').getAttribute('data-ring'), 'asking', 'the ring shows that the Agent waits');
  eq(env.$('#wk-status-text').textContent, env.T.st.asking, 'the status line says it waits');
  eq(env.$('#wk-add-name').textContent, env.T.sc.dark, 'the sheet names the script');
  ok(env.$('#wk-add-code').textContent.includes('document.documentElement.dataset.theme = "dark";'), 'the sheet shows the code');
  eq(env.$('#wk-add-lines').textContent, env.T.list.lines.replace('{n}', env.$('#wk-add-code').textContent.split('\n').length), 'the line count is the code\'s own');
  eq(env.opts.storage, {}, 'nothing is stored while the sheet is open');
  ok(logRows(env).pop().startsWith('[working] tool: ' + env.T.doing.save), 'the save step waits');
  click(env, '#wk-add [data-wk="add-on"]');
  await settle(env);
  ok(!env.$('#wk-add').open, 'the sheet closes');
  eq(stored(env), { t: 'dark', k: { dark: 1 } }, 'the stored value is the theme and the script id, no code');
  eq(answers(env).pop(), env.T.a.kept_on.replace('{name}', env.T.sc.dark), 'the answer');
  eq(env.WK.state().live, [], 'nothing is left unkept');
  eq([env.$('#wk-note').hidden, env.$('#wk-note-text').textContent], [false, lead(env.T.a.kept_on.replace('{name}', env.T.sc.dark))], '"not kept" becomes "kept" above the bar, in one short line');
  ok(env.$('#wk-note-text').textContent.includes(env.T.sc.dark) && env.$('#wk-note-text').textContent.length < env.T.a.kept_on.length, 'the line names the script and is shorter than the whole answer');
  eq(env.$$('#wk-note button').filter(b => !b.hidden).map(b => b.getAttribute('data-wk')), ['steps'], 'with nothing left to keep or undo');
  eq(snap(env).seals, ['1', '2', '3', '4'], 'all four seals');
  audit(env, 'kept');
  ok(!answers(env).includes(env.T.a.cancelled), 'closing the sheet after adding does not also cancel');
  // Reload: the head script applies it before anything else runs.
  for (const skip of [[], ['site.js', 'home.js']]) {
    const again = load(home, { storage: env.opts.storage, skip });
    eq(again.afterHead.theme, 'dark', 'after a reload the head script alone makes the page dark');
  }
  const again = load(home, { storage: env.opts.storage });
  eq(again.$$('input[name="wk-theme"]').find(r => r.checked).value, 'dark', 'the theme control shows dark after the reload');
  click(again, '.foot-btns [data-wk="scripts"]');
  eq(texts(again.$$('#wk-list .sitem-n')), [again.T.sc.dark], 'the Scripts list shows it');
  eq(again.$('#wk-list .switch').getAttribute('aria-checked'), 'true', 'and shows it on');
  eq(again.opts.storage, env.opts.storage, 'a reload does not change what is stored');
});

test('"Add, keep off" stores the script switched off and takes the change away', async () => {
  const env = load(home, { motion: false });
  click(env, '#ask-easier-to-read [data-ask]');
  await settle(env);
  ok(applied(env, 'bigger'), 'the larger text is applied');
  await type(env, env.T.say.keep);
  await settle(env);
  ok(env.$('#wk-add-code').textContent.includes('document.documentElement.classList.add("wk-s-bigger");'), 'the sheet shows what the script does: it puts its class on the page');
  ok(/html\.wk-s-bigger\s*\{\s*font-size:\s*118\.75%/.test(sheet(env)), 'and the style sheet has the rule that class switches on');
  click(env, '#wk-add [data-wk="add-off"]');
  await settle(env);
  eq(stored(env), { t: 'auto', k: { bigger: 0 } }, 'stored, off');
  ok(!applied(env, 'bigger'), 'the change is no longer applied');
  eq(answers(env).pop(), env.T.a.kept_off.replace('{name}', env.T.sc.bigger), 'the answer');
  const again = load(home, { storage: env.opts.storage });
  eq(again.afterHead.styles, [], 'a script that is off is not applied on reload');
  click(again, '.foot-btns [data-wk="scripts"]');
  eq(again.$('#wk-list .switch').getAttribute('aria-checked'), 'false', 'the list shows it off');
  click(again, '#wk-list .switch');
  ok(applied(again, 'bigger'), 'switching it on applies it');
  eq(stored(again), { t: 'auto', k: { bigger: 1 } }, 'and stores it on');
  eq(again.$('#wk-list .switch').getAttribute('aria-checked'), 'true', 'the switch shows on');
  const third = load(home, { storage: again.opts.storage });
  eq(third.afterHead.styles, ['wk-s-bigger'], 'now the head script applies it on reload');
});

test('"Add, keep off" for a theme: listed, off, and the page goes back to the system theme', async () => {
  const env = load(home);
  click(env, '#ask-always-dark [data-ask]');
  await settle(env);
  click(env, '#wk-add [data-wk="add-off"]');
  await settle(env);
  eq(stored(env), { t: 'auto', k: { dark: 1 } }, 'the script is stored, the theme choice is not');
  eq(env.html.getAttribute('data-theme'), null, 'the page is back on the system theme');
  click(env, '.foot-btns [data-wk="scripts"]');
  eq(env.$('#wk-list .switch').getAttribute('aria-checked'), 'false', 'the list shows it off');
  eq(load(home, { storage: env.opts.storage }).afterHead.theme, null, 'and a reload does not apply it');
});

test('with reduced motion a request finishes without waiting; with motion each step takes its time', async () => {
  const calm = load(home, { motion: false });
  click(calm, calm.$$('.say-chips .chip')[0]);
  await advance(calm, 0);
  eq([calm.html.getAttribute('data-theme'), calm.WK.state().running, calm.$$('#wk-log .tool').length], ['dark', false, 2], 'reduced motion: done at once');
  const moving = load(home, { motion: true });
  click(moving, moving.$$('.say-chips .chip')[0]);
  await advance(moving, 400);
  eq([moving.html.getAttribute('data-theme'), moving.WK.state().running, moving.$$('#wk-log .tool').length], [null, true, 1], 'motion: the first step is still running at 400 ms');
  await advance(moving, 100);
  eq(moving.$$('#wk-log .tool').length, 2, 'motion: the second step starts at 450 ms');
  await advance(moving, 450);
  eq([moving.html.getAttribute('data-theme'), moving.WK.state().running], ['dark', false], 'motion: done at 900 ms');
  eq(moving.animations.filter(a => a.el.classList.contains('fly')).length, 1, 'motion: the sentence travels to the bar once');
  eq(moving.animations.filter(a => !a.el.classList.contains('fly')).map(a => [a.el.id, a.o.duration]), [['wk-ask', 120], ['wk-ask', 120]], 'motion: the bar\'s label fades in once for each of the two steps, and nothing else moves');
  eq(calm.animations.length, 0, 'reduced motion: nothing travels');
});

test('Cancel on the sheet, the sheet\'s own close (Escape) and no <dialog> support all keep nothing', async () => {
  for (const how of ['button', 'escape', 'nodialog']) {
    const env = load(home, { dialog: how !== 'nodialog' });
    click(env, '#ask-remove-distractions [data-ask]');
    await settle(env);
    ok(applied(env, 'focus'), 'the clutter is hidden');
    await type(env, env.T.say.keep);
    await settle(env);
    ok(env.$('#wk-add').open, 'the sheet is open (' + how + ')');
    if (how === 'escape') env.$('#wk-add').close();
    else click(env, '#wk-add [data-wk="dismiss"]');
    await settle(env);
    ok(!env.$('#wk-add').open, 'the sheet is closed (' + how + ')');
    eq(env.opts.storage, {}, 'nothing is stored (' + how + ')');
    eq(answers(env).filter(a => a === env.T.a.cancelled).length, 1, 'it says "Not kept" once (' + how + ')');
    ok(logRows(env).some(r => r === '[off] tool: ' + env.T.doing.save + env.T.d.unsaved), 'the save step is marked not saved (' + how + ')');
    ok(applied(env, 'focus'), 'the change itself stays until reload (' + how + ')');
    ok(!env.WK.state().running, 'the run is over (' + how + ')');
    eq(env.$('#wk-ring').getAttribute('data-ring'), 'idle', 'the ring is back to idle (' + how + ')');
    // Keeping still works after a cancel.
    await type(env, env.T.say.keep);
    await settle(env);
    click(env, '#wk-add [data-wk="add-on"]');
    await settle(env);
    eq(stored(env), { t: 'auto', k: { focus: 1 } }, 'keeping after a cancel works (' + how + ')');
  }
});

test('"Keep it that way" with nothing to keep says so and opens no sheet', async () => {
  const env = load(home);
  click(env, '#ask-keep-it [data-ask]');
  await settle(env);
  eq(answers(env), [env.T.a.nokeep.replace('{say}', env.T.say.dark)], 'the answer names a request that will change something');
  ok(!env.$('#wk-add').open, 'no sheet');
});

test('"Always make this site dark" changes the page, then asks before keeping', async () => {
  const env = load(home);
  click(env, '#ask-always-dark [data-ask]');
  await settle(env);
  eq(env.html.getAttribute('data-theme'), 'dark', 'dark');
  ok(env.$('#wk-add').open, 'the sheet is open');
  eq(env.opts.storage, {}, 'nothing stored before the answer');
});

test('"Make it dark and hide the sidebar": two changes, three steps', async () => {
  const env = load(home);
  click(env, '#ask-dark-and-sidebar [data-ask]');
  await settle(env);
  eq(env.$$('#wk-log .tool').length, 3, 'three steps');
  eq(env.WK.state().live, ['dark', 'focus'], 'two changes');
  eq(env.$('#wk-note-text').textContent, glued(env.T.a.dark, env.T.a.focus.replace('{n}', 2)), 'the bar says what happened');
  click(env, '#wk-note [data-wk="steps"]');
  eq(env.$('#wk-note-text').textContent, env.T.st.note_n.replace('{n}', 2), 'the note counts two');
  // Keep takes them one at a time, first the first.
  await type(env, env.T.say.keep);
  await settle(env);
  eq(env.$('#wk-add-name').textContent, env.T.sc.dark, 'the sheet offers the first change');
});

test('the Scripts list: switch off, switch on, Delete', async () => {
  const storage = { [KEY]: JSON.stringify({ t: 'dark', k: { dark: 1, focus: 1, bigger: 0 } }) };
  const env = load(home, { storage });
  eq(env.afterHead, { theme: 'dark', styles: ['wk-s-focus'], classes: ['js', 'motion'] }, 'what the head script applied');
  click(env, '.foot-btns [data-wk="scripts"]');
  ok(env.$('#wk-scripts').open, 'the list sheet opens');
  eq(texts(env.$$('#wk-list .sitem-n')), [env.T.sc.dark, env.T.sc.bigger, env.T.sc.focus], 'three scripts, in the one order the website lists them');
  ok(env.$('#wk-list-empty').hidden, 'the empty line is hidden');
  const sw = () => env.$$('#wk-list .switch');
  eq(sw().map(b => b.getAttribute('aria-checked')), ['true', 'false', 'true'], 'their switches');
  click(env, sw()[0]);
  eq(env.html.getAttribute('data-theme'), null, 'switching the dark script off returns the page to the system theme');
  eq(stored(env), { t: 'auto', k: { dark: 1, bigger: 0, focus: 1 } }, 'stored');
  eq(env.$$('input[name="wk-theme"]').find(r => r.checked).value, 'auto', 'the theme control agrees');
  click(env, sw()[0]);
  eq(env.html.getAttribute('data-theme'), 'dark', 'and on again');
  click(env, sw()[2]);
  ok(!applied(env, 'focus'), 'switching the focus script off shows the clutter again');
  click(env, env.$$('#wk-list [data-wk="delete"]')[2]);
  eq(texts(env.$$('#wk-list .sitem-n')), [env.T.sc.dark, env.T.sc.bigger], 'Delete removes the row');
  click(env, env.$$('#wk-list [data-wk="delete"]')[0]);
  eq(env.html.getAttribute('data-theme'), null, 'deleting the dark script ends the dark theme');
  click(env, env.$$('#wk-list [data-wk="delete"]')[0]);
  ok(!env.$('#wk-list-empty').hidden, 'the empty line shows');
  eq(env.opts.storage, {}, 'with nothing kept and the theme on auto, the storage key is removed');
  click(env, '#wk-scripts [data-wk="dismiss"]');
  ok(!env.$('#wk-scripts').open, 'Done closes the sheet');
});

test('"Reset this page" puts everything back and clears the storage', async () => {
  const env = load(home, { storage: { [KEY]: JSON.stringify({ t: 'dark', k: { dark: 1, bigger: 1 } }) } });
  click(env, '#ask-remove-distractions [data-ask]');
  await settle(env);
  click(env, '.foot-btns [data-wk="reset"]');
  await settle(env);
  eq(env.opts.storage, {}, 'storage is empty');
  eq(snapshotHead(env), { theme: null, styles: [], classes: env.html._classes().slice().sort() }, 'no theme, no script (and so no script class among the classes)');
  eq(env.$('#wk-log').children.length, 0, 'the conversation is empty');
  ok(!env.$('#wk-empty').hidden, 'the empty state is back');
  eq([env.$('#wk-note').hidden, env.$('#wk-hint').hidden, env.$('#wk-note-text').textContent], [false, false, env.$('#wk-note').getAttribute('data-hint')], 'the note is the first-visit hint again');
  eq(snap(env).seals, [], 'the seals are gone');
  audit(env, 'reset');
  eq(env.$$('input[name="wk-theme"]').find(r => r.checked).value, 'auto', 'the theme control is on auto');
  // Reset during a run and during a question.
  for (const sentence of [env.T.say.long, env.$('#ask-always-dark [data-ask]').getAttribute('data-ask')]) {
    const e2 = load(home);
    click(e2, '#wk-ask');
    await type(e2, sentence);
    await advance(e2, 1500);
    click(e2, '.foot-btns [data-wk="reset"]');
    await settle(e2);
    eq([e2.opts.storage, e2.WK.state().running, e2.$('#wk-add').open, e2.$('#wk-log').children.length, e2.html.getAttribute('data-theme')], [{}, false, false, 0, null], 'Reset in the middle of "' + sentence + '"');
    await type(e2, e2.T.say.dark);
    await settle(e2);
    eq(e2.html.getAttribute('data-theme'), 'dark', 'the bar works after that reset');
  }
});

test('?reset in the address clears what was kept before anything is applied', async () => {
  const storage = { [KEY]: JSON.stringify({ t: 'dark', k: { dark: 1, focus: 1 } }) };
  const env = load(home, { storage, search: '?reset' });
  eq(env.afterHead, { theme: null, styles: [], classes: ['js', 'motion'] }, 'nothing applied');
  eq(storage, {}, 'storage cleared');
});

test('the theme control: one source of truth with the requests and the Scripts list', async () => {
  const env = load(home, { dark: false });
  choose(env, '#wk-theme-dark');
  eq(env.html.getAttribute('data-theme'), 'dark', 'choosing Dark makes the page dark');
  eq(stored(env), { t: 'dark', k: {} }, 'the choice is stored as a theme, not as a script');
  audit(env, 'theme');
  eq(texts(env.$$('#wk-chips .chip')).includes(env.T.say.light), true, 'the panel now offers "Make it light"');
  // A request on top of the choice is a live change; the control follows it; nothing new is stored.
  click(env, '#wk-ask');
  await type(env, env.T.say.light);
  await settle(env);
  eq(env.html.getAttribute('data-theme'), 'light', 'the request wins for this visit');
  eq(env.$$('input[name="wk-theme"]').find(r => r.checked).value, 'light', 'the control shows what the page shows');
  eq(stored(env), { t: 'dark', k: {} }, 'the stored choice is untouched');
  // Choosing in the control ends the live change.
  choose(env, '#wk-theme-auto');
  eq([env.html.getAttribute('data-theme'), env.WK.state().live, env.opts.storage], [null, [], {}], 'Auto: no theme, no live change, nothing stored');
  // With a dark system theme, "Make it dark" is already true and "Make it light" is offered.
  const dark = load(home, { dark: true });
  click(dark, '#wk-ask');
  ok(texts(dark.$$('#wk-chips .chip')).includes(dark.T.say.light), 'on a dark system the chip offers light');
  await type(dark, dark.T.say.dark);
  await settle(dark);
  eq(answers(dark), [dark.T.a.already_auto.replace('{other}', dark.T.say.light)], 'dark on a dark system is already so, and the answer offers what will change something');
  const again = load(home, { storage: { [KEY]: JSON.stringify({ t: 'light', k: {} }) }, dark: true });
  eq(again.afterHead.theme, 'light', 'a stored Light choice is applied before first paint on a dark system');
  eq(again.$$('input[name="wk-theme"]').find(r => r.checked).value, 'light', 'and the control shows it');
});

test('the hero\'s theme chip always offers the theme the page does not have', async () => {
  const light = load(home, { dark: false });
  const chip = env => env.$('.say-chips [data-flip]');
  eq([chip(light).textContent, chip(light).getAttribute('data-ask')], [light.T.say.dark, light.T.say.dark], 'light page: it offers dark');
  click(light, chip(light));
  await settle(light);
  eq([light.html.getAttribute('data-theme'), chip(light).textContent], ['dark', light.T.say.light], 'after the change it offers light');
  click(light, chip(light));
  await settle(light);
  eq([light.html.getAttribute('data-theme'), chip(light).textContent, light.WK.state().live], ['light', light.T.say.dark, ['light']], 'and back');
  const dark = load(home, { dark: true });
  eq(chip(dark).textContent, dark.T.say.light, 'dark system: it offers light from the start');
  click(dark, chip(dark));
  await settle(dark);
  eq(dark.html.getAttribute('data-theme'), 'light', 'and the first press changes the page');
  ok(!answers(dark).includes(dark.T.a.already), 'a visitor on a dark system is never told "already"');
});

test('"Undo that" puts back what was not kept, and only that', async () => {
  const env = load(home, { storage: { [KEY]: JSON.stringify({ t: 'auto', k: { bigger: 1 } }) } });
  click(env, '#ask-dark-and-sidebar [data-ask]');
  await settle(env);
  click(env, '#wk-note [data-wk="undo"]');
  await settle(env);
  eq([env.html.getAttribute('data-theme'), applied(env, 'focus'), applied(env, 'bigger')], [null, false, true], 'live changes gone, the kept script stays');
  eq(answers(env).pop(), env.T.a.undone, 'the answer');
  await type(env, env.T.say.undo);
  await settle(env);
  eq(answers(env).pop(), env.T.a.noundo, 'nothing left to undo');
});

test('"Summarize this page" is made of the page\'s own headings, each linked to a section that exists', async () => {
  const env = load(home);
  click(env, env.$$('.say-chips .chip')[2]);
  await settle(env);
  const links = env.$$('#wk-log .card a');
  ok(links.length >= 4 && links.length <= 6, 'four to six points, got ' + links.length);
  links.forEach(a => {
    const sec = env.$(a.getAttribute('href'));
    ok(sec, 'the link ' + a.getAttribute('href') + ' has a target');
    eq(a.textContent, env.$(a.getAttribute('href') + ' h2').textContent.trim(), 'the point is that section\'s heading');
  });
  eq(env.$('#wk-log .card-n').textContent, env.T.a.sum_n, 'the card says no AI was called');
  eq(env.WK.state().live, [], 'nothing on the page changed');
});

test('"Read it to me" uses the browser voice, can be silenced, and says so when there is none', async () => {
  const env = load(home);
  click(env, '#ask-read-it [data-ask]');
  await settle(env);
  const said = env.spoken.filter(u => u !== 'cancel' && u.text);
  eq(said.length, 1, 'one utterance');
  ok(said[0].text.startsWith(env.$('main h1').textContent.replace(/\s+/g, ' ').trim().slice(0, 12)), 'it starts with the page\'s headline');
  eq(said[0].lang, env.html.getAttribute('lang'), 'in the page\'s language');
  const before = env.spoken.length;
  click(env, '#wk-log [data-wk="quiet"]');
  eq(env.spoken.length, before + 1, '"Stop reading" cancels the voice');
  const mute = load(home, { voice: false });
  click(mute, '#ask-read-it [data-ask]');
  await settle(mute);
  eq(answers(mute), [mute.T.a.novoice], 'without a voice it says so');
});

test('free text that matches nothing gets the honest fallback and changes nothing', async () => {
  for (const text of ['Book me a flight to Chengdu', 'translate this page into French', '???']) {
    const env = load(home, { motion: false });
    click(env, '#wk-ask');
    ok(env.doc.activeElement === env.$('#wk-input'), 'opening the bar puts the cursor in the field');
    await type(env, text);
    await settle(env);
    eq(logRows(env), ['msg.me: ' + text, 'msg: ' + env.T.a.unknown], 'the conversation for "' + text + '"');
    const says = saysIn(env);
    ok(says.demo.test(env.T.a.unknown) && says.noAI.test(env.T.a.unknown) && says.demo.test(env.$('.panel-h .seal.gold').textContent) && says.noAI.test(env.$('.panel-h .seal.gold').textContent), 'the fallback and the seal both say: a demo, no AI');
    eq([env.WK.state().live, env.opts.storage, env.$$('#wk-log .tool').length], [[], {}, 0], 'no change, no storage, no step');
    eq(env.$('#wk-input').value, '', 'the field is emptied');
    audit(env, 'unknown', text);
  }
  const env = load(home);
  click(env, '#wk-ask');
  await type(env, '   ');
  eq(env.$('#wk-log').children.length, 0, 'an empty sentence is not sent');
});

test('free text in other words reaches the same requests', async () => {
  // The sentences below are English; another language's page is tested with its own chips and requests.
  if (!/^en/.test(load(home).html.getAttribute('lang'))) return;
  const cases = { 'can you turn on night mode': 'dark', 'the text is too small': 'bigger', 'get rid of the newsletter': 'focus', 'tl;dr': 'sum', 'switch to a bright page please': 'light' };
  for (const text of Object.keys(cases)) {
    const env = load(home, { motion: false, dark: cases[text] === 'light' });
    click(env, '#wk-ask');
    await type(env, text);
    await settle(env);
    if (cases[text] === 'sum') ok(env.$('#wk-log .card'), '"' + text + '" gives the summary card');
    else eq(env.WK.state().live, [cases[text]], '"' + text + '"');
  }
});

test('a link to one request fills the bar and sends nothing', async () => {
  for (const motion of [true, false]) {
    const env = load(home, { motion, hash: '#ask-make-it-dark' });
    const sentence = env.$('#ask-make-it-dark [data-ask]').getAttribute('data-ask');
    eq(env.$('#wk-input').value, sentence, 'the sentence is in the field');
    eq(env.$('#wk-ask').textContent, sentence, 'and shows in the bar');
    eq([env.$('#wk-panel').hidden, env.$('#wk-log').children.length, env.html.getAttribute('data-theme'), env.timers.length], [true, 0, null, 0], 'nothing ran');
    click(env, '#wk-ask');
    click(env, '#wk-send');
    await settle(env);
    eq(env.html.getAttribute('data-theme'), 'dark', 'sending it runs it');
    ok(env.$('#wk-ask').textContent !== sentence, 'the bar no longer shows the sent sentence');
  }
  for (const hash of ['#ask-follow-up', '#faq', '#ask-nothing-here', '#ask-x"]']) {
    const env = load(home, { hash });
    eq([env.errors, env.$('#wk-input').value, env.$('#wk-panel').hidden], [[], '', true], 'the address ' + hash + ' fills nothing');
  }
  const env = load(home);
  env.win.location.hash = '#ask-summarize-page';
  env.win.dispatchEvent(new Ev('hashchange'));
  eq(env.$('#wk-input').value, env.$('#ask-summarize-page [data-ask]').getAttribute('data-ask'), 'following such a link inside the page fills the field too');
});

test('the comparison follows its range input', async () => {
  const env = load(home);
  const ranges = env.$$('.cmp-range');
  eq(ranges.length, 1, 'one comparison on the page: the iPad pair');
  ranges.forEach(r => {
    eq(r.parentNode._style.get('--pos'), '40%', 'starts left of the middle, so the changed page shows beside the panel');
    eq(r.getAttribute('aria-valuetext'), r.getAttribute('data-text').replace('{n}', '40'), 'with a spoken value');
    for (const v of ['0', '37', '100']) {
      r.value = v;
      r.dispatchEvent(new Ev('input'));
      eq(r.parentNode._style.get('--pos'), v + '%', 'the picture follows the input at ' + v);
      eq(r.getAttribute('aria-valuetext'), r.getAttribute('data-text').replace('{n}', v), 'the spoken value at ' + v);
    }
    ok(r.parentNode.matches('.cmp-frame') && r.parentNode.querySelector('.cmp-a') && r.nextElementSibling.matches('.cmp-line'), 'the input sits in its frame, before its line');
    ok(r.getAttribute('aria-label'), 'the input has a name');
  });
});

test('the hero rests on the finished picture: nothing plays on load, Before and After cross-fade', async () => {
  const env = load(home);
  ok(env.$('#ba-after').hasAttribute('checked') && !env.$('#ba-before').hasAttribute('checked'), 'After is the choice written in the HTML');
  ok(!env.$('#hero-replay'), 'there is no Replay button: nothing is left to replay');
  const css = fs.readFileSync(path.join(site, 'home.css'), 'utf8');
  ok(!/wk-wipe/.test(css) && !/\.(hero|shot)[^{}]*\{[^}]*animation/.test(css), 'no hero rule has an animation');
  ok(/\.r1:checked\s*~\s*\.hero-fig\s+\.shot-a\s*\{[^}]*opacity:\s*0/.test(css), 'Before takes the After picture away');
  ok(/html\.motion\s+\.shot-a\s*\{[^}]*transition:\s*opacity var\(--mid\)/.test(css), 'with motion the change is a 200 ms cross-fade');
  ok(!/(^|\})\s*\.shot-a\s*\{[^}]*transition/.test(css), 'and without motion there is no transition at all');
  const shots = env.$$('.hero-shot img');
  eq(shots.length, 2, 'two stills, before and after');
  ok(shots.every(i => i.getAttribute('alt') && / 900w/.test(i.getAttribute('srcset')) && i.getAttribute('sizes') && !i.hasAttribute('loading')), 'each has a text, a larger size for dense screens, and loads with the page');
  choose(env, '#ba-before');
  ok(env.$('#ba-before').checked && !env.$('#ba-after').checked, 'choosing Before needs no script');
  eq(env.errors, [], 'and raises no error');
});

test('switches that need no script are complete radio groups', async () => {
  const env = load(home);
  const css = sheet(env);
  ok(/\.r1:checked\s*~\s*\.panes\s*>\s*\.p1/.test(css) && /\.r3:checked\s*~\s*\.seg\s+\.o3/.test(css), 'the stylesheet has the sibling rules');
  const groups = env.$$('.sw');
  eq(groups.length, 3, 'three groups: hero, AI path, theme');
  groups.forEach(g => {
    const radios = g.children.filter(c => c.matches('input.r'));
    const name = radios[0].getAttribute('name');
    ok(radios.length >= 2 && radios.every(r => r.getAttribute('type') === 'radio' && r.getAttribute('name') === name), name + ': radios share one name');
    eq(radios.filter(r => r.hasAttribute('checked')).length, 1, name + ': one is checked in the HTML');
    radios.forEach((r, i) => {
      ok(r._classes().includes('r' + (i + 1)), name + ': radio ' + (i + 1) + ' has its class');
      const label = g.querySelector('label[for="' + r.id + '"]');
      ok(label && label._classes().includes('o' + (i + 1)) && label.closest('.seg'), name + ': radio ' + (i + 1) + ' has its label in the segmented control');
      const at = g.children.indexOf(r);
      ok(g.children.slice(at + 1).some(c => c.contains(label)), name + ': the label comes after its radio, so the sibling rule reaches it');
    });
    const panes = g.querySelector('.panes');
    if (panes) {
      eq(panes.children.length, radios.length, name + ': one pane per radio');
      panes.children.forEach((p, i) => ok(p._classes().includes('p' + (i + 1)), name + ': pane ' + (i + 1) + ' has its class'));
      ok(panes.parentNode === g, name + ': the panes are siblings of the radios');
    }
    ok(g.querySelector('.seg').getAttribute('role') === 'group' || g.tag === 'fieldset', name + ': the group is named for assistive technology');
  });
});

test('Copy buttons appear only where the clipboard works, copy the exact text and confirm it', async () => {
  const env = load(home);
  const buttons = env.$$('[data-copy]');
  eq(buttons.length, 1, 'one Copy button on the home page: the beta link (the build commands are on the Developers page)');
  for (const b of buttons) {
    ok(!b.hidden, 'shown when the clipboard is there');
    const label = b.textContent;
    click(env, b);
    await flush();
    eq(env.clip.pop(), b.getAttribute('data-copy'), 'the copied text');
    eq(b.textContent, b.getAttribute('data-done'), 'the button confirms');
    await advance(env, 1700);
    eq(b.textContent, label, 'and returns to its label');
  }
  eq(buttons[0].getAttribute('data-copy'), env.$('.hand-url').textContent.trim(), 'the link copied is the link shown');
  const none = load(home, { clipboard: false });
  ok(none.$$('[data-copy]').every(b => b.hidden), 'without a clipboard there is no Copy button');
  eq(none.errors, [], 'and no error');
});

test('one gold button in view: the page\'s own, else the header\'s, else the bar\'s', async () => {
  const env = load(home);
  const io = env.observers[0], top = env.$('#wk-top-cta'), ctas = env.$$('[data-cta]');
  eq(io.seen.length, ctas.length + 1, 'the observer watches every call to action and the header\'s');
  const see = (el, on) => io.cb([{ target: el, isIntersecting: on }]);
  const state = () => [env.html.classList.contains('wk-cta-top'), env.html.classList.contains('wk-cta-dock'), ctas.map(c => c.classList.contains('second'))];
  see(ctas[0], true); see(top, true);
  eq(state(), [false, false, [false, false, false]], 'hero button in view: neither header nor bar is gold');
  see(ctas[0], false);
  eq(state(), [true, false, [false, false, false]], 'hero button gone, header in view: the header\'s is gold');
  see(top, false);
  eq(state(), [false, true, [false, false, false]], 'neither in view: the bar\'s is gold');
  see(ctas[1], true);
  eq(state(), [false, false, [false, false, false]], 'the next section\'s own button takes over');
  see(ctas[2], true);
  eq(state(), [false, false, [false, false, true]], 'two in view: the second steps back to an outline');
  see(ctas[1], false);
  eq(state(), [false, false, [false, false, false]], 'one left: it is gold again');
  // The page's gold styles are exactly these.
  const css = sheet(env);
  ok(/html\.wk-cta-top \.top-cta/.test(css) && /html\.wk-cta-dock \.bar-cta/.test(css) && /\.btn\.gold\.second/.test(css), 'the stylesheet has the three rules');
  eq(load(home, { observer: false }).errors, [], 'no IntersectionObserver, no error');
});

test('the panel: Escape closes it and gives the focus back; the header menu closes on a choice', async () => {
  const env = load(home);
  env.$('#wk-ring').focus();
  click(env, '#wk-ring');
  ok(!env.$('#wk-panel').hidden && env.html.classList.contains('wk-open'), 'the ring opens the panel');
  eq(env.$('#wk-ask').getAttribute('aria-expanded'), 'true', 'aria-expanded');
  env.doc.dispatchEvent(new Ev('keydown', { key: 'Escape' }));
  ok(env.$('#wk-panel').hidden && !env.html.classList.contains('wk-open'), 'Escape closes it');
  ok(env.doc.activeElement === env.$('#wk-ring'), 'focus returns to the ring');
  click(env, '#wk-ask');
  click(env, '#wk-panel [data-wk="close"]');
  ok(env.$('#wk-panel').hidden, 'the close button closes it');
  const wide = load(home, { wide: true });
  click(wide, '#wk-ask');
  ok(wide.html.classList.contains('wk-side'), 'on a wide window the panel is a side panel');
  click(wide, '#wk-panel [data-wk="close"]');
  ok(!wide.html.classList.contains('wk-side'), 'and the page gets its room back');
  const menu = env.$('details.menu');
  menu.setAttribute('open', '');
  click(env, '.menu-box a');
  ok(!menu.hasAttribute('open'), 'a choice in the menu closes it');
});

test('failure modes: a script that fails leaves the static page; blocked storage keeps nothing and breaks nothing', async () => {
  const gone = load(home, { skip: ['site.js'] });
  ok(!gone.html.classList.contains('js') && !gone.html.classList.contains('motion'), 'site.js did not load: html.js is taken away');
  const broken = load(home, { before: env => env.doc.querySelector('#wk-i18n').remove() });
  ok(!broken.html.classList.contains('js') && !broken.html.classList.contains('motion'), 'site.js threw while starting: html.js is taken away');
  const half = load(home, { skip: ['home.js'] });
  ok(half.html.classList.contains('js'), 'home.js did not load: the bar still works');
  click(half, half.$$('.say-chips .chip')[0]);
  await settle(half);
  eq(half.html.getAttribute('data-theme'), 'dark', 'and runs a request');
  const blocked = load(home, { storageBlocked: true, storage: {} });
  eq(blocked.errors, [], 'blocked storage: no error on load');
  click(blocked, blocked.$$('.say-chips .chip')[0]);
  await settle(blocked);
  await type(blocked, blocked.T.say.keep);
  await settle(blocked);
  click(blocked, '#wk-add [data-wk="add-on"]');
  await settle(blocked);
  choose(blocked, '#wk-theme-light');
  click(blocked, '.foot-btns [data-wk="reset"]');
  await settle(blocked);
  eq([blocked.errors, blocked.opts.storage], [[], {}], 'blocked storage: everything still works, nothing is kept, no error');
  const junk = load(home, { storage: { [KEY]: '{not json' } });
  eq([junk.errors, junk.afterHead.theme, junk.WK.ok], [[], null, 1], 'a damaged stored value is ignored');
  const odd = load(home, { storage: { [KEY]: JSON.stringify({ t: 'purple', k: { nosuch: 1, dark: 1 } }) } });
  eq([odd.errors, odd.afterHead.theme, odd.afterHead.styles], [[], null, []], 'unknown stored names are ignored');
});

test('the other pages run the same bar', async () => {
  for (const name of ['privacy', 'support', 'terms']) {
    for (const motion of [true, false]) {
      const env = load(pageOf(name), { motion });
      eq([env.errors, env.WK.err], [[], undefined], name + ': no script error');
      ok(env.WK.ok && env.html.classList.contains('js'), name + ': the bar started');
      click(env, '#wk-ask');
      await type(env, env.T.say.dark + ' ' + env.T.say.focus);
      await settle(env);
      eq(env.html.getAttribute('data-theme'), 'dark', name + ': dark');
      ok(answers(env).join(' ').includes(env.T.a.focus0), name + ': says there is nothing to hide');
      await type(env, env.T.say.sum);
      await settle(env);
      const links = env.$$('#wk-log .card a');
      ok(links.length >= 2, name + ': a summary of its own headings');
      links.forEach(a => ok(env.$(a.getAttribute('href')), name + ': summary link ' + a.getAttribute('href') + ' has a target'));
      await type(env, env.T.say.keep);
      await settle(env);
      click(env, '#wk-add [data-wk="add-on"]');
      await settle(env);
      const homeAgain = load(home, { storage: env.opts.storage });
      eq(homeAgain.afterHead.theme, 'dark', name + ': what is kept there holds on the home page too');
    }
  }
});

test('what the page says about the demo is on the page', async () => {
  const env = load(home);
  const demo = env.$('.panel-h .seal.gold').textContent;
  ok(demo.trim().length > 0, 'the panel header carries the demo seal');
  ok(env.$('.say .seal.gold') && env.$('.say .seal.gold').textContent === demo, 'so does the line under the hero chips');
  ok(env.$('#faq-demo') && env.$('#faq-demo').closest('.faq') && env.$('#faq-demo summary') && env.$('#faq-demo p').textContent.trim(), 'and one of the questions, under an id the bar can link to');
  const ids = ['cost', 'key', 'devices', 'signin', 'data', 'appstore', 'source', 'demo'].map(n => 'faq-' + n);
  ok(ids.every(id => env.$('#faq details#' + id)), 'the questions the bar may answer from each have their id');
  eq(env.$$('#faq details').filter(q => !q.id).length, 0, 'every question has an id');
  ok(!/scripted/i.test(demo + ' ' + JSON.stringify(env.T) + env.$('#wk-empty').textContent), 'the bar never calls itself scripted: a script is only what the Agent keeps');
  eq(env.$$('main h1').length, 1, 'one h1');
});

// ---------------------------------------------------------------------------------------------------------
// The bar as a small product: what it reads, what it survives, its states, its focus and what it announces.
// These scenarios use the bar's own controls and what they plant themselves, so they hold whatever sections
// the home page has.
// ---------------------------------------------------------------------------------------------------------
const corpus = JSON.parse(fs.readFileSync(path.join(__dirname, 'matcher-corpus.json'), 'utf8'));
const sentences = Object.keys(corpus).filter(k => k[0] !== '_').flatMap(k => corpus[k].map(([text, want]) => ({ group: k, text, want })));
// A box the page does not need, with its own "hide me" button, as a visitor of any page could meet one.
const plant = env => {
  const box = env.doc.createElement('div'), b = env.doc.createElement('button');
  box.setAttribute('data-clutter', '');
  b.setAttribute('type', 'button');
  b.setAttribute('id', 't-hide');
  b.setAttribute('data-ask', 'Hide this newsletter box');
  box.appendChild(b);
  env.doc.querySelector('main').appendChild(box);
};
const phase = env => env.WK.state().phase;
const told = env => texts(env.$('#wk-live').children);
const machine = env => [phase(env), env.$('#wk-ring').getAttribute('data-ring'), env.$('#wk-status').hidden ? null : env.$('#wk-status-text').textContent.replace(/[\d.]+ s$/, 'N s'), !env.$('#wk-stop').hidden];
const noteButtons = env => env.$('#wk-note').hidden ? null : env.$$('#wk-note button').filter(b => !b.hidden).map(b => b.getAttribute('data-wk') || 'hint');
// The focus is somewhere a keyboard or a screen reader can go on from: an element that exists and is shown.
const held = env => {
  const a = env.doc.activeElement;
  return !!a && env.doc.contains(a) && !a.closest('[hidden]') && !(a.closest('#wk-dock') && !env.$('#wk-panel').hidden) && !(a.closest('[data-clutter],[data-deco]') && applied(env, 'focus'));
};
const sound = env => eq([env.errors, env.WK.err, env.WK.fault], [[], undefined, undefined], 'no script error, at start or in a run');
const HOSTILE_STORAGE = [
  '{"k":"abc"}', '{"k":5}', '{"k":true}', '{"k":{"constructor":1,"toString":1,"hasOwnProperty":0,"__proto__":1}}', '{"k":["bigger"]}',
  '{"t":{"a":1}}', '{"t":"<img src=x onerror=alert(1)>"}', '{not json', '', 'null', 'true', '42', '"dark"', '[]', '[1,2,3]', '{"t":"DARK"}',
  '{"t":"dark","k":null}', '{"k":{"bigger":"1"}}', '{"k":{"bigger":2}}', '{"k":{"bigger":true}}', '{"k":{"bigger":1e99}}', '{"k":{"dark":1}}',
  '{"t":"dark","k":{"dark":0}}', '{"t":"light","k":{"focus":1,"nosuch":1}}', '{"__proto__":{"t":"dark"}}', '{"t":"auto","k":{"bigger ":1,"BIGGER":1}}',
  '{"t":["dark"]}', '{"k":{"focus":{"valueOf":1}}}', '\u0000', '{"t":"dark"}' + 'x'.repeat(1e6), JSON.stringify({ t: 'dark', k: { focus: 1 }, junk: 'y'.repeat(1e6) })
];

test('the matcher reads every sentence of the corpus as the corpus says, in English and in both Chinese scripts', async () => {
  const env = load(home);
  ok(sentences.length >= 200, 'the corpus has at least 200 sentences, found ' + sentences.length);
  for (const g of ['offered', 'misread_before', 'english', 'questions', 'chinese_simplified', 'chinese_traditional', 'hostile']) ok((corpus[g] || []).length >= 16, 'the corpus has a group ' + g);
  eq(corpus.misread_before.length, 16, 'the sixteen sentences the last review found misread are all in it');
  // Groups are written by different hands (one per language). A sentence may stand in two groups, as the ones that are the
  // same characters in both Chinese scripts do, but never with two readings: the corpus would then contradict itself.
  const readings = new Map();
  sentences.forEach(c => readings.set(c.text, (readings.get(c.text) || new Set()).add(c.want)));
  eq([...readings].filter(([, wants]) => wants.size > 1).map(([text, wants]) => JSON.stringify(text.slice(0, 60)) + ': ' + [...wants].join(' / ')), [], 'sentences the corpus gives two readings');
  const wrong = sentences.filter(c => env.WK.read(c.text) !== c.want).map(c => c.group + ': ' + JSON.stringify(c.text.slice(0, 60)) + ' is read as ' + env.WK.read(c.text) + ', the corpus says ' + c.want);
  eq(wrong, [], 'sentences read wrongly');
  checks += sentences.length;
  const long = corpus.hostile.find(c => /^a{200}/.test(c[0]));
  ok(long && long[1] === 'unknown', 'what comes after the first 200 characters is not read');
  // The chips and every sentence the built page itself offers must be in the corpus, so a new one cannot go unread.
  const known = new Set(sentences.map(c => c.text));
  eq(Object.values(env.T.say).concat(offered()).filter(t => !known.has(t)), [], 'sentences the website offers that the corpus does not hold');
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 20; i++) sentences.forEach(c => env.WK.read(c.text));
  ok(Number(process.hrtime.bigint() - t0) / 1e6 < 2000, 'twenty passes over the corpus take under two seconds: no pattern backtracks badly');
  eq([env.WK.read(null), env.WK.read(undefined), env.WK.read(42), env.WK.read({}), env.WK.read([])], ['unknown', 'unknown', 'unknown', 'unknown', 'unknown'], 'what is not a sentence reads as unknown');
});

test('hostile sentences, typed: none throws, none changes or stores anything, the page is never stuck', async () => {
  const env = load(home);
  click(env, '#wk-ask');
  for (const [text, want] of corpus.hostile.filter(c => c[1] === 'unknown')) {
    await type(env, text);
    await settle(env);
    sound(env);
    eq([phase(env), env.WK.state().live, env.opts.storage, env.$('#wk-add').open], ['idle', [], {}, false], 'after ' + JSON.stringify(text.slice(0, 30)));
    ok(env.$$('#wk-log script, #wk-log img').length === 0, 'a sentence is shown as text, never as markup');
  }
  const mine = texts(env.$$('#wk-log .msg.me'));
  ok(mine.every(t => t.length <= 200), 'a sentence is cut at 200 characters before it is shown');
  eq(env.$('#wk-input').getAttribute('maxlength'), '200', 'and the field takes no more');
});

test('hostile local storage: ' + HOSTILE_STORAGE.length + ' values, none throws, none sticks the page, none is written back', async () => {
  for (const value of HOSTILE_STORAGE) {
    const what = 'stored ' + JSON.stringify(value.slice(0, 70));
    const env = load(home, { storage: { [KEY]: value }, motion: false });
    sound(env);
    ok(env.WK.ok, what + ': the bar starts');
    const st = env.WK.state();
    ok(['auto', 'light', 'dark'].includes(st.stored), what + ': the theme is one of three');
    ok(Object.keys(st.kept).every(k => ['dark', 'light', 'bigger', 'focus'].includes(k) && (st.kept[k] === 0 || st.kept[k] === 1)), what + ': only known scripts, on or off: ' + JSON.stringify(st.kept));
    ok([null, 'light', 'dark'].includes(env.afterHead.theme), what + ': the head script applied a real theme or none');
    click(env, '.foot-btns [data-wk="scripts"]');
    ok(texts(env.$$('#wk-list .sitem-n')).every(n => Object.values(env.T.sc).includes(n)), what + ': the Scripts list names only real scripts');
    click(env, '#wk-scripts [data-wk="dismiss"]');
    // One full run on top of it: change, keep, add.
    click(env, '#wk-ask');
    await type(env, env.T.say.bigger);
    await settle(env);
    await type(env, env.T.say.normal);
    await settle(env);
    await type(env, env.T.say.bigger + ' ' + env.T.say.keep);
    await settle(env);
    ok(env.$('#wk-add').open, what + ': the Add sheet opens');
    click(env, '#wk-add [data-wk="add-on"]');
    await settle(env);
    sound(env);
    eq([env.WK.state().running, env.$('#wk-add').open, env.WK.state().kept.bigger], [false, false, 1], what + ': the run ends, the sheet is gone, the script is kept');
    const now = stored(env);
    ok(now && Object.keys(now).join() === 't,k' && now.k.bigger === 1 && !Array.isArray(now.k) && JSON.stringify(now).length < 80, what + ': what is written is the small record and nothing of the old value: ' + JSON.stringify(now).slice(0, 90));
    eq(load(home, { storage: env.opts.storage }).afterHead.styles, ['wk-s-bigger'].concat(now.k.focus === 1 ? ['wk-s-focus'] : []).sort(), what + ': and a reload applies it');
    click(env, '.foot-btns [data-wk="reset"]');
    eq(env.opts.storage, {}, what + ': Reset removes the entry');
  }
  // Specific readings.
  const read = v => load(home, { storage: { [KEY]: v } }).WK.state();
  eq([read('{"t":"dark","k":null}').stored, read('{"t":"DARK"}').stored, read('{"__proto__":{"t":"dark"}}').stored], ['dark', 'auto', 'auto'], 'a theme is taken only as the exact word, from the record itself');
  eq(read('{"t":"light","k":{"focus":1,"nosuch":1}}').kept, { focus: 1 }, 'unknown names are dropped, known ones kept');
  eq(read('{"k":{"bigger":"1"}}').kept, {}, 'only the numbers 1 and 0 count');
  ok(!({}).t && !Object.prototype.bigger, 'nothing reached Object.prototype');
  // The old, unprefixed key is not read, not migrated and not touched.
  const old = load(home, { storage: { wk: JSON.stringify({ t: 'dark', k: { dark: 1, focus: 1 } }) } });
  eq([old.afterHead.theme, old.afterHead.styles, old.WK.state().kept], [null, [], {}], 'the old key "wk" is not read');
  click(old, '.foot-btns [data-wk="reset"]');
  ok('wk' in old.opts.storage, 'and Reset removes only this website\'s own key');
});

test('state machine: idle → working → done; each step announced once; the ring rests 1.2 s later; the same without motion', async () => {
  const heard = [];
  for (const motion of [true, false]) {
    const env = load(home, { motion });
    eq(machine(env), ['idle', 'idle', null, false], 'idle: ring idle, no status line, no Stop');
    click(env, '#wk-ask');
    await type(env, env.T.say.dark);
    if (motion) {
      eq(machine(env), ['working', 'working', env.T.st.working, true], 'working: the ring turns, the status line says Working, Stop is shown');
      ok(env.WK.state().running, 'state().running');
      eq(told(env), [env.T.doing.read + ', ' + env.$('#wk-log .tool-d').textContent], 'the first step is announced as it starts');
    }
    await advance(env, motion ? 1000 : 20);
    eq(machine(env), ['done', 'done', env.T.st.done_n.replace('{n}', 2).replace('{s}', 'N'), false], 'done: check, the count of steps, Stop gone');
    ok(env.$('#wk-ring').getAttribute('aria-label').endsWith(', ' + env.$('#wk-status-text').textContent) && !env.$('#wk-ring').getAttribute('aria-label').startsWith(','), 'the ring button\'s name carries the state after its own name');
    eq(told(env).length, 3, 'two steps and one answer were announced, each once: ' + JSON.stringify(told(env)));
    eq(told(env)[2], glued(env.T.a.dark, env.T.a.tail), 'the answer is announced');
    heard.push(told(env));
    await advance(env, 1300);
    eq(machine(env), ['done', 'idle', env.T.st.done_n.replace('{n}', 2).replace('{s}', 'N'), false], '1.2 s later the bar ring rests; the status line stays');
    sound(env);
  }
  eq(heard[1], heard[0], 'with reduced motion the same things are announced');
  // An answer that needs no step goes straight back to idle.
  const env = load(home);
  click(env, '#wk-ask');
  await type(env, 'Book me a flight');
  await settle(env);
  eq(machine(env), ['idle', 'idle', null, false], 'unknown request: idle again, no status line');
  eq(told(env), [env.T.a.unknown], 'and its one line is announced');
  // A second run that ends within 1.2 s of the first keeps its own check for its own 1.2 s.
  const quick = load(home, { motion: false });
  click(quick, '#wk-ask');
  await type(quick, quick.T.say.dark);
  await advance(quick, 1000);
  await type(quick, quick.T.say.bigger);
  await advance(quick, 400);
  eq(machine(quick)[1], 'done', 'the first run\'s timer does not cut the second run\'s check short');
  await advance(quick, 900);
  eq(machine(quick)[1], 'idle', 'and it rests 1.2 s after the second');
});

test('state machine: Stop mid-run → stopped; a double Stop and a Stop when nothing runs do nothing; the next request works', async () => {
  for (const motion of [true, false]) {
    const env = load(home, { motion });
    click(env, '#wk-ask');
    env.$('#wk-stop').click();
    eq(machine(env), ['idle', 'idle', null, false], 'Stop with nothing running does nothing');
    await type(env, env.T.say.long);
    await advance(env, 1000);
    eq(machine(env), ['working', 'working', env.T.st.working, true], 'the slow run is working (it waits in real time with reduced motion too)');
    const stopBtn = env.$('#wk-stop');
    stopBtn.focus();
    stopBtn.click();
    stopBtn.click();
    eq(machine(env), ['stopped', 'off', env.T.st.stopped, false], 'stopped: faint ring, the status line says Stopped, Stop gone');
    eq(answers(env), [env.T.a.stopped], 'one answer, though Stop was pressed twice');
    eq(told(env).pop(), env.T.a.stopped, 'the stop is announced');
    ok(held(env) && env.doc.activeElement === env.$('#wk-input'), 'the focus was on Stop, which is gone: it is in the field now');
    const rows = logRows(env);
    await settle(env);
    eq(logRows(env), rows, 'nothing ran after Stop');
    eq(machine(env)[1], 'idle', 'the ring rests');
    await type(env, env.T.say.dark);
    await settle(env);
    eq([phase(env), env.html.getAttribute('data-theme')], ['done', 'dark'], 'the next request runs');
    sound(env);
  }
});

test('state machine: asking → kept, by either button; a double press keeps once; Stop and new requests wait', async () => {
  for (const how of ['add-on', 'add-off']) {
    for (const motion of [true, false]) {
      const env = load(home, { motion });
      click(env, '#wk-ask');
      await type(env, env.T.say.bigger);
      await settle(env);
      await type(env, env.T.say.keep);
      await settle(env);
      eq(machine(env), ['asking', 'asking', env.T.st.asking, false], 'asking: question mark, "Waiting for you", no Stop');
      ok(env.$('#wk-add').open && env.doc.activeElement === env.$('#wk-add-t'), 'the sheet is open and the focus is on its title, not on the code');
      eq([env.$('#wk-add').getAttribute('aria-describedby'), env.$('#wk-add-name').textContent], ['wk-add-name wk-add-p', env.T.sc.bigger], 'the sheet is described by the script\'s name and its first paragraph');
      ok(env.$('#wk-note').hidden, 'the note above the bar is away while the sheet asks');
      env.$('#wk-stop').click();
      env.$('#wk-note [data-wk="stop"]').click();
      eq(phase(env), 'asking', 'Stop does nothing while the sheet waits');
      const before = logRows(env);
      env.WK.ask(env.T.say.dark);
      await flush();
      eq([logRows(env), told(env).pop()], [before, env.T.st.busy], 'a request made now is not run and not queued; the visitor is told');
      const b = env.$('#wk-add [data-wk="' + how + '"]');
      b.click();
      b.click();
      await settle(env);
      eq([phase(env), env.$('#wk-add').open], ['kept', false], 'kept: the sheet is gone');
      eq(machine(env).slice(2), [env.T.st.done_1.replace('{s}', 'N'), false], 'the status line counts the one step: the saved script');
      eq(stored(env), { t: 'auto', k: { bigger: how === 'add-on' ? 1 : 0 } }, 'stored once, as chosen');
      eq(answers(env).filter(a => a === env.T.a[how === 'add-on' ? 'kept_on' : 'kept_off'].replace('{name}', env.T.sc.bigger)).length, 1, 'one answer for two presses');
      ok(held(env), 'the focus came back from the sheet to something that exists');
      sound(env);
    }
  }
});

test('state machine: asking → Cancel, by the button, twice, or by Escape; then a throw mid-run → failed, and the next request works', async () => {
  for (const way of ['button', 'escape']) {
    const env = load(home, { motion: false });
    click(env, '#wk-ask');
    await type(env, env.T.say.dark + ' ' + env.T.say.keep);
    await settle(env);
    eq(phase(env), 'asking', 'asking');
    if (way === 'button') {
      const c = env.$('#wk-add [data-wk="dismiss"]');
      c.click();
      c.click();
    } else {
      // The browser closes a modal dialog on Escape by itself and then fires close.
      env.$('#wk-add').removeAttribute('open');
      env.$('#wk-add').dispatchEvent(new Ev('close', { bubbles: false }));
    }
    await settle(env);
    eq([phase(env), env.$('#wk-add').open, env.opts.storage, env.WK.state().live], ['done', false, {}, ['dark']], 'cancelled (' + way + '): done, nothing stored, the change stays for this visit');
    eq(answers(env).filter(a => a === env.T.a.cancelled).length, 1, 'said once');
    ok(held(env), 'the focus is held');
    sound(env);
  }
  // A keep that ran no step of its own and is cancelled goes back to idle.
  const idle = load(home, { motion: false });
  click(idle, '#wk-ask');
  await type(idle, idle.T.say.dark);
  await settle(idle);
  await type(idle, idle.T.say.keep);
  await settle(idle);
  click(idle, '#wk-add [data-wk="dismiss"]');
  eq(machine(idle), ['idle', 'idle', null, false], 'Cancel after "Keep it that way" alone: idle');
  // A sheet left open with nothing pending must still close.
  idle.$('#wk-add').setAttribute('open', '');
  click(idle, '#wk-add [data-wk="dismiss"]');
  ok(!idle.$('#wk-add').open, 'a stale sheet closes');
  for (const motion of [true, false]) {
    const env = load(home, { motion });
    const css = env.WK.css;
    click(env, '#wk-ask');
    env.WK.css = () => { throw new Error('boom'); };
    await type(env, env.T.say.bigger + ' ' + env.T.say.keep);
    await settle(env);
    eq(machine(env), ['failed', 'idle', env.T.st.failed, false], 'failed: the status line says so, Stop is gone, the ring has rested');
    ok(env.WK.fault && /boom/.test(env.WK.fault.message), 'the error is kept for whoever looks');
    eq([answers(env).pop(), told(env).pop()], [env.T.a.failed, env.T.a.failed], 'the visitor is told, in the conversation and aloud');
    audit(env, 'failed', env.T.say.bigger + ' ' + env.T.say.keep);
    eq([env.WK.state().running, env.$('#wk-add').open], [false, false], 'nothing is running and no sheet is open');
    eq(env.errors, [], 'nothing escaped as an uncaught error');
    env.WK.css = css;
    delete env.WK.fault;
    await type(env, env.T.say.dark);
    await settle(env);
    eq([phase(env), env.html.getAttribute('data-theme')], ['done', 'dark'], 'the next request works');
  }
  // A throw outside the redraw, here from a page whose ring has lost its drawing, ends the same way.
  const torn = load(home, { motion: false });
  click(torn, '#wk-ask');
  torn.$('#wk-ring svg').remove();
  await type(torn, torn.T.say.dark);
  await settle(torn);
  eq([phase(torn), answers(torn).pop(), torn.WK.state().running, torn.errors], ['failed', torn.T.a.failed, false, []], 'a throw anywhere in a run ends it as failed, and nothing escapes');
  ok(torn.WK.fault instanceof torn.win.Error || !!torn.WK.fault.message, 'with the error kept');
  // A redraw that throws outside any run, here on a switch of the Scripts list, is caught where it is drawn.
  const list = load(home, { motion: false, storage: { [KEY]: JSON.stringify({ t: 'auto', k: { bigger: 1 } }) } });
  click(list, '.foot-btns [data-wk="scripts"]');
  list.WK.css = () => { throw new Error('boom'); };
  click(list, '#wk-list .switch');
  eq([list.errors, phase(list), told(list).pop(), stored(list)], [[], 'failed', list.T.a.failed, { t: 'auto', k: { bigger: 0 } }], 'a redraw that throws after a press: no uncaught error, the visitor is told, the choice was stored');
  const warn = load(home, { motion: true });
  click(warn, '#wk-ask');
  warn.WK.css = () => { throw new Error('boom'); };
  await type(warn, warn.T.say.bigger);
  await advance(warn, 1000);
  eq(machine(warn).slice(0, 2), ['failed', 'failed'], 'for its first 1.2 s the bar ring shows the warning');
});

test('state machine: Reset from every state → idle; a run that was reset adds nothing afterwards', async () => {
  for (const motion of [true, false]) {
    for (const at of ['working', 'asking', 'done', 'stopped']) {
      const env = load(home, { motion });
      click(env, '#wk-ask');
      if (at === 'working' || at === 'stopped') {
        await type(env, env.T.say.long);
        await advance(env, 1000);
        if (at === 'stopped') click(env, '#wk-stop');
      } else {
        await type(env, env.T.say.dark + (at === 'asking' ? ' ' + env.T.say.keep : ''));
        await settle(env);
      }
      eq(phase(env), at, 'in state ' + at);
      env.$('.foot-btns [data-wk="reset"]').focus();
      const r = env.$('.foot-btns [data-wk="reset"]');
      r.click();
      r.click();
      eq(machine(env), ['idle', 'idle', null, false], 'Reset from ' + at + ': idle');
      eq([env.$('#wk-log').children.length, env.$('#wk-live').children.length, env.$('#wk-add').open, env.opts.storage, env.WK.state().live, env.html.getAttribute('data-theme')], [0, 0, false, {}, [], null], 'Reset from ' + at + ': conversation, sheet, storage, changes and theme are all back');
      ok(!env.$('#wk-empty').hidden, 'the empty state shows again');
      await settle(env);
      eq([env.$('#wk-log').children.length, phase(env)], [0, 'idle'], 'nothing of the old run arrives after Reset from ' + at);
      ok(held(env), 'the focus is held');
      sound(env);
    }
  }
});

test('first visit: one ready request on the bar; a request from the page runs in the bar and leaves the panel closed', async () => {
  // With reduced motion the same path, hint → Keep it… → Add and turn on, moves nothing.
  const still = load(home, { motion: false, dark: false });
  click(still, '#wk-hint');
  await settle(still);
  click(still, '#wk-note [data-wk="keep"]');
  await settle(still);
  click(still, '#wk-add [data-wk="add-on"]');
  await settle(still);
  eq([still.$('#wk-note-text').textContent, still.animations.length], [lead(still.T.a.kept_on.replace('{name}', still.T.sc.dark)), 0], 'reduced motion: the kept line is there at once and nothing fades');
  for (const dark of [false, true]) {
    const env = load(home, { dark });
    const want = env.T.say[dark ? 'light' : 'dark'];
    eq([env.$('#wk-note').hidden, env.$('#wk-note-text').textContent, noteButtons(env)], [false, env.$('#wk-note').getAttribute('data-hint'), ['hint']], 'the hint and its one chip');
    eq([env.$('#wk-hint').textContent, env.$('#wk-hint').getAttribute('data-ask')], [want, want], 'the chip offers the theme this page does not have');
    ok(!/\bAI\b/.test(env.$('#wk-note-text').textContent) && saysIn(env).works.test(env.$('#wk-note-text').textContent), 'the hint says what is true: the bar works on this page');
    eq(env.opts.storage, {}, 'showing the hint stores nothing');
    env.$('#wk-hint').focus();
    click(env, '#wk-hint');
    await advance(env, 100);
    ok(env.$('#wk-panel').hidden, 'the panel stays closed');
    eq(env.$('#wk-ask').textContent, env.T.doing.read, 'the bar names the running step');
    eq(env.animations.filter(a => a.el === env.$('#wk-ask')).map(a => a.o.duration), [120], 'the step\'s name fades in once, in 120 ms');
    ok(env.$('#wk-ask').getAttribute('aria-label').endsWith(': ' + env.T.doing.read) && !env.$('#wk-ask').getAttribute('aria-label').startsWith(env.T.doing.read), 'and its accessible name still starts with its own label');
    eq([env.$('#wk-note-text').textContent, noteButtons(env)], [env.T.st.working, ['stop']], 'the note says Working and holds Stop');
    ok(held(env) && env.doc.activeElement === env.$('#wk-ask'), 'the chip is gone; the focus is on the bar');
    await advance(env, 500);
    eq(env.$('#wk-ask').textContent, env.T.doing.style, 'the next step is named');
    ok(env.animations.every(a => a.o.duration <= 250), 'no motion on the bar is longer than 250 ms');
    await settle(env);
    eq(env.html.getAttribute('data-theme'), dark ? 'light' : 'dark', 'the page changed in view');
    eq([env.$('#wk-note-text').textContent, noteButtons(env)], [env.T.a[dark ? 'light' : 'dark'], ['steps', 'undo', 'keep']], 'a short result line with ways to see the steps, undo and keep');
    ok(env.$('#wk-panel').hidden && env.$('#wk-hint').hidden, 'still no panel, and the hint is gone after the first run');
    eq(told(env).length, 3, 'each step and the answer were announced once though no panel was open');
    eq(env.opts.storage, {}, 'nothing is stored by the run');
    // Keep from the bar: only the sheet opens.
    click(env, '#wk-note [data-wk="keep"]');
    await settle(env);
    ok(env.$('#wk-add').open && env.$('#wk-panel').hidden, 'Keep it… opens the script sheet and not the panel');
    click(env, '#wk-add [data-wk="add-on"]');
    await settle(env);
    eq([env.$('#wk-note-text').textContent, noteButtons(env)], [lead(env.T.a.kept_on.replace('{name}', env.T.sc[dark ? 'light' : 'dark'])), ['steps']], '"not kept" turns into "kept" above the bar');
    eq(env.animations.filter(a => a.el === env.$('#wk-note-text')).map(a => a.o.duration), env.html.classList.contains('motion') ? [120] : [], 'that line fades in once, in 120 ms, where the page may move');
    ok(held(env) && env.doc.activeElement === env.$('#wk-ask'), 'the focus is on the bar');
    click(env, '#wk-note [data-wk="steps"]');
    ok(!env.$('#wk-panel').hidden && env.doc.activeElement === env.$('#wk-input'), '"See steps" opens the panel with the cursor in the field');
    eq(env.$$('#wk-log .tool').length, 3, 'where all three steps are listed');
    sound(env);
    // A later visit with something kept shows no hint.
    const again = load(home, { dark, storage: env.opts.storage });
    ok(again.$('#wk-note').hidden, 'no hint once something is kept');
  }
  const env = load(home, { before: plant });
  env.$('#t-hide').focus();
  click(env, '#t-hide');
  await settle(env);
  ok(env.$('#wk-panel').hidden && applied(env, 'focus'), 'a button on the page runs its request in the bar');
  ok(held(env) && env.doc.activeElement === env.$('#wk-ask'), 'the button hid itself; the focus is on the bar, not lost');
  click(env, '#wk-note [data-wk="undo"]');
  await settle(env);
  eq([env.$('#wk-panel').hidden, applied(env, 'focus'), env.$('#wk-note-text').textContent], [true, false, env.T.a.undone], 'Undo from the bar also stays in the bar');
  // Typing always opens the panel; so does an answer that has to be read.
  const typed = load(home);
  typed.WK.ask(typed.T.say.sum);
  await settle(typed);
  ok(!typed.$('#wk-panel').hidden && typed.$('#wk-log .card'), 'a summary opens the panel');
  const off = load(home, { skip: ['site.js'] });
  ok(off.$('#wk-note').hidden && !off.html.classList.contains('js'), 'without scripts there is no hint');
});

test('a device set to dark: the showcase requests still do something (M3)', async () => {
  const env = load(home, { dark: true, motion: false, before: plant });
  click(env, '#wk-ask');
  await type(env, 'Always make this site dark');
  await settle(env);
  ok(env.$('#wk-add').open, '"Always make this site dark" on a dark device offers the script');
  eq(answers(env), [env.T.a.pinned], 'and says why: the device already shows it, keeping pins it');
  click(env, '#wk-add [data-wk="add-on"]');
  await settle(env);
  eq(stored(env), { t: 'dark', k: { dark: 1 } }, 'kept');
  eq(load(home, { dark: false, storage: env.opts.storage }).afterHead.theme, 'dark', 'and it holds on a light device');
  const two = load(home, { dark: true, motion: false, before: plant });
  click(two, '#wk-ask');
  await type(two, two.T.say.dark);
  await settle(two);
  eq(answers(two), [two.T.a.already_auto.replace('{other}', two.T.say.light)], '"Make it dark" says the device already does, and offers "Make it light"');
  await type(two, two.T.say.keep);
  await settle(two);
  eq(answers(two).pop(), two.T.a.nokeep.replace('{say}', two.T.say.light), 'nothing to keep: the example is a request that will change something');
  await type(two, 'Make it dark and hide the sidebar');
  await settle(two);
  ok(applied(two, 'focus') && answers(two).pop().includes(two.T.a.focus.replace('{n}', 1).slice(0, 8)), 'the second half of a two-part request still runs');
  sound(two);
});

test('the page\'s own Questions: the answer is the page\'s text and a link to it, nothing else', async () => {
  const env = load(home);
  const item = env.$('#faq-cost');
  ok(item, 'the page has a question with the id faq-cost');
  const q = texts([item.querySelector('summary')])[0], a = texts(item.children.filter(c => c.tag !== 'summary'));
  env.WK.ask('Is it free?');
  await settle(env);
  ok(!env.$('#wk-panel').hidden, 'an answer to read opens the panel');
  const card = env.$('#wk-log .card');
  eq(texts(card.children), [q].concat(a, [env.T.a.faq_t + ' · ' + env.T.a.faq_go]), 'the card is the question, its answer as the page words it, and where it is from');
  eq(card.querySelector('a').getAttribute('href'), '#faq-cost', 'with a link to the question');
  eq([env.$$('#wk-log .tool').length, answers(env), env.WK.state().live, env.opts.storage, phase(env)], [0, [], [], {}, 'idle'], 'no step, no other words, no change, nothing stored');
  ok(told(env).length === 1 && told(env)[0].includes(a[0].slice(0, 40)), 'the answer is announced');
  ok(!JSON.stringify(env.T).includes(a[0].slice(0, 40)), 'the answer text is not in the script\'s strings: it is read from the page');
  ok(!item.hasAttribute('open'), 'the question on the page is closed until the link is used');
  click(env, card.querySelector('a'));
  ok(item.hasAttribute('open'), 'the link opens the question it goes to');
  // Every Question the patterns name is on the page, and every Question on the page has a pattern: the two files
  // (meta.json "agent.kw.faq", home.json "faq.items") are written by different hands.
  eq(Object.keys(env.T.kw.faq).sort(), env.$$('#faq details').map(q => q.id.replace(/^faq-/, '')).sort(), 'the patterns and the page name the same Questions');
  // A question whose id a page does not have gets the honest fallback.
  const less = load(home, { before: e => e.doc.getElementById('faq-source').removeAttribute('id') });
  ok(!less.$('#faq-source'), 'a page without faq-source');
  less.WK.ask('Is it open source?');
  await settle(less);
  eq(answers(less), [less.T.a.unknown], 'a missing id is skipped: one line, and the chips below it');
  ok(less.T.a.unknown.split('. ').length <= 3 && !/\n/.test(less.T.a.unknown), 'the fallback is short');
  ok(less.$$('#wk-chips .chip').length >= 4, 'with chips to press');
  const bare = load(home, { before: e => e.doc.querySelectorAll('.faq details').forEach(d => d.removeAttribute('id')) });
  bare.WK.ask('Is it free?');
  await settle(bare);
  eq(answers(bare), [bare.T.a.unknown], 'on a page with no question ids every question gets the fallback');
  const inner = load(pageOf('privacy'));
  inner.WK.ask('Is it free?');
  await settle(inner);
  eq([inner.errors, answers(inner)], [[], [inner.T.a.unknown]], 'and so it is on a page that has no Questions at all');
});

test('focus is never lost (M2): the Scripts list, the chips, the sheets, Stop reading, the panel, a touch screen', async () => {
  const env = load(home, { motion: false, storage: { [KEY]: JSON.stringify({ t: 'dark', k: { dark: 1, bigger: 1, focus: 0 } }) } });
  env.$('.foot-btns [data-wk="scripts"]').focus();
  click(env, '.foot-btns [data-wk="scripts"]');
  ok(env.doc.activeElement === env.$('#wk-scripts-t'), 'the Scripts sheet opens with the focus on its title');
  const sw = () => env.$$('#wk-list .switch'), del = () => env.$$('#wk-list [data-wk="delete"]');
  eq(del().map(b => b.getAttribute('aria-label')), ['dark', 'bigger', 'focus'].map(id => env.T.list.delete_n.replace('{name}', env.T.sc[id])), 'each Delete button names its script');
  sw()[1].focus();
  click(env, sw()[1]);
  ok(env.doc.activeElement === sw()[1] && env.doc.contains(env.doc.activeElement), 'after a switch is pressed the focus is on the same switch, redrawn');
  eq(sw()[1].getAttribute('aria-checked'), 'false', 'and it shows its new state');
  del()[0].focus();
  click(env, del()[0]);
  ok(env.doc.activeElement === del()[0] && env.doc.activeElement.value === 'bigger', 'after Delete the focus is on the next row\'s Delete');
  del()[1].focus();
  click(env, del()[1]);
  ok(env.doc.activeElement === del()[0], 'after the last row is deleted the focus is on the row before');
  click(env, del()[0]);
  ok(env.doc.activeElement === env.$('#wk-scripts [data-wk="dismiss"]'), 'after the only row is deleted the focus is on Done');
  click(env, '#wk-scripts [data-wk="dismiss"]');
  ok(env.doc.activeElement === env.$('.foot-btns [data-wk="scripts"]'), 'closing the sheet gives the focus back to the button that opened it');
  // Reset inside the sheet, opened from the panel: the panel stays, the focus goes back to it.
  click(env, '#wk-ask');
  env.$('#wk-panel [data-wk="scripts"]').focus();
  click(env, '#wk-panel [data-wk="scripts"]');
  click(env, '#wk-scripts [data-wk="reset"]');
  ok(!env.$('#wk-scripts').open && held(env) && env.doc.activeElement === env.$('#wk-panel [data-wk="scripts"]'), 'Reset in the sheet closes it and the focus is back where it came from');
  // The chips change under the focus.
  const chip = t => env.$$('#wk-chips .chip').find(b => b.textContent === t);
  chip(env.T.say.dark).focus();
  click(env, chip(env.T.say.dark));
  await settle(env);
  ok(!chip(env.T.say.dark) && held(env) && env.doc.activeElement === env.$('#wk-input'), 'a chip that is replaced hands the focus to the field');
  chip(env.T.say.sum).focus();
  const same = chip(env.T.say.sum);
  click(env, same);
  await settle(env);
  ok(env.doc.activeElement === same && env.doc.contains(same), 'a chip that stays is not rebuilt and keeps the focus');
  // Stop reading removes itself.
  await type(env, env.T.say.read);
  await settle(env);
  env.$('#wk-log [data-wk="quiet"]').focus();
  click(env, '#wk-log [data-wk="quiet"]');
  ok(!env.$('#wk-log [data-wk="quiet"]') && held(env), '"Stop reading" leaves once pressed, and the focus is held');
  // The panel: Escape gives the focus back to the opener, or to the bar when the opener is gone.
  env.doc.dispatchEvent(new Ev('keydown', { key: 'Escape' }));
  ok(env.$('#wk-panel').hidden && env.doc.activeElement === env.$('#wk-ask'), 'Escape closes the panel and the focus is on the bar');
  const link = env.$('main a');
  click(env, '#wk-ring');
  link.focus();
  env.doc.dispatchEvent(new Ev('keydown', { key: 'Escape' }));
  ok(env.$('#wk-panel').hidden && env.doc.activeElement === link, 'Escape pressed while reading the page closes the panel and leaves the focus in the page');
  click(env, '#wk-ask');
  env.doc.dispatchEvent(new Ev('keydown', { key: 'Escape', isComposing: true }));
  env.doc.dispatchEvent(new Ev('keydown', { key: 'Escape', keyCode: 229 }));
  ok(!env.$('#wk-panel').hidden, 'Escape that belongs to an input method does not close the panel');
  sound(env);
  // A touch screen: the field is not focused, so no keyboard covers the page.
  const touch = load(home, { coarse: true });
  click(touch, '#wk-ask');
  ok(touch.doc.activeElement === touch.$('#wk-title') && touch.$('#wk-title').getAttribute('tabindex') === '-1', 'on a touch screen the panel opens with the focus on its title');
  click(touch, '#wk-panel [data-wk="close"]');
  click(touch, '#wk-hint');
  await settle(touch);
  click(touch, '#wk-note [data-wk="steps"]');
  ok(touch.doc.activeElement !== touch.$('#wk-input') && held(touch), '"See steps" does not raise the keyboard either');
  const mouse = load(home);
  click(mouse, '#wk-ask');
  ok(mouse.doc.activeElement === mouse.$('#wk-input'), 'with a mouse or trackpad the cursor is in the field');
});

test('what a screen reader is told (M4): one live region outside the panel, each thing once; names that say what they do', async () => {
  const env = load(home);
  const region = env.$('#wk-live');
  eq([region.getAttribute('aria-live'), !!region.closest('#wk-panel'), !!region.closest('#wk-dock'), region.hidden, region.classList.contains('vh')], ['polite', false, false, false, true], 'the live region is polite, outside the panel and the dock, rendered and visually hidden');
  eq([env.$('#wk-log').getAttribute('aria-live'), env.$('#wk-log').getAttribute('role')], [null, 'group'], 'the conversation itself is not a second live region');
  eq(env.$$('[aria-live]').length, 1, 'there is exactly one live region on the page');
  env.$$('.skip').forEach(a => ok(env.$(a.getAttribute('href')), 'skip link target ' + a.getAttribute('href')));
  eq(env.$$('.skip').map(a => a.getAttribute('href')), ['#main', '#wk-ask'], 'two skip links: to the content and to the Agent bar');
  eq([env.$('#wk-dock').getAttribute('role'), !!env.$('#wk-dock').getAttribute('aria-label')], ['region', true], 'the bar is a named region');
  eq([env.$('#wk-add-code').getAttribute('role'), !!env.$('#wk-add-code').getAttribute('aria-label')], ['region', true], 'the code block is a named region');
  click(env, '#wk-hint');
  await advance(env, 100);
  env.WK.ask(env.T.say.bigger);
  click(env, '#wk-ask');
  await flush();
  eq(told(env).filter(t => t === env.T.st.busy).length, 1, 'a request made while one runs is answered aloud: still working');
  eq(env.$$('#wk-log .msg.me').length, 1, 'and it is not in the conversation');
  eq(env.animations.filter(a => a.el.classList.contains('fly')).length, 0, 'no sentence flies for a request that is not taken, or from the bar itself');
  await settle(env);
  const steps = told(env).filter(t => t.startsWith(env.T.doing.read) || t.startsWith(env.T.doing.style));
  eq(steps.length, 2, 'each step was announced once');
  // Copy confirms aloud as well as on the button (N5), on whichever page has a Copy button.
  const cp = load(home);
  const cb = cp.$$('[data-copy]').find(b => !b.hidden);
  if (cb) {
    click(cp, cb);
    await flush();
    await flush();
    eq(told(cp), [cb.getAttribute('data-done')], 'Copy is confirmed in the live region, once');
  }
  // The bar's label while a deep link fills it.
  const fill = load(home);
  const resting = fill.$('#wk-ask').textContent;
  fill.WK.fill('Make it dark', 1);
  eq(fill.$('#wk-ask').getAttribute('aria-label'), resting + ': Make it dark', 'a filled bar keeps its own name in front of the sentence');
  fill.WK.fill('x'.repeat(500), 1);
  eq(fill.$('#wk-input').value.length, 200, 'a filled sentence is cut at 200 characters');
  // The sentence that flies is not text a screen reader can land on.
  const page = load(home, { before: plant });
  click(page, '#t-hide');
  const g = page.$('.fly');
  ok(g && g.getAttribute('aria-hidden') === 'true', 'the flying sentence is hidden from assistive technology');
  await settle(page);
  ok(!page.$('.fly'), 'and is removed when it lands');
});

test('"Read it to me" (M5): the voice is opened inside the tap, a failure is said, Reset and leaving the page stop it', async () => {
  const env = load(home);
  click(env, '#wk-ask');
  env.$('#wk-input').value = env.T.say.read;
  env.$('#wk-form').dispatchEvent(new Ev('submit'));
  eq(env.spoken.filter(u => u !== 'cancel').map(u => u.text), [''], 'an empty utterance is spoken before the handler of the tap returns');
  await settle(env);
  const u = env.spoken.filter(x => x !== 'cancel' && x.text)[0];
  ok(u && typeof u.onend === 'function' && typeof u.onerror === 'function', 'the reading listens for its end and for an error');
  ok(env.$('#wk-log [data-wk="quiet"]'), '"Stop reading" is offered while it reads');
  u.onend();
  ok(!env.$('#wk-log [data-wk="quiet"]'), 'when the reading ends, "Stop reading" leaves');
  await type(env, env.T.say.read);
  await settle(env);
  const u2 = env.spoken.filter(x => x !== 'cancel' && x.text)[1];
  u2.onerror({ error: 'synthesis-failed' });
  eq(answers(env).pop(), env.T.a.voicefail, 'a voice that fails is said, not left silent');
  await type(env, env.T.say.read);
  await settle(env);
  const n = answers(env).length;
  env.spoken.filter(x => x !== 'cancel' && x.text)[2].onerror({ error: 'interrupted' });
  eq(answers(env).length, n, 'being interrupted by Stop is not a failure');
  await type(env, env.T.say.read);
  await settle(env);
  let before = env.spoken.filter(x => x === 'cancel').length;
  click(env, '.foot-btns [data-wk="reset"]');
  ok(env.spoken.filter(x => x === 'cancel').length > before, 'Reset stops the voice');
  before = env.spoken.filter(x => x === 'cancel').length;
  env.win.dispatchEvent(new Ev('pagehide', { bubbles: false }));
  ok(env.spoken.filter(x => x === 'cancel').length > before, 'leaving the page stops the voice');
  await type(env, 'Stop reading');
  await settle(env);
  eq([answers(env), env.$$('#wk-log .tool').length], [[env.T.a.quiet], 0], 'typing "Stop reading" stops the voice and reads nothing');
  const broken = load(home);
  broken.win.speechSynthesis.speak = () => { throw new Error('no voice today'); };
  broken.WK.ask(broken.T.say.read);
  await settle(broken);
  eq([broken.errors, answers(broken).pop(), phase(broken)], [[], broken.T.a.voicefail, 'done'], 'a voice that throws ends the run with the reason');
});

test('storage: refused, full, two tabs, ?reset once; and what "Put the text size back" and a second kept change say', async () => {
  for (const o of [{ storageBlocked: true }, { storageFull: true }]) {
    const env = load(home, Object.assign({ motion: false }, o));
    click(env, '#wk-ask');
    await type(env, env.T.say.bigger + ' ' + env.T.say.keep);
    await settle(env);
    click(env, '#wk-add [data-wk="add-on"]');
    await settle(env);
    eq(answers(env).pop(), env.T.a.kept_visit.replace('{name}', env.T.sc.bigger), 'a browser that stores nothing: the page says so and does not claim the script is kept');
    eq([env.opts.storage, applied(env, 'bigger'), env.errors], [{}, true, []], 'nothing is stored, the change stays for the visit, no error');
  }
  // Two tabs.
  const storage = {};
  const one = load(home, { storage, motion: false }), two = load(home, { storage, motion: false });
  click(one, '#wk-ask');
  await type(one, one.T.say.bigger + ' ' + one.T.say.keep);
  await settle(one);
  click(one, '#wk-add [data-wk="add-on"]');
  await settle(one);
  two.win.dispatchEvent(new Ev('storage', { key: KEY, bubbles: false }));
  ok(applied(two, 'bigger') && two.WK.state().kept.bigger === 1, 'the other tab takes over what was kept');
  two.win.dispatchEvent(new Ev('storage', { key: 'something-else', bubbles: false }));
  click(two, '.foot-btns [data-wk="scripts"]');
  click(two, '#wk-list [data-wk="delete"]');
  one.win.dispatchEvent(new Ev('storage', { key: KEY, bubbles: false }));
  ok(!applied(one, 'bigger'), 'and a delete there arrives here');
  storage[KEY] = '{"k":"abc"}';
  one.win.dispatchEvent(new Ev('storage', { key: null, bubbles: false }));
  eq([one.errors, one.WK.state().kept], [[], {}], 'junk written by another tab is read as nothing');
  // "Put the text size back" with a kept script.
  const kept = load(home, { motion: false, storage: { [KEY]: JSON.stringify({ t: 'auto', k: { bigger: 1 } }) } });
  click(kept, '#wk-ask');
  await type(kept, kept.T.say.normal);
  await settle(kept);
  eq(answers(kept), [kept.T.a.normal_off.replace('{name}', kept.T.sc.bigger)], 'the answer says the kept script was switched off and where to turn it on');
  eq(stored(kept), { t: 'auto', k: { bigger: 0 } }, 'switched off, not deleted');
  // Two changes, one kept: the page says which is still waiting.
  const both = load(home, { motion: false, before: plant });
  click(both, '#wk-ask');
  await type(both, 'Make it dark and hide the sidebar, always');
  await settle(both);
  click(both, '#wk-add [data-wk="add-on"]');
  await settle(both);
  eq(answers(both).pop(), both.T.a.more.replace('{name}', both.T.sc.focus), 'after one of two is kept, the other is named as not kept');
  // ?reset
  const store = { [KEY]: JSON.stringify({ t: 'dark', k: { dark: 1 } }), other: 'stays' };
  const reset = load(home, { storage: store, search: '?reset', hash: '#how' });
  eq([store, reset.afterHead.theme, reset.replaced], [{ other: 'stays' }, null, '/#how'], '?reset removes this website\'s entry only, and takes itself out of the address');
  const noHistory = load(home, { storage: { [KEY]: '{"t":"dark"}' }, search: '?reset', before: () => {} });
  eq(noHistory.errors, [], 'no error');
});

test('small things that are certain from the code: reduced motion later, the menu, the keyboard, the toolbar colour, the shipped strings', async () => {
  const env = load(home, { viewport: { height: 500, offsetTop: 0, scale: 1 } });
  env.setMedia(/prefers-reduced-motion/, true);
  ok(!env.html.classList.contains('motion'), 'Reduce Motion turned on while the page is open takes html.motion away');
  click(env, '#wk-ask');
  await type(env, env.T.say.dark);
  await flush();
  eq([phase(env), env.transitions, env.animations.length], ['done', 0, 0], 'and the next run neither waits, nor cross-fades, nor fades a label');
  env.setMedia(/prefers-reduced-motion/, false);
  ok(env.html.classList.contains('motion'), 'turned off again, motion is back');
  // The header menu.
  const menu = env.$('details.menu');
  menu.setAttribute('open', '');
  click(env, env.$('main h1'));
  ok(!menu.hasAttribute('open'), 'a press outside the menu closes it');
  click(env, '#wk-panel [data-wk="close"]');
  menu.setAttribute('open', '');
  click(env, menu.querySelector('summary'));
  ok(menu.hasAttribute('open'), 'a press on its own button is left to the browser');
  env.doc.dispatchEvent(new Ev('keydown', { key: 'Escape' }));
  ok(!menu.hasAttribute('open') && env.doc.activeElement === menu.querySelector('summary'), 'Escape closes the menu and puts the focus on its button');
  // The keyboard.
  env.win.visualViewport.dispatchEvent(new Ev('scroll', { bubbles: false }));
  eq(env.html.style.getPropertyValue('--kb'), '300px', 'the panel follows the keyboard on scroll of the visual viewport as well as on resize');
  env.win.visualViewport.scale = 2;
  env.win.visualViewport.dispatchEvent(new Ev('resize', { bubbles: false }));
  eq(env.html.style.getPropertyValue('--kb'), '0px', 'a pinch zoom is not a keyboard');
  // The browser's own toolbar colour follows a chosen theme.
  const metas = () => env.$$('meta[name="theme-color"]').map(m => m.getAttribute('content'));
  const [light, dark] = load(home).$$('meta[name="theme-color"]').map(m => m.getAttribute('content'));
  eq(metas(), [dark, dark], 'dark chosen: both toolbar colours are the dark ground');
  choose(env, '#wk-theme-light');
  eq(metas(), [light, light], 'light chosen: both are the light ground');
  choose(env, '#wk-theme-auto');
  eq(metas(), [light, dark], 'auto: each follows the device again');
  ok(/--ground: #f7f3ea/.test(sheet(env)) && light === '#f7f3ea', 'and they are the stylesheet\'s own ground colours');
  // What ships.
  ok(!('_comment' in env.T) && !JSON.stringify(env.T).includes('_comment'), 'notes to translators are not shipped to visitors');
  ok(env.WK.key === KEY && /^wukongmind\./.test(KEY), 'the storage key carries the website\'s name');
  const css = sheet(env);
  ok(/\.ask-in::placeholder\{[^}]*color:var\(--muted\)/.test(css.replace(/\s*([{:;])\s*/g, '$1')), 'the placeholder has a colour of its own');
  ok(/forced-colors: active/.test(css) && /::view-transition\s*\{\s*pointer-events:\s*none/.test(css), 'forced colours are handled, and a cross-fade does not swallow presses');
  ok(env.$('#wk-dock').hasAttribute('data-nosnippet') && env.$('#wk-panel').hasAttribute('data-nosnippet') && env.$$('dialog > [data-nosnippet]').length === 2, 'the bar, the panel and both sheets are kept out of search snippets');
});

test('around the pages: the policy matches the inline script, previews have a picture, 404.html and sitemap.xml are right', async () => {
  const crypto = require('crypto');
  // The address of the website's root: the home page's own address without its language folder.
  const own = (fs.readFileSync(home, 'utf8').match(/<link rel="canonical" href="([^"]+)">/) || [])[1];
  const base = below ? own.slice(0, own.length - below.length - 1) : own;
  ok(!below || own.endsWith('/' + below + '/'), 'a page of another language says so in its address');
  const root = new URL(base).pathname;
  const pagesBuilt = ['index.html', 'privacy/index.html', 'support/index.html', 'terms/index.html', 'developers/index.html'].map(n => path.join(dir, n)).concat(path.join(site, '404.html')).filter(f => fs.existsSync(f));
  eq(pagesBuilt.length, 6, 'home, the four inner pages and 404.html are built');
  for (const file of pagesBuilt) {
    const text = fs.readFileSync(file, 'utf8'), name = path.relative(site, file);
    const inline = text.match(/<script>([\s\S]*?)<\/script>/)[1];
    const csp = (text.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/) || [])[1] || '';
    ok(csp.includes("script-src 'self' 'sha256-" + crypto.createHash('sha256').update(inline, 'utf8').digest('base64') + "'"), name + ': the policy allows exactly the inline head script, by its hash');
    ok(/default-src 'none'/.test(csp) && !/unsafe-inline|unsafe-eval|https?:|\*/.test(csp), name + ': nothing else inline, no other host');
    const env = load(file, { root: [root, site] });
    ok(/(^|; )style-src 'self'(;|$)/.test(csp) && (csp.match(/'sha256-/g) || []).length === 1, name + ': style sheets come from this website only; the one hash in the policy is the head script\'s');
    // The two requests that once added a <style> element: each is a class on <html> now, with its rule in the style sheet.
    click(env, '#wk-ask');
    await type(env, env.T.say.bigger);
    await settle(env);
    await type(env, env.T.say.focus);
    await settle(env);
    ok(applied(env, 'bigger') && applied(env, 'bigger') === env.html.classList.contains(env.WK.S.bigger.c) && env.$$('style').length === 0 && env.$$('[style]').length === 0, name + ': "' + env.T.say.bigger + '" adds no style text to the page');
    for (const id of ['bigger', 'focus']) ok(new RegExp('html\\.' + env.WK.S[id].c + '\\b[^{]*\\{[^}]+\\}').test(fs.readFileSync(path.join(site, 'styles.css'), 'utf8')), name + ': styles.css has the rule of the script "' + id + '"');
    ok(text.indexOf('Content-Security-Policy') < text.indexOf('<script'), name + ': the policy comes before the first script');
    ok(!/\sstyle="|<style/.test(text), name + ': no inline style for the policy to block');
    const pic = (text.match(/<meta property="og:image" content="([^"]+)">/) || [])[1] || '';
    eq(pic, base + 'assets/social-preview.jpg', name + ': the link-preview picture has one address, absolute, under the address of the website');
    ok(/^https:\/\//.test(pic) && fs.existsSync(path.join(site, 'assets', 'social-preview.jpg')) && /<meta name="twitter:card" content="summary_large_image">/.test(text), name + ': and the picture is in the build');
    ok(text.includes('<meta property="og:image:type" content="image/jpeg">'), name + ': and names its type');
    eq([env.errors, !!env.WK.ok], [[], true], name + ': the bar starts');
  }
  ok(fs.existsSync(path.join(site, 'assets', 'icon-32.png')), 'the small icon is in the build');
  eq(fs.readdirSync(path.join(site, 'assets')).filter(n => /^social-preview/.test(n)), ['social-preview.jpg'], 'one link-preview picture, not two');
  const homeText = fs.readFileSync(home, 'utf8');
  const ld = JSON.parse(homeText.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  eq(Object.keys(ld).filter(k => /^(author|creator|publisher|aggregateRating|review|offers|price|award)/i.test(k)), [], 'structured data names no author, rating or price');
  ok(ld['@type'] === 'SoftwareApplication' && ld.isAccessibleForFree === true && /^Copyright \d{4} /.test(ld.copyrightNotice), 'it is the app, free, with the copyright line of NOTICE');
  // 404.html
  const nf = fs.readFileSync(path.join(site, '404.html'), 'utf8');
  const refs = [...nf.matchAll(/\s(?:href|src)="([^"]*)"/g)].map(m => m[1]);
  eq(refs.filter(u => !(u.startsWith(root) || u.startsWith('#') || /^(https?:|mailto:)/.test(u))), [], '404.html: every address starts at the root of the website, because the page is shown at any depth');
  ok(/<meta name="robots" content="noindex">/.test(nf) && !/rel="canonical"|<link rel="alternate"/.test(nf) && !/aria-current/.test(nf), '404.html is not indexed, has no canonical address, names no other version of itself and marks no page as current');
  for (const u of refs.filter(u => u.startsWith(root))) ok(fs.existsSync(path.join(site, u.slice(root.length).split('#')[0], /\.\w+$/.test(u.split('#')[0]) ? '' : 'index.html')), '404.html links to something that exists: ' + u);
  // With more than one language the frame has links to the other languages. On this page they lead to each language's home page.
  const tongues = [...nf.matchAll(/<a href="([^"]*)" hreflang="[^"]+"/g)].map(m => m[1]);
  eq(tongues.filter(u => !(u === root || /^[\w-]+\/$/.test(u.slice(root.length)))), [], '404.html: a link to another language leads to that language\'s home page');
  const nfEnv = load(path.join(site, '404.html'), { root: [root, site] });
  eq([nfEnv.errors, !!nfEnv.WK.ok, nfEnv.$$('main h1').length], [[], true, 1], '404.html runs the same bar and has one headline');
  // sitemap.xml
  const map = fs.readFileSync(path.join(site, 'sitemap.xml'), 'utf8');
  const locs = [...map.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
  ok(locs.length >= 3 && locs.every(u => fs.existsSync(path.join(site, new URL(u).pathname.slice(root.length), 'index.html'))) && !locs.some(u => /404/.test(u)), 'sitemap.xml lists built pages only, and not 404.html');
  eq(new Set(locs).size, locs.length, 'each once');
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    const before = checks;
    try {
      await t.fn();
      console.log('  pass  ' + t.name + ' (' + (checks - before) + ' checks)');
    } catch (e) {
      failed++;
      console.log('  FAIL  ' + t.name + '\n      ' + (e.stack && !/^Error: /.test(String(e)) ? e.stack : e.message));
    }
  }
  console.log('domtest: ' + tests.length + ' scenarios, ' + checks + ' checks, ' + failed + ' failed' + (failed ? '' : ' — all passed'));
  process.exit(failed ? 1 : 0);
})();

// ---------------------------------------------------------------------------------------------------------
// The developers page (/developers/). These are registered after the runner above has started: it has
// stopped at its first await by now and walks `tests` as it grows, so they run last and are counted.
// ---------------------------------------------------------------------------------------------------------
const dev = pageOf('developers');

test('developers: the page is complete without a script, and every table names its head', async () => {
  const off = load(dev, { skip: ['site.js'] });
  ok(!off.html.classList.contains('js'), 'site.js did not load: html.js is taken away');
  eq(off.$$('main h1').length, 1, 'one h1');
  const sections = ['loop', 'example', 'tools', 'safety', 'providers', 'build', 'extension', 'site'];
  eq(off.$$('main section').map(s => s.getAttribute('id')), sections, 'the eight sections, in order');
  eq(off.$$('.dv-toc a').map(a => a.getAttribute('href')), sections.map(s => '#' + s), 'the contents list links each of them');
  sections.forEach(id => ok(off.$('#' + id + ' h2') && off.$('#' + id + ' [data-sum]'), id + ': a heading and a summary sentence'));
  ok(off.$$('[data-copy]').length >= 6 && off.$$('[data-copy]').every(b => b.hidden), 'with no script the Copy buttons stay hidden; the code is on the page');
  ok(off.$$('main details').every(d => d.querySelector('summary')) && off.$$('main details').length >= 2, 'the long reference blocks are details with a summary');
  const tables = off.$$('main table');
  eq(tables.length, 5, 'five tables: tools, switches, providers, where things go, CI');
  for (const t of tables) {
    const name = t.getAttribute('aria-labelledby');
    ok(t.getAttribute('role') === 'table' && off.$('#' + name), 'table ' + name + ': keeps its role when it is stacked, and has a name');
    const heads = t.querySelectorAll('thead th').length;
    ok(heads >= 2 && t.querySelectorAll('thead th').every(h => h.getAttribute('role') === 'columnheader' && h.textContent.trim()), name + ': column heads');
    for (const row of t.querySelectorAll('tbody tr')) {
      const cells = row.querySelectorAll('th, td');
      ok(row.getAttribute('role') === 'row' && cells.every(c => c.getAttribute('role')), name + ': every row and cell has a role');
      ok(cells.length === heads || (cells.length === 1 && cells[0].getAttribute('colspan') === String(heads)), name + ': a row has one cell per column, or is a group heading across all');
      ok(cells.every(c => c.textContent.trim()), name + ': no empty cell, so a stacked row reads without its head');
    }
  }
  const rows = off.$$('#tools tbody tr').filter(r => r.querySelector('code'));
  ok(rows.length >= 30, 'the tools table lists the tools (' + rows.length + ')');
  for (const r of rows) {
    const a = r.querySelector('th a');
    ok(/\/blob\/main\/WukongMind\/[\w+]+\.swift#L\d+$/.test(a.getAttribute('href')), a.textContent + ': the name links to a line of a Swift file');
    eq(r.querySelectorAll('td').length, 2, a.textContent + ': what it does, and whether it asks');
  }
  const bold = off.$$('#tools .dv-yes').map(b => b.closest('tr').querySelector('code').textContent);
  ok(bold.includes('cookies_get') && bold.includes('http_request') && bold.includes('script_save') && !bold.includes('run_js') && !bold.includes('read_page'), 'the tools in bold are the ones that ask');
  ok(off.$$('main a.dv-s').length > 100 && off.$$('main a.dv-s').every(a => a.getAttribute('href').includes('/blob/main/') && a.textContent.trim()), 'every source link names a file of the repository');
  const lines = off.$$('.dv-lines .dv-ln').map(p => p.textContent).join('\n').split('\n');
  ok(lines[0] === '// ==UserScript==' && lines.includes('// ==/UserScript==') && lines.includes('// ==WukongCSS=='), 'the annotated script starts with its header and has its CSS block');
  eq(off.$$('.dv-lines > li').filter(li => !li.querySelector('p a')).length, 0, 'every annotated line has a source');
});

test('developers: Copy copies exactly what is shown', async () => {
  const env = load(dev);
  eq([env.errors, env.WK.err], [[], undefined], 'no script error');
  const shown = env.$$('#build pre.code, #extension pre.code');
  const buttons = env.$$('#build [data-copy], #extension [data-copy]');
  eq(buttons.length, shown.length, 'one Copy button for each block of commands');
  for (let i = 0; i < buttons.length; i++) {
    const b = buttons[i], label = b.textContent;
    ok(!b.hidden, 'shown when the clipboard is there');
    eq(b.getAttribute('data-copy'), shown[i].textContent, 'block ' + (i + 1) + ': the text copied is the text shown');
    click(env, b);
    await flush();
    eq(env.clip.pop(), shown[i].textContent, 'block ' + (i + 1) + ': it reaches the clipboard');
    eq(b.textContent, b.getAttribute('data-done'), 'the button confirms');
    await advance(env, 1700);
    eq(b.textContent, label, 'and returns to its label');
  }
  const whole = env.$('#example [data-copy]').getAttribute('data-copy');
  eq(whole.replace(/\n$/, ''), env.$$('.dv-lines .dv-ln').map(p => p.textContent).join('\n'), 'the whole script copied is the annotated lines, in order');
  const none = load(dev, { clipboard: false });
  ok(none.$$('[data-copy]').every(b => b.hidden) && !none.errors.length, 'without a clipboard there is no Copy button and no error');
});

test('developers: the page runs the same bar as the others, and its summary is its own sections', async () => {
  for (const motion of [true, false]) {
    const env = load(dev, { motion });
    eq([env.errors, env.WK.err], [[], undefined], 'no script error');
    ok(env.WK.ok && env.html.classList.contains('js'), 'the bar started');
    click(env, '#wk-ask');
    await type(env, env.T.say.dark + ' ' + env.T.say.focus);
    await settle(env);
    eq(env.html.getAttribute('data-theme'), 'dark', 'dark');
    ok(answers(env).join(' ').includes(env.T.a.focus0), 'says there is nothing to hide');
    await type(env, env.T.say.sum);
    await settle(env);
    const links = env.$$('#wk-log .card a').map(a => a.getAttribute('href'));
    ok(links.length >= 2 && links.every(h => env.$(h) && env.$(h).closest('main')), 'a summary of its own headings, each link with a target on this page');
    await type(env, env.T.say.keep);
    await settle(env);
    click(env, '#wk-add [data-wk="add-on"]');
    await settle(env);
    eq(load(home, { storage: env.opts.storage }).afterHead.theme, 'dark', 'what is kept here holds on the home page too');
  }
  // The Questions are on the home page, and so are their patterns (build.py leaves agent.kw.faq out of every other page).
  // Asked here, a Question of the home page gets the honest fallback, as it did when the patterns were in this page too.
  const there = load(home), here = load(dev);
  const asked = there.$('#faq-cost summary').textContent.replace(/\s+/g, ' ').trim();
  eq([there.WK.read(asked), Object.keys(here.T.kw.faq), Object.keys(here.T.kw).sort()], ['faq:cost', [], Object.keys(there.T.kw).sort()], 'this page has every pattern but the Questions\'');
  click(here, '#wk-ask');
  await type(here, asked);
  await settle(here);
  eq([answers(here), here.WK.state().live, here.errors], [[here.T.a.unknown], [], []], 'a Question typed on a page without the Questions: the fallback, nothing changed, no error');
  const homeEnv = load(home);
  const link = homeEnv.$$('#source a').filter(a => a.getAttribute('href') === 'developers/');
  eq(link.length, 1, 'the home page links here once from its source section');
  ok(homeEnv.$$('.nav a, .menu-box a').some(a => a.getAttribute('href') === 'developers/'), 'and from its navigation');
});

test('developers: "On this page, so far" lists what this visit asked of the page and what is stored', async () => {
  const env = load(dev);
  const list = () => texts(env.$('#wk-audit').children), kept = () => env.$('#wk-audit-store').textContent;
  const at = name => env.$('#wk-audit-store').getAttribute('data-' + name);
  ok(env.$('#site #wk-audit') && env.$('#site #wk-audit-store'), 'the list is in the section about this website');
  // The page's script and this file's row() read the same attributes, so a missing one would agree with itself.
  for (const name of ['none', 'row', 'row1', 'row0', 'done', 'stopped', 'kept', 'failed']) ok((env.$('#wk-audit').getAttribute('data-' + name) || '').trim(), 'the list has its sentence data-' + name);
  for (const name of ['none', 'theme', 'scripts', 'both']) ok((at(name) || '').trim(), 'the line about storage has its sentence data-' + name);
  eq(['row', 'row1', 'row0'].map(name => /\{text\}/.test(env.$('#wk-audit').getAttribute('data-' + name)) && /\{result\}/.test(env.$('#wk-audit').getAttribute('data-' + name))), [true, true, true], 'each row names the request and how it ended');
  eq([list(), kept()], [[env.$('#wk-audit').getAttribute('data-none')], at('none')], 'nothing asked, nothing stored');
  click(env, '#wk-ask');
  await type(env, env.T.say.dark);
  await settle(env);
  eq(list(), [row(env, env.T.say.dark, 2, 'done')], 'a finished request with its steps');
  eq(kept(), at('none'), 'a change that is not kept stores nothing');
  await type(env, 'Book me a flight to Chengdu');
  await settle(env);
  eq(list().pop(), row(env, 'Book me a flight to Chengdu', 0, 'done'), 'a sentence that matched nothing: no steps');
  // A visitor's sentence that contains the template's own marks is shown as typed.
  await type(env, 'what is {n} and {result}?');
  await settle(env);
  eq(list().pop(), env.$('#wk-audit').getAttribute('data-row0').replace('{text}', 'what is {n} and {result}?').replace(/\{result\}$/, env.$('#wk-audit').getAttribute('data-done')), 'the sentence is not rewritten');
  await type(env, env.T.say.keep);
  await settle(env);
  click(env, '#wk-add [data-wk="add-on"]');
  await settle(env);
  eq(list().pop(), row(env, env.T.say.keep, 1, 'kept'), 'a kept request says so');
  eq(kept(), at('both'), 'and the line under the list names what is stored');
  click(env, '.foot-btns [data-wk="reset"]');
  await settle(env);
  eq([list(), kept()], [[env.$('#wk-audit').getAttribute('data-none')], at('none')], 'Reset empties the list and the storage line');
  choose(env, '#wk-theme-dark');
  eq(kept(), at('theme'), 'a theme chosen in the footer is named as stored');
  // A run that is stopped.
  const slow = load(dev);
  click(slow, '#wk-ask');
  await type(slow, slow.T.say.long);
  await advance(slow, 2000);
  click(slow, '#wk-stop');
  await settle(slow);
  eq(texts(slow.$('#wk-audit').children), [row(slow, slow.T.say.long, 2, 'stopped')], 'a stopped run is listed as stopped by the visitor');
  eq([env.errors, slow.errors, env.WK.err, slow.WK.err], [[], [], undefined, undefined], 'no script error');
  ok(load(dev, { skip: ['site.js'] }).$('#wk-audit').closest('.js-only'), 'without scripts the list is not shown');
});

test('developers: the seven points of the bar\'s scenarios that "On this page, so far" must show, on the page that has the list', async () => {
  // The same steps as the bar's scenarios above, pressed on the Developers page, each followed by the same check.
  ok(!load(home).$('#wk-audit') && load(dev).$('#wk-audit'), 'the list is on the Developers page and not on the home page');
  audited.clear();
  const env = load(dev);
  click(env, '#wk-hint');
  await settle(env);
  audit(env, 'dark');
  await type(env, env.T.say.keep);
  await settle(env);
  click(env, '#wk-add [data-wk="add-on"]');
  await settle(env);
  audit(env, 'kept');
  click(env, '.foot-btns [data-wk="reset"]');
  await settle(env);
  audit(env, 'reset');
  for (const motion of [true, false]) {
    const slow = load(dev, { motion });
    click(slow, '#wk-ask');
    await type(slow, slow.T.say.long);
    await advance(slow, 2000);
    click(slow, '#wk-stop');
    await settle(slow);
    audit(slow, 'stopped');
  }
  const pick = load(dev, { dark: false });
  choose(pick, '#wk-theme-dark');
  audit(pick, 'theme');
  for (const text of ['Book me a flight to Chengdu', 'asdf', '$&', '{n} {result} {text}']) {
    const free = load(dev);
    click(free, '#wk-ask');
    await type(free, text);
    await settle(free);
    audit(free, 'unknown', text);
  }
  const torn = load(dev);
  click(torn, '#wk-ask');
  torn.WK.css = () => { throw new Error('boom'); };
  await type(torn, torn.T.say.bigger + ' ' + torn.T.say.keep);
  await settle(torn);
  audit(torn, 'failed', torn.T.say.bigger + ' ' + torn.T.say.keep);
  ok(snap(torn).audit.pop() !== row(torn, torn.T.say.bigger + ' ' + torn.T.say.keep, 2, 'done'), 'a run an error ended is not listed as finished');
  eq(Array.from(audited).sort(), Object.keys(AUDIT).sort(), 'every one of the seven points was checked on a page that has the list');
  eq([env.errors, env.WK.err], [[], undefined], 'no script error');
});
