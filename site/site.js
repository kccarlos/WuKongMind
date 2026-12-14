/* WukongMind website, every page: the glass browser bar, the Agent panel and its two sheets.

   The bar is a demo of the app's Agent that calls no AI, and it says so on screen. A request is
   read by its words (the patterns are per-language data, meta.json "agent.kw" and "agent.kw.faq";
   scripts/site/matcher-corpus.json is what they must read), its steps are listed as they run,
   and a change lasts until reload unless the visitor reads the script and adds it.

   State, one source of truth (window.WK, started by head.js before first paint):
     WK.t   the theme the visitor chose: auto | light | dark          (stored)
     WK.k   the scripts the visitor kept: id → 1 on, 0 off            (stored; ids only, never code)
     live   changes made in this visit and not kept: id → 1           (never stored)
   A theme script (dark, light) is on exactly when WK.t is its theme, so the theme control in the
   footer, the request "Make it dark" and the Scripts list can never disagree.

   A run is a small state machine; enter() is the only place that changes its state:

     idle ──request──▶ working ──steps finish──▶ done ──┐        (an answer with no step goes back to idle)
                         │  ├──Stop────────────▶ stopped ┤
                         │  ├──a step throws───▶ failed ─┤── next request ──▶ working
                         │  └──asks to keep──▶ asking ───┤
                         │        ├─ Add…  ──▶ kept ─────┘
                         │        └─ Cancel ─▶ done
                         └── a second request while working or asking is told "still working" and dropped
     Reset, from any state ──▶ idle

   state     bar ring   status line         Stop     announced once in #wk-live
   idle      idle       hidden              hidden   the answer, when a request needed no step
   working   turning    "Working"           shown    each step as it starts
   asking    question   "Waiting for you"   hidden   nothing: the sheet is a modal dialog and names itself
   done      check      "Done · n steps"    hidden   the answer
   kept      check      "Done · n steps"    hidden   what was kept
   stopped   faint      "Stopped"           hidden   "Stopped. Nothing else ran."
   failed    warning    "Something went…"   hidden   what went wrong and how to put it back
   After done, kept, stopped and failed the bar ring rests (idle) 1.2 s later; the status line stays.

   Focus never falls to <body>: whatever hides or removes the focused element puts the focus on
   the bar (panel closed) or in the panel (open). See gone() and rest().

   If anything here throws while starting, html.js is removed and the page is the static document. */
(function () {
  'use strict';
  var d = document, h = d.documentElement, W = window.WK;
  if (!W) return;
  try {
    var $ = function (s, r) { return (r || d).querySelector(s); };
    var $$ = function (s, r) { return [].slice.call((r || d).querySelectorAll(s)); };
    var T = JSON.parse($('#wk-i18n').textContent);
    var media = function (q) { try { return matchMedia(q); } catch (e) { return null; } };
    var wide = media('(min-width: 81.25em)'), coarse = media('(pointer: coarse)'), calm = media('(prefers-reduced-motion: reduce)');
    var panel = $('#wk-panel'), log = $('#wk-log'), input = $('#wk-input'), askBtn = $('#wk-ask'), ringBtn = $('#wk-ring');
    var statusBox = $('#wk-status'), note = $('#wk-note'), liveBox = $('#wk-live'), addSheet = $('#wk-add'), listSheet = $('#wk-scripts');
    var askLabel = askBtn.textContent, ringLabel = ringBtn.getAttribute('aria-label');
    var live = {}, phase = 'idle', seq = 0, job = null, cur = null, pending = null, opener = null, pressed = null;
    // ran: a request was made in this visit. flash: the result line of a run that left the panel closed.
    var ran = 0, flash = '', brief = '', idleT = 0, moving = 0;

    var el = function (tag, cls, text) {
      var e = d.createElement(tag);
      if (cls) e.className = cls;
      if (text != null) e.textContent = text;
      return e;
    };
    var button = function (b, act, value) {
      b.type = 'button';
      if (act) b.setAttribute('data-wk', act);
      if (value) b.value = value;
      return b;
    };
    var f = function (s, o) { return s.replace(/\{(\w+)\}/g, function (_, k) { return o[k]; }); };
    var names = function (o) { return Object.keys(o); };
    var emit = function (name, detail) { d.dispatchEvent(new CustomEvent(name, { detail: detail })); };
    var motion = function () { return h.classList.contains('motion'); };
    var busy = function () { return phase == 'working' || phase == 'asking'; };

    // --- State ---
    var theme = function () { return live.dark ? 'dark' : live.light ? 'light' : W.t; };
    var shown = function () { var m = theme() == 'auto' && media('(prefers-color-scheme: dark)'); return theme() != 'auto' ? theme() : m && m.matches ? 'dark' : 'light'; };
    var other = function () { return shown() == 'dark' ? 'light' : 'dark'; };
    var on = function (id) { return W.S[id].t ? W.t == id : W.k[id] == 1; };
    var applied = function (id) { return W.S[id].t ? theme() == id : !!live[id] || W.k[id] == 1; };
    // Writes what is kept. False when this browser refuses, so the page can say that nothing was stored.
    var save = function () {
      try {
        W.t == 'auto' && !names(W.k).length ? localStorage.removeItem(W.key) : localStorage.setItem(W.key, JSON.stringify({ t: W.t, k: W.k }));
        return true;
      } catch (e) { return false; }
    };
    W.state = function () { return { theme: theme(), stored: W.t, live: names(live), kept: Object.assign({}, W.k), running: busy(), phase: phase }; };

    // --- Focus ---
    // True when an element can no longer hold the focus: removed, hidden, hidden by the "No distractions" script, or in the bar while the panel covers it.
    var gone = function (e) {
      return !e || !e.closest || !d.contains(e) || !!e.closest('[hidden]') || applied('focus') && !!e.closest('[data-clutter],[data-deco]') || !panel.hidden && !!e.closest('#wk-dock');
    };
    var rest = function () { (panel.hidden ? askBtn : coarse && coarse.matches ? $('#wk-title') : input).focus(); };
    // Runs a redraw; if it took away the element that had the focus, the focus is put somewhere that exists.
    var holding = function (draw) {
      var a = d.activeElement, now;
      draw();
      now = d.activeElement;
      if (a && a != d.body && gone(a) && (!now || now == a || now == d.body || gone(now))) rest();
    };

    // --- The bar: its label, its note, and what screen readers are told ---
    var tell = function (text) { liveBox.appendChild(el('p', '', text)); };
    var fill = function (text) {
      askBtn.textContent = text || askLabel;
      text ? askBtn.setAttribute('aria-label', askLabel + ': ' + text) : askBtn.removeAttribute('aria-label');
    };
    // The note above the bar is one of: a first-visit hint, the run in progress with Stop, the result of a run
    // that left the panel closed, or the count of changes not kept.
    var drawNote = function () {
      var n = names(live).length, work = phase == 'working';
      var hint = !ran && !n && panel.hidden && W.t == 'auto' && !names(W.k).length;
      var text = work ? T.st.working : flash || (n ? f(n > 1 ? T.st.note_n : T.st.note_1, { n: n }) : hint ? note.getAttribute('data-hint') : '');
      note.hidden = !text || phase == 'asking';
      $('#wk-note-text').textContent = text;
      $('#wk-hint').hidden = !hint || work;
      $('[data-wk="stop"]', note).hidden = !work;
      $('[data-wk="steps"]', note).hidden = work || !flash;
      $('[data-wk="undo"]', note).hidden = $('[data-wk="keep"]', note).hidden = work || !n;
    };
    var refresh = function () {
      holding(function () {
        W.paint(theme());
        for (var id in W.S) W.S[id].c && W.css(id, applied(id));
        $$('input[name="wk-theme"]').forEach(function (r) { r.checked = r.value == theme(); });
        chips();
        drawList();
        drawNote();
      });
      emit('wk:state', W.state());
    };
    // A change of the whole page cross-fades where the browser can, one fade at a time; everywhere else it is instant.
    // It never throws: a redraw that fails ends the run as failed.
    var change = function () {
      var draw = function () { try { refresh(); } catch (e) { fail(e); } }, t, over = function () { moving = 0; };
      if (!motion() || !d.startViewTransition || moving) return draw();
      t = d.startViewTransition(draw);
      if (t && t.finished) {
        moving = 1;
        t.finished.then(over, over);
        t.ready.catch(over);
      }
    };
    // The ring has the app's states: idle, working, asking, done, failed, off. Only the status ring turns.
    var RING = { idle: 'idle', working: 'working', asking: 'asking', done: 'done', kept: 'done', stopped: 'off', failed: 'failed' };
    var enter = function (to, text) {
      phase = to;
      clearTimeout(idleT);
      ringBtn.setAttribute('data-ring', RING[to]);
      ringBtn.setAttribute('aria-label', ringLabel + (text ? ', ' + text : ''));
      statusBox.setAttribute('data-ring', RING[to]);
      statusBox.hidden = !text;
      $('#wk-status-text').textContent = text || '';
      if (!busy()) {
        fill('');
        if (to != 'idle') idleT = setTimeout(function () { ringBtn.setAttribute('data-ring', 'idle'); }, 1200);
      }
      holding(function () {
        $('#wk-stop').hidden = to != 'working';
        drawNote();
      });
    };

    // --- Panel ---
    var side = function () { h.classList.toggle('wk-side', !panel.hidden && !!wide && wide.matches); };
    // Where the focus goes back to: the control just pressed (Safari does not focus a button on a click), else the focused element.
    var from = function () { var a = pressed || d.activeElement; return a == d.body ? null : a; };
    var open = function (focus) {
      if (panel.hidden) {
        opener = from();
        panel.hidden = false;
        h.classList.add('wk-open');
        side();
        askBtn.setAttribute('aria-expanded', 'true');
        flash = '';
        drawNote();
      }
      // On a touch screen the field is not focused, so the keyboard does not cover the page that is about to change.
      if (focus || gone(d.activeElement)) rest();
    };
    var close = function () {
      if (panel.hidden) return;
      var a = d.activeElement, inside = !a || a == d.body || panel.contains(a);
      panel.hidden = true;
      h.classList.remove('wk-open');
      side();
      askBtn.setAttribute('aria-expanded', 'false');
      drawNote();
      if (inside) (gone(opener) ? askBtn : opener).focus();
    };
    var add = function (node) {
      $('#wk-empty').hidden = true;
      log.appendChild(node);
      log.scrollTop = log.scrollHeight;
      return node;
    };
    // short: what the bar shows of this answer when the panel stayed closed.
    var say = function (text, short) {
      brief = short || text;
      tell(text);
      return add(el('p', 'msg', text));
    };
    var tool = function (name, detail) {
      cur = el('div', 'tool');
      cur.name = name;
      cur.setAttribute('data-ring', 'working');
      cur.setAttribute('data-still', '');
      cur.appendChild($('svg', ringBtn).cloneNode(true));
      cur.appendChild(el('span', 'tool-n', T.doing[name]));
      cur.appendChild(el('span', 'tool-d', detail || ''));
      // The step's name takes the bar's label; it fades in, in the time of a press, so the change is seen.
      if (motion() && askBtn.animate) askBtn.animate([{ opacity: .3 }, { opacity: 1 }], { duration: 120 });
      fill(T.doing[name]);
      tell(T.doing[name] + (detail ? ', ' + detail : ''));
      return add(cur);
    };
    var settleRow = function (row, state, detail) {
      row.setAttribute('data-ring', state);
      if (state == 'done') $('.tool-n', row).textContent = T.tool[row.name];
      if (detail != null) $('.tool-d', row).textContent = detail;
    };
    var wait = function (ms, real) { return new Promise(function (r) { motion() || real ? setTimeout(r, ms) : r(); }); };

    // --- Reading a request: pure, no page and no state. WK.read(text) is what the corpus tests ---
    var rx = {}, pattern = function (id, faq) { return rx[id + faq] || (rx[id + faq] = new RegExp(faq ? T.kw.faq[id] : T.kw[id], 'i')); };
    // Of two readings that exclude each other ("Make it dark, it is too bright"): a strong phrase (the pattern's first
    // group) anywhere in the sentence beats a plain word, and of two equals the longer match wins.
    var weight = function (id, t) {
      var re = new RegExp(T.kw[id], 'gi'), m, w = 0;
      while ((m = re.exec(t)) && m[0]) w = Math.max(w, (m[1] ? 1000 : 0) + m[0].length);
      return w;
    };
    var either = function (a, b, t) {
      var x = weight(a, t), y = weight(b, t);
      return y > x ? b : x ? a : 0;
    };
    var read = function (text) {
      var t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, 200), r = { text: t, kind: 'unknown', ids: [], keep: false, faq: [] };
      var m = function (id) { return pattern(id).test(t); }, talk;
      if (!t) return r;
      if (m('quiet')) r.kind = 'quiet';
      // A refusal ("Don't make it dark") asks for nothing.
      if (r.kind == 'quiet' || m('no')) return r;
      talk = m('sum') ? 'sum' : m('read') ? 'read' : 0;
      r.faq = names(T.kw.faq).filter(function (k) { return pattern(k, 1).test(t); });
      // A question changes nothing: it gets the page's own answer, a summary, or the honest "unknown".
      if (m('q') && !m('ask')) r.kind = talk == 'sum' ? 'sum' : r.faq.length ? 'faq' : 'unknown';
      else if (m('undo')) r.kind = 'undo';
      else {
        r.ids = [either('dark', 'light', t), either('bigger', 'normal', t), m('focus') ? 'focus' : 0].filter(Boolean);
        // "Summarize the dark mode section" is a summary; only "… and …" makes it two requests.
        if (talk && !m('and')) r.ids = [];
        r.keep = !!r.ids.length && m('keep');
        r.kind = r.ids.length ? 'change' : talk || (m('keep') ? 'keep' : m('long') ? 'long' : r.faq.length ? 'faq' : 'unknown');
      }
      return r;
    };
    W.read = function (text) {
      var r = read(text);
      return r.kind == 'change' ? r.ids.join('+') + (r.keep ? ' keep' : '') : r.kind == 'faq' ? 'faq:' + r.faq[0] : r.kind;
    };

    // --- What a request can do on this website ---
    var clutter = function () { return $$('[data-clutter],[data-deco]').length; };
    // go() makes the change and may return its own answer.
    var CH = {
      dark: { tool: 'style', is: function () { return shown() == 'dark'; }, go: function () { delete live.light; if (W.t != 'dark') live.dark = 1; } },
      light: { tool: 'style', is: function () { return shown() == 'light'; }, go: function () { delete live.dark; if (W.t != 'light') live.light = 1; } },
      bigger: { tool: 'style', is: function () { return applied('bigger'); }, go: function () { live.bigger = 1; } },
      normal: { tool: 'style', is: function () { return !applied('bigger'); }, go: function () {
        delete live.bigger;
        if (W.k.bigger != 1) return;
        // The size was kept: it is switched off, not deleted, and the answer says so.
        W.k.bigger = 0;
        save();
        return f(T.a.normal_off, { name: T.sc.bigger });
      } },
      focus: { tool: 'run', is: function () { return applied('focus'); }, go: function () { live.focus = 1; } }
    };
    var flat = function (e) { return e.textContent.replace(/\s+/g, ' ').trim(); };
    // Sentences are joined by a space, except after a full-width full stop or question mark, which carries its own.
    var glue = function (a) { return a.join(' ').replace(/([。？]) /g, '$1'); };
    var first = function (t) {
      var m = t.match(/^.*?(?:[。？！]|[.?!](?=\s|$))/);
      return m ? m[0] : t;
    };
    var card = function (title, parts, foot) {
      var c = el('div', 'card');
      c.appendChild(el('p', 'card-t', title));
      parts.forEach(function (p) { c.appendChild(p); });
      c.appendChild(foot);
      add(c);
      tell(flat(c));
      brief = title;
    };
    // A summary made of the page's own headings and opening sentences, each linked to its section.
    var summary = function () {
      var items = $$('main section[id]').map(function (s) {
        var a = $('h2', s), p = $('[data-sum]', s);
        return a && p && [s.id, a, p];
      }).filter(Boolean), ol = el('ol', 'cites');
      if (!items.length) items = $$('main h2[id]').map(function (a) { return a.nextElementSibling && [a.id, a, a.nextElementSibling]; }).filter(Boolean);
      if (!items.length) return say(T.a.sum0);
      items = items.slice(0, 6);
      items.forEach(function (it) {
        var li = el('li'), a = el('a', '', flat(it[1]));
        a.href = '#' + it[0];
        li.appendChild(a);
        li.appendChild(el('span', '', ' ' + first(flat(it[2]))));
        ol.appendChild(li);
      });
      card(f(T.a.sum_t, { n: items.length }), [ol], el('p', 'card-n', T.a.sum_n));
    };
    // One of the page's own Questions, as the page words it, with a link to it. Nothing is added to it.
    var answer = function (item) {
      var q = $('summary', item) || item.children[0], foot = el('p', 'card-n', T.a.faq_t + ' · '), a = el('a', '', T.a.faq_go);
      a.href = '#' + item.id;
      foot.appendChild(a);
      card(flat(q), [].slice.call(item.children).filter(function (c) { return c != q; }).map(function (c) { return el('p', '', flat(c)); }), foot);
    };
    var voice = function () { return window.speechSynthesis && window.SpeechSynthesisUtterance; };
    var quiet = function () {
      try { speechSynthesis.cancel(); } catch (e) {}
      holding(function () { $$('[data-wk="quiet"]', log).forEach(function (b) { b.remove(); }); });
    };
    // iPhone lets a page speak only from inside a tap, and a run speaks after its steps. An empty utterance, spoken
    // while the tap is still being handled, opens the voice for what follows.
    var prime = function () { try { voice() && speechSynthesis.speak(new SpeechSynthesisUtterance('')); } catch (e) {} };
    var speak = function () {
      if (!voice()) return say(T.a.novoice);
      var text = $$('main h1, main [data-sum], main .doc > p').slice(0, 4).map(flat).join(' '), u = new SpeechSynthesisUtterance(text);
      u.lang = h.lang;
      say(T.a.read + ' ').appendChild(button(el('button', 'link', T.list.quiet), 'quiet'));
      u.onend = quiet;
      u.onerror = function (e) {
        quiet();
        // Being cut short by Stop, Reset or the next reading is not a failure.
        if (!e || !/cancel|interrupt/.test(e.error)) say(T.a.voicefail);
      };
      try {
        speechSynthesis.cancel();
        speechSynthesis.speak(u);
      } catch (e) { u.onerror(); }
    };

    // --- A run: every step is listed as it happens, and Stop ends it between two steps ---
    var finish = function (result) {
      var n = job.n, me = seq;
      job.result = result;
      if (panel.hidden) flash = brief;
      enter(!n ? 'idle' : result == 'kept' ? 'kept' : 'done', n ? f(n == 1 ? T.st.done_1 : T.st.done_n, { n: n, s: ((Date.now() - job.t0) / 1000).toFixed(1) }) : '');
      change();
      if (seq == me) emit('wk:run', job);
    };
    var stop = function () {
      if (phase != 'working') return;
      seq++;
      quiet();
      if (cur) settleRow(cur, 'off', T.d.stopped);
      say(T.a.stopped);
      job.stopped = true;
      if (panel.hidden) flash = brief;
      enter('stopped', T.st.stopped);
      refresh();
      emit('wk:run', job);
    };
    // Anything a run throws ends here: the sheet is put away, the run is over, and the next request works.
    var fail = function (e) {
      W.fault = e;
      seq++;
      pending = cur = null;
      try {
        hide(addSheet);
        say(T.a.failed);
        if (panel.hidden) flash = brief;
        enter('failed', T.st.failed);
        refresh();
      } catch (x) { phase = 'failed'; }
      if (job) {
        job.failed = true;
        emit('wk:run', job);
      }
    };
    var step = async function (me, name, detail, ms, real) {
      var row = tool(name, detail);
      await wait(ms || 450, real);
      if (seq != me) return false;
      settleRow(row, 'done');
      job.n++;
      return true;
    };
    var perform = async function (me, r) {
      var kind = r.kind, ids = r.ids, keep = r.keep || kind == 'keep', out = [], item, i, id, n, auto, pin, own;
      if (kind == 'faq') item = r.faq.map(function (k) { return d.getElementById('faq-' + k); }).filter(Boolean)[0];
      if (kind == 'unknown' || kind == 'faq' && !item) out.push(T.a.unknown);
      if (kind == 'quiet') {
        quiet();
        out.push(T.a.quiet);
      }
      if (kind == 'undo') {
        out.push(names(live).length ? T.a.undone : T.a.noundo);
        live = {};
      }
      if (kind == 'change' || kind == 'sum' || kind == 'read') {
        if (!await step(me, 'read', f(T.d.read, { n: flat($('main') || d.body).length.toLocaleString(h.lang || 'en') }))) return;
      }
      for (i = 0; i < ids.length; i++) {
        id = ids[i];
        n = clutter();
        // auto: the page looks dark (or light) only because the device does; nothing here set it.
        auto = !!W.S[id] && !!W.S[id].t && theme() == 'auto';
        pin = keep && auto && CH[id].is();
        if (CH[id].is() && !pin) out.push(auto ? f(T.a.already_auto, { other: T.say[other()] }) : T.a.already);
        else if (id == 'focus' && !n) out.push(T.a.focus0);
        else {
          if (!await step(me, CH[id].tool, id == 'focus' ? f(T.d.run, { n: n }) : T.sc[id] ? f(T.d.style, { name: T.sc[id] }) : '')) return;
          own = CH[id].go();
          job.changed.push(id);
          out.push(pin ? T.a.pinned : own || f(T.a[id], { n: n }));
          change();
          if (seq != me) return;
        }
      }
      if (kind == 'long') {
        for (i = 1; i <= 8; i++) if (!await step(me, 'read', f(T.d.part, { i: i, n: 8 }), 900, true)) return;
        out.push(f(T.a.long, { n: 8 }));
      }
      if (kind == 'read' && !await step(me, 'aloud')) return;
      if (out.length) say(glue(out.concat(job.changed.length && !keep && names(live).length ? T.a.tail : [])), glue(out));
      if (kind == 'sum') summary();
      if (kind == 'read') speak();
      if (item) answer(item);
      if (!keep) return finish(kind);
      // Keeping: the Agent writes the script, then waits. Nothing is stored until the visitor adds it.
      id = names(live)[0];
      if (!id) {
        say(f(T.a.nokeep, { say: T.say[other()] }));
        return finish('nokeep');
      }
      pending = { id: id, row: tool('save', f(T.d.save, { name: T.sc[id] })) };
      enter('asking', T.st.asking);
      $('#wk-add-name').textContent = T.sc[id];
      $('#wk-add-match').textContent = T.match;
      $('#wk-add-lines').textContent = f(T.list.lines, { n: source(id).split('\n').length });
      $('#wk-add-code').textContent = source(id);
      show(addSheet);
    };
    // typed: the request came from the panel's field. A request started from the page or the bar runs in the bar,
    // and the panel opens only for an answer that has to be read.
    var ask = async function (text, typed) {
      var r = read(text), me;
      if (!r.text) return;
      if (busy()) return tell(T.st.busy);
      me = ++seq;
      ran = 1;
      flash = brief = '';
      liveBox.textContent = '';
      if (typed || /sum|read|faq|unknown|quiet/.test(r.kind)) open();
      add(el('p', 'msg me', r.text));
      job = { text: r.text, kind: r.kind, n: 0, t0: Date.now(), changed: [], kept: null, stopped: false };
      enter('working', T.st.working);
      if (r.kind == 'read') prime();
      try {
        await perform(me, r);
      } catch (e) {
        if (seq == me) fail(e);
      }
    };
    // The script as the sheet shows it. It is what head.js does for this id, written out as a userscript.
    var source = function (id) {
      var s = W.S[id];
      return '// ==UserScript==\n// @name        ' + T.sc[id] + '\n// @match       ' + T.match + '\n// @run-at      document-start\n// ==/UserScript==\n' +
        'document.documentElement.' + (s.t ? 'dataset.theme = "' + s.t + '";' : 'classList.add("' + s.c + '");');
    };
    // The visitor's answer on the Add sheet: on, off or cancel. A second press finds nothing pending and does nothing.
    var settle = function (how) {
      var p = pending, id, kept, text;
      if (!p) return;
      pending = null;
      hide(addSheet);
      try {
        id = p.id;
        if (how == 'cancel') {
          settleRow(p.row, 'off', T.d.unsaved);
          say(T.a.cancelled);
        } else {
          if (W.S[id].t) {
            if (how == 'on') W.t = id;
            W.k[id] = 1;
          } else W.k[id] = how == 'on' ? 1 : 0;
          delete live[id];
          kept = save();
          settleRow(p.row, 'done');
          job.n++;
          job.kept = id;
          // Above the bar, "not kept" becomes "kept" in one short line: the first sentence of the answer.
          text = f(!kept ? T.a.kept_visit : how == 'on' ? T.a.kept_on : T.a.kept_off, { name: T.sc[id] });
          say(text, first(text));
          // As the sheet leaves, that line fades in, in the time of a press: the eye is led from the sheet to the bar.
          if (panel.hidden && motion() && note.animate) $('#wk-note-text').animate([{ opacity: .3 }, { opacity: 1 }], { duration: 120 });
          // One script is read and kept at a time; say which change is still waiting.
          if (names(live).length) say(f(T.a.more, { name: T.sc[names(live)[0]] }), brief);
        }
        finish(how == 'cancel' ? 'cancelled' : 'kept');
      } catch (e) { fail(e); }
    };

    // --- Sheets, the Scripts list, chips ---
    // A sheet is a modal dialog: the focus goes to its title so it is read from the top, and comes back to where it was.
    var show = function (dlg) {
      if (dlg.hasAttribute('open')) return;
      dlg.back = from() || askBtn;
      dlg.showModal ? dlg.showModal() : dlg.setAttribute('open', '');
      $('h2', dlg).focus();
    };
    var back = function (dlg) {
      var b = dlg.back;
      dlg.back = null;
      if (b) gone(b) ? rest() : b.focus();
    };
    var hide = function (dlg) {
      if (!dlg.hasAttribute('open')) return;
      dlg.close ? dlg.close() : dlg.removeAttribute('open');
      back(dlg);
    };
    var drawList = function () {
      var ul = $('#wk-list'), ids = names(W.S).filter(function (id) { return Object.prototype.hasOwnProperty.call(W.k, id); });
      var a = d.activeElement, at = a && ul.contains(a) ? $$('button', ul).indexOf(a) : -1, rows;
      ul.textContent = '';
      $('#wk-list-empty').hidden = !!ids.length;
      ids.forEach(function (id) {
        var li = el('li', 'sitem'), b = button(el('button', 'switch'), 'toggle', id), x = button(el('button', 'link danger', T.list.delete), 'delete', id);
        b.setAttribute('role', 'switch');
        b.setAttribute('aria-checked', String(on(id)));
        b.setAttribute('aria-label', T.sc[id]);
        x.setAttribute('aria-label', f(T.list.delete_n, { name: T.sc[id] }));
        li.appendChild(el('span', 'sitem-n', T.sc[id]));
        li.appendChild(el('span', 'sitem-d', f(T.list.lines, { n: source(id).split('\n').length })));
        li.appendChild(b);
        li.appendChild(x);
        ul.appendChild(li);
      });
      // The list was drawn again under the focus: the same control of the same script gets it, else the nearest one, else Done.
      if (at < 0) return;
      rows = $$('button', ul);
      (rows.filter(function (b) { return b.value == a.value && b.getAttribute('data-wk') == a.getAttribute('data-wk'); })[0] || rows[Math.min(at, rows.length - 1)] || $('[data-wk="dismiss"]', listSheet)).focus();
    };
    var chips = function () {
      var box = $('#wk-chips'), ids = names(live).length ? ['keep', 'undo'] : [], a = d.activeElement, had = a && box.contains(a) && a.getAttribute('data-ask');
      ids.push('sum', 'read', other(), applied('bigger') ? 'normal' : 'bigger');
      if (!applied('focus') && clutter()) ids.push('focus');
      // A chip on the page marked data-flip always offers the theme the page does not have.
      $$('[data-flip]').forEach(function (b) { b.textContent = T.say[other()]; b.setAttribute('data-ask', T.say[other()]); });
      if (box.getAttribute('data-ids') == ids.join()) return;
      box.setAttribute('data-ids', ids.join());
      box.textContent = '';
      ids.forEach(function (id) { box.appendChild(button(el('button', 'chip', T.say[id]))).setAttribute('data-ask', T.say[id]); });
      if (had) ($$('button', box).filter(function (b) { return b.getAttribute('data-ask') == had; })[0] || input).focus();
    };
    // The sentence of a request button travels to the bar before it is asked.
    var fly = function (t) {
      if (!motion() || !t.animate || t.closest('.panel,.dock')) return;
      var a = t.getBoundingClientRect(), b = (panel.hidden ? askBtn : input).getBoundingClientRect(), g = el('span', 'fly', t.getAttribute('data-ask'));
      g.setAttribute('aria-hidden', 'true');
      g.style.left = a.left + 'px';
      g.style.top = a.top + 'px';
      d.body.appendChild(g);
      g.animate([{ opacity: 1 }, { transform: 'translate(' + (b.left - a.left) + 'px,' + (b.top - a.top) + 'px)', opacity: 0 }], { duration: 250, easing: 'cubic-bezier(.2,.8,.2,1)' }).onfinish = function () { g.remove(); };
    };
    var copy = function (t) {
      navigator.clipboard.writeText(t.getAttribute('data-copy')).then(function () {
        var was = t.getAttribute('data-was') || t.textContent;
        t.setAttribute('data-was', was);
        t.textContent = t.getAttribute('data-done');
        tell(t.getAttribute('data-done'));
        setTimeout(function () { t.textContent = was; }, 1600);
      }, function () {});
    };
    var reset = function () {
      seq++;
      pending = cur = job = null;
      quiet();
      live = {};
      W.k = {};
      W.t = 'auto';
      save();
      ran = 0;
      flash = '';
      log.textContent = liveBox.textContent = '';
      $('#wk-empty').hidden = false;
      hide(addSheet);
      hide(listSheet);
      enter('idle');
      change();
      emit('wk:reset');
    };
    var menu = function () { return $('details.menu[open]'); };

    // --- Actions: every data-wk value in the HTML is one of these ---
    var ACT = {
      'open': function () { open(1); },
      'steps': function () { open(1); },
      'close': function () { close(); },
      'send': function () { if (busy()) return tell(T.st.busy); var v = input.value; input.value = ''; ask(v, 1); },
      'stop': function () { stop(); },
      'keep': function () { ask(T.say.keep); },
      'undo': function () { ask(T.say.undo); },
      'quiet': function () { quiet(); },
      'scripts': function () { drawList(); show(listSheet); },
      'dismiss': function (t) { t.closest('dialog') == addSheet && pending ? settle('cancel') : hide(t.closest('dialog')); },
      'add-on': function () { settle('on'); },
      'add-off': function () { settle('off'); },
      'toggle': function (t) { var id = t.value; if (W.S[id].t) { W.t = on(id) ? 'auto' : id; delete live.dark; delete live.light; } else { W.k[id] = on(id) ? 0 : 1; delete live[id]; } save(); change(); },
      'delete': function (t) { var id = t.value; delete W.k[id]; if (W.t == id) W.t = 'auto'; save(); change(); },
      'reset': function () { reset(); }
    };
    d.addEventListener('click', function (e) {
      var t = e.target.closest && e.target.closest('[data-ask],[data-wk],[data-copy],.menu-box a,.card a'), m = menu(), to;
      pressed = t;
      // The header menu closes on a choice and on a press anywhere outside it.
      if (m && (!e.target.closest || !e.target.closest('details.menu') || t)) m.removeAttribute('open');
      if (!t) return;
      if (t.hasAttribute('data-ask')) {
        if (busy()) return tell(T.st.busy);
        fly(t);
        ask(t.getAttribute('data-ask'));
      } else if (t.hasAttribute('data-wk')) Object.prototype.hasOwnProperty.call(ACT, t.getAttribute('data-wk')) && ACT[t.getAttribute('data-wk')](t);
      else if (t.hasAttribute('data-copy')) copy(t);
      else if (t.closest('.card')) {
        // A link in an answer to one of the page's Questions opens that question.
        to = d.getElementById((t.getAttribute('href') || '').slice(1));
        if (to && to.tagName == 'DETAILS') to.setAttribute('open', '');
      }
    });
    d.addEventListener('change', function (e) {
      if (e.target.name != 'wk-theme') return;
      delete live.dark;
      delete live.light;
      W.t = e.target.value == 'light' || e.target.value == 'dark' ? e.target.value : 'auto';
      save();
      change();
    });
    d.addEventListener('keydown', function (e) {
      var m = menu();
      // Escape that ends an input method's composition belongs to the input method.
      if (e.key != 'Escape' || e.isComposing || e.keyCode == 229 || $('dialog[open]')) return;
      if (m) {
        m.removeAttribute('open');
        $('summary', m).focus();
      } else close();
    });
    $('#wk-form').addEventListener('submit', function (e) {
      e.preventDefault();
      ACT.send();
    });
    addSheet.addEventListener('close', function () {
      settle('cancel');
      back(addSheet);
    });
    listSheet.addEventListener('close', function () { back(listSheet); });
    if (wide && wide.addEventListener) wide.addEventListener('change', side);
    if (calm && calm.addEventListener) calm.addEventListener('change', function () { h.classList.toggle('motion', !calm.matches); });
    // Another tab of this website kept or deleted something: read it again, so two tabs do not overwrite each other blindly.
    window.addEventListener('storage', function (e) {
      if (e.key != null && e.key != W.key) return;
      W.load();
      names(live).forEach(function (id) { if (on(id)) delete live[id]; });
      change();
    });
    window.addEventListener('pagehide', quiet);
    // --kb: how much of the window the on-screen keyboard covers, so the panel sits on top of it. Pinch zoom is not a keyboard.
    var vv = window.visualViewport, keyboard = function () { h.style.setProperty('--kb', (vv.scale > 1.01 ? 0 : Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop))) + 'px'); };
    if (vv) {
      vv.addEventListener('resize', keyboard);
      vv.addEventListener('scroll', keyboard);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) $$('[data-copy]').forEach(function (b) { b.hidden = false; });

    // --- One gold button in view: a page's own button first, else the header's, else the bar's ---
    if (window.IntersectionObserver) {
      var top = $('#wk-top-cta'), ctas = $$('[data-cta]'), seen = [];
      // The bar covers the bottom 72 px of the window; a button under it is not in view.
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (e) {
          seen = seen.filter(function (x) { return x != e.target; });
          if (e.isIntersecting) seen.push(e.target);
        });
        var own = ctas.filter(function (x) { return seen.indexOf(x) > -1; });
        ctas.forEach(function (x) { x.classList.toggle('second', own.indexOf(x) > 0); });
        h.classList.toggle('wk-cta-top', !own.length && seen.indexOf(top) > -1);
        h.classList.toggle('wk-cta-dock', !own.length && seen.indexOf(top) < 0);
      }, { rootMargin: '0px 0px -72px 0px' });
      ctas.concat(top || []).forEach(function (x) { io.observe(x); });
    }

    W.ask = function (text) { return ask(text); };
    // A sentence put in the field and not sent: quietly leaves the panel closed and shows it in the bar.
    W.fill = function (text, quietly) {
      input.value = text = String(text).slice(0, 200);
      quietly ? fill(text) : open(1);
    };
    enter('idle');
    refresh();
    W.ok = 1;
  } catch (e) {
    W.err = e;
    h.classList.remove('js', 'motion');
  }
})();
