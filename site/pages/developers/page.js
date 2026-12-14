/* WukongMind website: the Developers page only. site.js owns the Agent bar and the page's state; this file
   lists, under "How this page is kept honest", what the visitor has asked of this page since it was opened
   and what this website has stored in the browser. Without it the page is complete. */
(function () {
  'use strict';
  var d = document, W = window.WK;
  if (!W || !W.ok) return;
  try {
    var list = d.getElementById('wk-audit'), store = d.getElementById('wk-audit-store'), jobs = [];
    if (!list || !store) return;
    var draw = function () {
      list.textContent = '';
      (jobs.length ? jobs : [0]).forEach(function (j) {
        var li = d.createElement('li');
        // One pass over the template: a visitor's sentence that itself contains {n} or {result} stays as typed.
        var vals = j && { text: j.text, n: j.n, result: list.getAttribute(j.failed ? 'data-failed' : j.stopped ? 'data-stopped' : j.kept ? 'data-kept' : 'data-done') };
        li.textContent = j ? list.getAttribute(j.n > 1 ? 'data-row' : 'data-row' + j.n).replace(/\{(text|n|result)\}/g, function (_, k) { return vals[k]; }) : list.getAttribute('data-none');
        list.appendChild(li);
      });
    };
    var stored = function (s) {
      var t = s.stored != 'auto', k = Object.keys(s.kept).length;
      store.textContent = store.getAttribute(t && k ? 'data-both' : t ? 'data-theme' : k ? 'data-scripts' : 'data-none');
    };
    d.addEventListener('wk:run', function (e) {
      if (jobs.indexOf(e.detail) < 0) jobs.push(e.detail);
      draw();
    });
    d.addEventListener('wk:state', function (e) { stored(e.detail); });
    d.addEventListener('wk:reset', function () { jobs = []; draw(); });
    stored(W.state());
  } catch (e) { W.err = e; }
})();
