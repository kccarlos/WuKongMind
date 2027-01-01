import Foundation

/// The page's side of whole-page translation. It runs in a content world of its own, which the page cannot reach, and
/// replaces the words of text nodes in place: no element is added, moved or taken out, so layout, links and the page's
/// own code stay as they are. It sends nothing anywhere; the app asks for the next texts and gives back translations.
enum PageTranslationScript {
    static let worldName = "WukongMindTranslate"

    /// Calls `body` with `t`, the script of this document (nothing is called when it has none).
    static func call(_ body: String) -> String {
        "const t = globalThis[Symbol.for('wukongmind.translate.v1')]; if (!t) return null; \(body)"
    }

    static let install = "if (!globalThis[Symbol.for('wukongmind.translate.v1')]) {\n" + AgentBridge.sensitiveFieldScript + #"""

    // Never translated: code, fields and what they hold, and things that are not words.
    const SKIPPED = new Set(["script", "style", "noscript", "template", "head", "code", "pre", "kbd", "samp", "var", "tt", "math",
      "svg", "canvas", "iframe", "object", "audio", "video", "input", "textarea", "select", "option", "datalist"]);
    const FIELDS = "input, textarea, select, [contenteditable]";
    /** Text away from the screen is translated too, up to this many characters; after that only what comes near. */
    const FAR_LIMIT = 60000;

    let on = false, source = "", target = "", addsSpaces = false, pageLang = null;
    let queue = new Set(), near = new Set(), roots = new Set(), out = new Map(), known = new Map(), records = new WeakMap();
    let holds = 0, turn = 0, lastID = 0, farLength = 0, fieldsChanged = false, wake = () => {}, firstLook = null, sight = null;

    const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
    // A page that says "do not translate" about all of itself means an automatic offer; the person asked for this one.
    const saysNo = (el) => (el.getAttribute("translate") === "no" || el.classList.contains("notranslate"))
      && el !== document.documentElement && el !== document.body;
    const isSkipped = (el) => SKIPPED.has(el.localName) || saysNo(el)
      || (el.hasAttribute("contenteditable") && el.getAttribute("contenteditable") !== "false") || el.getAttribute("role") === "textbox";
    const isInSkipped = (node) => {
      for (let at = node.nodeType === 1 ? node : node.parentNode; at; at = at.parentNode || at.host) {
        if (at.nodeType === 1 && isSkipped(at)) return true;
      }
      return false;
    };

    /** Every text with a letter under `root`, in page order, open shadow roots included. */
    const eachText = (root, visit, visitRoot = () => {}) => {
      if (root.nodeType === 3) return visit(root);
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) =>
        node.nodeType === 1 ? (isSkipped(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
          : /\p{L}/u.test(node.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP);
      for (let node = root; node; node = walker.nextNode()) {
        if (node.nodeType === 3) { if (visit(node) === false) return false; }
        else if (node.shadowRoot) { visitRoot(node.shadowRoot); if (eachText(node.shadowRoot, visit, visitRoot) === false) return false; }
      }
    };
    /** What the page itself says there. */
    const originalText = (root) => {
      let text = "";
      for (const node of textsIn(root)) text += (records.get(node)?.raw ?? node.nodeValue) + " ";
      return text;
    };
    /** Every text node under `root`, whatever it is in: for texts that are translated already. */
    const textsIn = (root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), nodes = [];
      while (walker.nextNode()) nodes.push(walker.currentNode);
      return nodes;
    };

    // MARK: what is translated

    // Weak, so a text the page has thrown away can go; one it only took out and puts back is still found.
    const refs = new Set(), gone = new FinalizationRegistry((ref) => refs.delete(ref));
    const remember = (node, raw, shown) => {
      const record = { raw, shown, again: 0, ref: records.get(node)?.ref || new WeakRef(node) };
      if (!refs.has(record.ref)) { refs.add(record.ref); gone.register(node, record.ref, record.ref); }
      records.set(node, record);
    };
    const forget = (node) => {
      const { ref } = records.get(node);
      records.delete(node);
      refs.delete(ref);
      gone.unregister(ref);
    };
    /** Gives the node its own words for good, unless the page has written others since. */
    const giveBack = (node) => {
      const record = records.get(node);
      if (!record) return;
      forget(node);
      if (node.nodeValue === record.shown) node.nodeValue = record.raw;
    };
    const eachTranslated = (visit) => {
      for (const ref of [...refs]) {
        const node = ref.deref(), record = node && records.get(node);
        if (record) visit(node, record);
      }
    };

    // MARK: the queue

    const observer = new MutationObserver((changes) => {
      for (const change of changes) {
        if (change.type === "characterData") {
          const node = change.target, record = records.get(node);
          if (record && node.nodeValue === record.shown) continue;
          if (record && node.nodeValue === record.raw) {
            // The page wrote its own words again. A page that insists gets its way.
            if (!holds && record.again < 5) { record.again += 1; node.nodeValue = record.shown; }
            continue;
          }
          if (record) forget(node);
          add(node);
        } else if (change.type === "attributes") {
          // An editor must not hold a translation: what it holds may be saved.
          if (!isInSkipped(change.target)) add(change.target);
          else for (const node of textsIn(change.target)) giveBack(node);
        } else {
          for (const node of change.addedNodes) {
            if (node.nodeType === 1 && (node.matches(FIELDS) || node.querySelector(FIELDS))) fieldsChanged = true;
            if (node.nodeType === 1 || node.nodeType === 3) add(node);
          }
        }
      }
      if (queue.size || fieldsChanged) wake();
    });
    const addRoot = (root) => {
      if (roots.has(root)) return;
      roots.add(root);
      observer.observe(root, {
        subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["contenteditable", "role", "translate"]
      });
    };
    const add = (root) => {
      if (!root.isConnected || isInSkipped(root)) return;
      eachText(root, (node) => {
        if (queue.has(node) || records.has(node)) return;
        queue.add(node);
        if (node.parentElement) sight.observe(node.parentElement);
      }, addRoot);
    };

    /** Texts that name a private field (password, card, code) keep the page's words: what hides its value reads them. */
    const keepPrivateNames = () => {
      const kept = new Set();
      for (const root of [document, ...roots]) {
        for (const field of root.querySelectorAll(FIELDS)) {
          const names = [...(field.labels || []), ...(field.getAttribute("aria-labelledby") || "").split(/\s+/)
            .map((id) => id && (field.getRootNode().getElementById?.(id) || document.getElementById(id)))].filter(Boolean);
          if (!names.length) continue;
          const words = names.map(originalText).join(" ");
          if (!isSensitiveField(field) && !isCodeBox(field) && !isSensitiveFieldText(words) && !/密保/.test(words)) continue;
          for (const name of names) {
            kept.add(name);
            for (const node of textsIn(name)) {
              giveBack(node);
              queue.delete(node);
            }
          }
        }
      }
      return kept;
    };

    /** The space a language without spaces does not write before the next words of the same line ("彼は<a>パリ</a>"). */
    const gapAfter = (node) => {
      const isInline = (el) => getComputedStyle(el).display.startsWith("inline");
      let at = node;
      while (!at.nextSibling) {
        at = at.parentElement;
        if (!at || !isInline(at)) return "";
      }
      at = at.nextSibling;
      while (at && at.nodeType === 1) {
        if (!isInline(at)) return "";
        at = at.firstChild;
      }
      return at && at.nodeType === 3 && /^[\p{L}\p{N}]/u.test(at.nodeValue) ? " " : "";
    };

    /** The node's words without the white space around them; null when they are not to be translated. */
    const wordsOf = (node, kept) => {
      const el = node.parentElement;
      if (!node.isConnected || !el || isInSkipped(node)) return null;
      for (let at = el; kept.size && at; at = at.parentElement) if (kept.has(at)) return null;
      const style = getComputedStyle(el);
      // Masked text, and icon fonts, which draw a picture for a word.
      if ((style.webkitTextSecurity || "none") !== "none" || /icon|symbol|glyph/i.test(style.fontFamily.split(",")[0])) return null;
      const raw = node.nodeValue, core = raw.trim();
      if (!/\p{L}/u.test(core) || /^\S*(:\/\/|@)\S*$/.test(core)) return null;
      const start = raw.indexOf(core), end = raw.slice(start + core.length);
      return {
        node, raw, before: raw.slice(0, start), after: end || (addsSpaces ? gapAfter(node) : ""),
        text: style.whiteSpace.startsWith("pre") || style.whiteSpace === "break-spaces" ? core : core.replace(/\s+/g, " ")
      };
    };
    const put = ({ node, raw, before, after }, translated) => {
      const shown = before + translated + after;
      if (!node.isConnected || node.nodeValue !== raw || translated === raw.trim()) return;
      remember(node, raw, shown);
      if (!holds) node.nodeValue = shown;
    };

    const take = (count, length) => {
      if (!queue.size && !fieldsChanged) return [];
      fieldsChanged = false;
      const kept = keepPrivateNames(), units = new Map();
      let used = 0;
      const offer = (node) => {
        queue.delete(node);
        const words = wordsOf(node, kept);
        if (!words) return true;
        if (known.has(words.text)) { put(words, known.get(words.text)); return true; }
        const same = units.get(words.text);
        if (same) { same.push(words); return true; }
        units.set(words.text, [words]);
        used += words.text.length;
        return units.size < count && used < length;
      };
      // What is on or near the screen first, then the rest of the page from the top.
      for (const el of near) {
        let goesOn = true;
        for (const node of el.childNodes) if (goesOn && queue.has(node)) goesOn = offer(node);
        if (!goesOn) break;
        near.delete(el);
        sight.unobserve(el);
      }
      if (!units.size && farLength < FAR_LIMIT) {
        for (const node of queue) if (!offer(node)) break;
        farLength += used;
      }
      return [...units].map(([text, nodes]) => {
        lastID += 1;
        out.set(lastID, { text, nodes });
        return { id: lastID, text };
      });
    };

    const restore = () => eachTranslated((node, record) => {
      if (node.nodeValue === record.shown) node.nodeValue = record.raw;
    });

    const script = {
      /** What language the page may be in: its `lang` and a piece of its text, once it has some. */
      async probe(limit) {
        if (!/html/.test(document.contentType || "") || !document.documentElement) return null;
        if (on) return { source, target };
        const until = Date.now() + limit;
        if (document.readyState === "loading") {
          await Promise.race([new Promise((done) => document.addEventListener("DOMContentLoaded", done, { once: true })), sleep(limit)]);
        }
        const read = () => {
          let text = "";
          for (const root of [document.querySelector("main, article, [role=main]"), document.body]) {
            if (!root || isInSkipped(root)) continue;
            eachText(root, (node) => { text += node.nodeValue.replace(/\s+/g, " ") + " "; return text.length < 2000; });
            if (text.length >= 300) break;
          }
          return text.trim();
        };
        let sample = read(), loadedAt = 0;
        // A page that draws itself has little text at first.
        while (sample.length < 300 && Date.now() < until) {
          if (document.readyState === "complete") {
            loadedAt ||= Date.now();
            if (sample && Date.now() - loadedAt > 1000) break;
          }
          await sleep(250);
          sample = read();
        }
        return { lang: document.documentElement.lang || "", sample };
      },

      /** Starts, or goes on where it was when this page is already being translated into `to`. */
      start(from, to, spaces) {
        if (on && target === to) {
          for (const { nodes } of out.values()) for (const { node } of nodes) if (!records.has(node)) queue.add(node);
          out.clear();
          return true;
        }
        script.stop();
        on = true; source = from; target = to; addsSpaces = spaces;
        firstLook = Promise.race([new Promise((looked) => {
          sight = new IntersectionObserver((entries) => {
            for (const { target: el, isIntersecting } of entries) isIntersecting ? near.add(el) : near.delete(el);
            looked();
            wake();
          }, { rootMargin: "50%" });
        }), sleep(300)]);
        addRoot(document.documentElement);
        if (document.body) add(document.body);
        // VoiceOver and fonts follow the page's language.
        pageLang = document.documentElement.getAttribute("lang");
        document.documentElement.setAttribute("lang", to);
        return true;
      },

      /** The next texts to translate; waits up to `limit` ms for some. A later call ends the one before. */
      async next(count, length, limit) {
        const mine = (turn += 1), until = Date.now() + limit;
        wake();
        await firstLook;
        while (on && mine === turn) {
          const units = take(count, length);
          if (units.length) return units;
          const left = until - Date.now();
          if (left <= 0) break;
          await Promise.race([new Promise((done) => { wake = done; }), sleep(left)]);
          // Let a page that is writing finish its sentence.
          await sleep(100);
        }
        return [];
      },

      apply(answers) {
        if (!on) return;
        for (const [id, translated] of answers) {
          const unit = out.get(id);
          out.delete(id);
          if (!unit) continue;
          if (known.size > 5000) known.clear();
          known.set(unit.text, translated);
          for (const words of unit.nodes) put(words, translated);
        }
      },

      /** The page's own words, until `release`; false when this page is not translated. */
      hold() {
        if (!on) return false;
        holds += 1;
        if (holds === 1) restore();
        return true;
      },
      release() {
        holds = Math.max(0, holds - 1);
        if (!on || holds) return;
        eachTranslated((node, record) => {
          // What became an editor meanwhile keeps the page's own words.
          if (isInSkipped(node)) giveBack(node);
          else if (node.nodeValue === record.raw) node.nodeValue = record.shown;
        });
      },

      stop() {
        if (!on) return;
        on = false;
        observer.disconnect();
        sight.disconnect();
        eachTranslated(giveBack);
        if (pageLang === null) document.documentElement.removeAttribute("lang");
        else document.documentElement.setAttribute("lang", pageLang);
        queue = new Set(); near = new Set(); roots = new Set(); out = new Map(); known = new Map(); records = new WeakMap();
        farLength = 0;
        wake();
      }
    };
    // Kept for Back while the Agent's click was still holding it: nobody releases it any more.
    addEventListener("pageshow", (event) => { if (event.persisted && holds) { holds = 1; script.release(); } });
    Object.defineProperty(globalThis, Symbol.for("wukongmind.translate.v1"), { value: script });
    }
    """#
}
