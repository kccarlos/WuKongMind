/* WukongMind website: the home page only. site.js owns the Agent bar, the panel and the page's state; this
   file listens to what happened there and shows it on the page. Without it every section is complete. */
(function () {
  'use strict';
  var d = document, W = window.WK;
  if (!W || !W.ok) return;
  try {
    var $ = function (s, r) { return (r || d).querySelector(s); };
    var $$ = function (s, r) { return [].slice.call((r || d).querySelectorAll(s)); };

    // --- Before and after in one picture: the range input is the control, the picture follows it ---
    var slide = function (r) {
      r.parentNode.style.setProperty('--pos', r.value + '%');
      r.setAttribute('aria-valuetext', r.getAttribute('data-text').replace('{n}', r.value));
    };
    $$('.cmp-range').forEach(slide);
    d.addEventListener('input', function (e) { if (e.target.classList.contains('cmp-range')) slide(e.target); });

    // --- "You did this here": a step of the page gets its seal once the visitor has done that step ---
    var did = function (id) { $$('[data-did="' + id + '"]').forEach(function (x) { x.hidden = false; }); };
    d.addEventListener('wk:run', function (e) {
      var j = e.detail;
      did(1);
      if (j.n && !j.stopped) did(2);
      if (j.changed.length) did(3);
      if (j.kept) did(4);
      if (j.stopped) did('stop');
    });
    d.addEventListener('wk:reset', function () {
      $$('[data-did]').forEach(function (x) { x.hidden = true; });
    });

    // --- A link to one request puts its sentence in the bar. It is never sent for the visitor. ---
    var linked = function () {
      var b = /^#ask-[\w-]+$/.test(location.hash) && $(location.hash + ' [data-ask]');
      if (b) W.fill(b.getAttribute('data-ask'), 1);
    };
    addEventListener('hashchange', linked);
    linked();
  } catch (e) { W.err = e; }
})();
