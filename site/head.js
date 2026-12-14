// Runs in <head>, before first paint, on every page (build.py inlines it).
// It marks the document as scripted (html.js) and as allowed to move (html.motion, never with
// reduced motion), applies the theme the visitor chose and the scripts they kept, and keeps the
// one registry of what a script on this website is. If site.js has not started by the time the
// page is parsed (it did not load, or it threw), html.js is taken away and the static page shows.
//
// Local storage is read as hostile input: the origin is shared with other websites of the same
// account, so anything may be under the key. Only "light" or "dark" is taken as a theme, and
// only the names in S with the value 1 or 0 are taken as kept scripts, into an object made here.
// Nothing read from storage is ever used as a property name, as HTML or as code.
!function (d, h, W, C, id) {
  h = d.documentElement;
  h.className = 'js';
  // The browser's own toolbar colour for a chosen theme: the --ground token of styles.css (the build compares them).
  C = { light: '#f7f3ea', dark: '#14110e' };
  // S: every script this website can keep. t = a theme it sets, c = a class it puts on <html>. The rule each class
  // switches on is in styles.css ("Scripts this website can keep"): no style text is ever added to a page, so the
  // Content-Security-Policy allows none, and a kept script looks the same on reload as when it was made.
  W = window.WK = { key: 'wukongmind.site', t: 'auto', k: {}, S: {
    dark: { t: 'dark' }, light: { t: 'light' },
    bigger: { c: 'wk-s-bigger' },
    focus: { c: 'wk-s-focus' }
  } };
  W.paint = function (t, m, i) {
    t == 'light' || t == 'dark' ? h.setAttribute('data-theme', t) : h.removeAttribute('data-theme');
    m = d.querySelectorAll('meta[name="theme-color"]');
    for (i = 0; i < m.length; i++) m[i].setAttribute('content', C[t] || C[i ? 'dark' : 'light']);
  };
  W.css = function (id, on) { h.classList.toggle(W.S[id].c, !!on); };
  // Reads what is stored into WK.t and WK.k. Never throws; anything unexpected reads as nothing.
  W.load = function (s, id) {
    W.t = 'auto';
    W.k = {};
    try {
      s = JSON.parse(localStorage.getItem(W.key));
      if (!s || typeof s != 'object') return;
      if (s.t === 'light' || s.t === 'dark') W.t = s.t;
      if (s.k && typeof s.k == 'object') for (id in W.S) if (Object.prototype.hasOwnProperty.call(s.k, id) && (s.k[id] === 1 || s.k[id] === 0)) W.k[id] = s.k[id];
    } catch (e) {}
  };
  try {
    matchMedia('(prefers-reduced-motion: reduce)').matches || h.classList.add('motion');
  } catch (e) {}
  try {
    // ?reset clears what is stored, once: the word is taken out of the address so a reload or a shared link does not clear again.
    if (/[?&]reset\b/.test(location.search)) {
      localStorage.removeItem(W.key);
      history.replaceState(null, '', location.pathname + location.hash);
    }
  } catch (e) {}
  W.load();
  W.paint(W.t);
  for (id in W.S) W.k[id] == 1 && W.S[id].c && W.css(id, 1);
  d.addEventListener('DOMContentLoaded', function () { W.ok || h.classList.remove('js', 'motion'); });
}(document);
