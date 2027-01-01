import Foundation

// MARK: - Reader: the article of a page, as plain data, and our own page made of it
//
// The page never hands over HTML. `script` (in the app's own script world) answers with the article as a small tree of
// known elements; `ReaderArticle` keeps only the tags and attributes on its own list, and every text and address is
// escaped here. So no script, style, frame, form or event handler of the page can reach the Reader.

struct ReaderArticle: Equatable, Sendable {
    indirect enum Node: Equatable, Sendable {
        case text(String)
        case element(String, [String: String], [Node])
    }

    var title: String
    var byline: String
    var date: String
    var language: String
    var isRightToLeft: Bool
    var nodes: [Node]

    /// The script's answer. Nil for anything that is not an article.
    static func parse(_ json: String) -> ReaderArticle? {
        guard let object = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any],
              let raw = object["nodes"] as? [Any] else { return nil }
        let nodes = raw.compactMap { node($0, depth: 0, inLink: false) }
        guard !nodes.isEmpty else { return nil }
        func line(_ key: String, _ limit: Int) -> String {
            String((object[key] as? String ?? "").split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(limit))
        }
        let language = line("lang", 20)
        return ReaderArticle(
            title: line("title", 400), byline: line("byline", 120), date: line("date", 40),
            language: language.range(of: "^[A-Za-z0-9-]+$", options: .regularExpression) == nil ? "" : language,
            isRightToLeft: object["dir"] as? String == "rtl", nodes: nodes
        )
    }

    private static let maxDepth = 60

    private static func node(_ raw: Any, depth: Int, inLink: Bool) -> Node? {
        if let text = raw as? String { return .text(text) }
        guard depth < maxDepth, let object = raw as? [String: Any], let tag = object["t"] as? String else { return nil }
        let children = (object["c"] as? [Any] ?? []).compactMap { node($0, depth: depth + 1, inLink: inLink || tag == "a") }
        // A tag that is not on the list leaves its words; so does a link in a link, which HTML does not know.
        guard let allowed = attributes[tag], !(inLink && tag == "a") else { return .element("", [:], children) }
        var kept: [String: String] = [:]
        for (name, value) in object["a"] as? [String: Any] ?? [:] where allowed.contains(name) {
            if let value = clean(name, value) { kept[name] = value }
        }
        if tag == "img", kept["src"] == nil { return nil }
        return .element(tag, kept, children)
    }

    /// Every element the Reader can show, each with the attributes it may carry.
    private static let attributes: [String: Set<String>] = {
        var list = Dictionary(uniqueKeysWithValues: [
            "p", "h2", "h3", "h4", "h5", "h6", "ul", "dl", "dt", "dd", "blockquote", "pre", "figure", "figcaption", "hr", "br",
            "table", "tr", "b", "strong", "i", "em", "u", "s", "del", "ins", "mark", "sub", "sup", "code", "kbd", "samp", "q",
            "cite", "small", "ruby", "rt", "rp", "span", "li"
        ].map { ($0, Set(["id"])) })
        list["a"] = ["id", "href"]
        list["img"] = ["id", "src", "alt", "width", "height"]
        list["ol"] = ["id", "start"]
        list["td"] = ["id", "colspan", "rowspan"]
        list["th"] = list["td"]
        return list
    }()

    private static func clean(_ name: String, _ value: Any) -> String? {
        switch name {
        case "width", "height", "start", "colspan", "rowspan":
            guard let number = (value as? NSNumber)?.intValue, (0...100_000).contains(number) else { return nil }
            return String(name.hasSuffix("span") ? min(number, 100) : number)
        case "id":
            return (value as? String).map { anchorPrefix + $0 }
        case "href":
            guard let value = value as? String else { return nil }
            if value.hasPrefix("#") { return "#" + anchorPrefix + value.dropFirst() }
            return webAddress(value)
        case "src":
            guard let value = value as? String else { return nil }
            let isPicture = value.range(of: "^data:image/(png|jpe?g|gif|webp|avif);base64,[A-Za-z0-9+/=]+$", options: .regularExpression) != nil
            return isPicture ? value : webAddress(value)
        default:
            return value as? String
        }
    }

    /// The page's own names must not meet the ones of the Reader's page.
    private static let anchorPrefix = "a-"

    private static func webAddress(_ value: String) -> String? {
        guard let url = URL(string: value), ForumBrowserModel.isBrowsableURL(url) else { return nil }
        return url.absoluteString
    }

    // MARK: HTML

    private static func escape(_ text: String) -> String {
        var out = ""
        out.reserveCapacity(text.utf8.count)
        for scalar in text.unicodeScalars {
            switch scalar {
            case "&": out += "&amp;"
            case "<": out += "&lt;"
            case ">": out += "&gt;"
            case "\"": out += "&quot;"
            case "'": out += "&#39;"
            case "\0": break
            default: out.unicodeScalars.append(scalar)
            }
        }
        return out
    }

    private static let voidTags: Set<String> = ["img", "br", "hr"]

    private static func write(_ node: Node, to out: inout String) {
        switch node {
        case .text(let text):
            out += escape(text)
        case .element(let tag, let attributes, let children):
            if tag == "table" { out += "<div class=\"wide\">" }
            if !tag.isEmpty {
                out += "<" + tag
                for (name, value) in attributes.sorted(by: { $0.key < $1.key }) { out += " \(name)=\"\(escape(value))\"" }
                out += ">"
            }
            guard !voidTags.contains(tag) else { return }
            for child in children { write(child, to: &out) }
            if !tag.isEmpty { out += "</\(tag)>" }
            if tag == "table" { out += "</div>" }
        }
    }

    /// The Reader's page. Its policy allows pictures and our own style, nothing else; scripts are off in the web view too.
    func html(host: String, style: ReaderStyle, bodySize: Double, locale: Locale = .autoupdatingCurrent) -> String {
        let credits = [byline, shownDate(locale)].filter { !$0.isEmpty }.map(Self.escape).joined(separator: " · ")
        var out = """
        <!doctype html><html\(language.isEmpty ? "" : " lang=\"\(language)\"")\(isRightToLeft ? " dir=\"rtl\"" : "") class="\(style.cssClass)" style="--size:\(style.points(bodySize))px"><head><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src http: https: data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
        <meta name="viewport" content="width=device-width, initial-scale=1"><title>\(Self.escape(title))</title><style>\(Self.css)</style></head>
        <body><header><p class="site">\(Self.escape(host))</p><h1>\(Self.escape(title))</h1>\(credits.isEmpty ? "" : "<p class=\"by\">\(credits)</p>")</header><main>
        """
        for node in nodes { Self.write(node, to: &out) }
        return out + "</main></body></html>"
    }

    /// The page's ISO date as the person writes dates; a date in another form is left out.
    private func shownDate(_ locale: Locale) -> String {
        let parts = date.prefix(10).split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3, (1000...9999).contains(parts[0]) else { return "" }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        let components = DateComponents(year: parts[0], month: parts[1], day: parts[2], hour: 12)
        guard components.isValidDate(in: calendar), let day = calendar.date(from: components) else { return "" }
        var format = Date.FormatStyle(date: .long, time: .omitted, locale: locale)
        format.timeZone = .gmt
        return day.formatted(format)
    }

    private static let css = """
    :root{color-scheme:light;--bg:#fff;--ink:#1a1612;--muted:#5f574c;--line:#1a161233;--wash:#1a16120d;--link:#1f6f66;--font:-apple-system,system-ui}
    @media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#14110e;--ink:#e9e2d4;--muted:#b3a998;--line:#f4eee238;--wash:#f4eee214;--link:#6fd0c2}}
    :root.sepia{--bg:#f4ecd8;--ink:#43341f;--muted:#6b5a41;--line:#43341f33;--wash:#43341f12;--link:#1d655d}
    :root.newYork{--font:ui-serif,"New York","Songti SC","Songti TC",serif}
    :root.georgia{--font:Georgia,"Songti SC","Songti TC",serif}
    :root.palatino{--font:Palatino,"Songti SC","Songti TC",serif}
    html{background:var(--bg);-webkit-text-size-adjust:100%}
    body{margin:0 auto;max-width:42rem;padding:4.25rem 20px 3rem;color:var(--ink);font-family:var(--font);font-size:var(--size);line-height:1.6;overflow-wrap:break-word}
    h1,h2,h3,h4,h5,h6{line-height:1.25;margin:1.6em 0 .5em}
    h1{font-size:1.65em;margin:.2em 0 .4em}h2{font-size:1.35em}h3{font-size:1.18em}h4,h5,h6{font-size:1em}
    header{border-bottom:1px solid var(--line);margin-bottom:1.4em}
    .site,.by,figcaption{color:var(--muted);font-size:.85em}.site{margin:0}.by{margin:0 0 1em}
    p{margin:0 0 1em}a{color:var(--link)}
    img{display:block;max-width:100%;height:auto;margin:1.2em auto .6em;border-radius:8px}
    figure{margin:1.4em 0}figcaption{margin-top:.4em}
    ul,ol{padding-inline-start:1.5em}li{margin:.35em 0}dd{margin-inline-start:1.2em}
    blockquote{margin:1.2em 0;padding-inline-start:1em;border-inline-start:3px solid var(--line)}
    pre,code,kbd,samp{font-family:ui-monospace,monospace;font-size:.88em}
    pre{overflow-x:auto;padding:.9em;background:var(--wash);border-radius:8px;line-height:1.45}pre code{font-size:1em}
    .wide{overflow-x:auto;margin:1.2em 0}table{border-collapse:collapse;font-size:.9em}
    td,th{border:1px solid var(--line);padding:.4em .6em;text-align:start;vertical-align:top}
    hr{border:0;border-top:1px solid var(--line);margin:2em 0}
    """

    // MARK: Finding the article

    /// Runs in the page, in the app's own script world. Arguments: `full` (false: only answers whether there is an article).
    /// It reads the text the page already shows and asks for nothing. Based on the rules of
    /// `AgentBridge.readablePageTextScript` (what is page furniture, what is hidden); that one answers plain text for the
    /// model and keeps whole lists and dashboards, so it cannot carry headings, links and pictures or say "no article".
    static let script = #"""
    try {
    const body = document.body;
    if (!body || !/^(text\/html|application\/xhtml\+xml)$/.test(document.contentType || "")) return null;
    const attr = (el, name) => Element.prototype.getAttribute.call(el, name) || "";
    // A form field named "tagName" can stand in front of the real one.
    const tagOf = (el) => typeof el.tagName === "string" ? el.tagName.toUpperCase() : "DIV";
    const kids = (el) => Array.from(Object.getOwnPropertyDescriptor(Node.prototype, "childNodes").get.call(el));
    const upTo = (el) => Object.getOwnPropertyDescriptor(Node.prototype, "parentElement").get.call(el);
    const squash = (s) => (s || "").replace(/\s+/g, " ").trim();
    // A Chinese, Japanese or Korean character says about as much as two Latin ones.
    const weigh = (s) => s.length + (s.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) || []).length;

    const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "SVG", "CANVAS", "IFRAME", "AUDIO", "VIDEO", "OBJECT", "EMBED", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "OPTION", "LABEL", "NAV", "ASIDE", "DIALOG", "MAP", "FRAMESET", "METER", "PROGRESS"]);
    const ROLES = new Set(["navigation", "complementary", "contentinfo", "search", "dialog", "alertdialog", "banner", "menu", "toolbar", "tablist"]);
    const WORDS = /(^|[\s_-])(comments?|disqus|sidebar|related|recommended|recommendations?|promo|newsletter|subscribe|share|sharing|social|cookies?|consent|breadcrumbs?|footer|masthead|navbar|navbox|pagination|popup|adverts?|advertisement|ads?|sponsored|outbrain|taboola|mw-editsection|toc|noprint|sitenotice|centralnotice|banner)(?=[\s_-]|$)/i;
    const INLINE = new Set(["A", "ABBR", "B", "BDI", "BDO", "BIG", "CITE", "CODE", "DATA", "DEL", "DFN", "EM", "FONT", "I", "INS", "KBD", "MARK", "Q", "RB", "RP", "RT", "RUBY", "S", "SAMP", "SMALL", "SPAN", "STRIKE", "STRONG", "SUB", "SUP", "TIME", "TT", "U", "VAR", "WBR", "MATH"]);

    const isFurniture = (el) => {
      const tag = tagOf(el), role = attr(el, "role").toLowerCase();
      if (SKIP.has(tag) || ROLES.has(role)) return true;
      if (attr(el, "aria-hidden") === "true" || (el.hasAttribute("hidden") && attr(el, "hidden") !== "until-found") || el.hasAttribute("contenteditable")) return true;
      if (tag === "FOOTER") return !el.closest("blockquote");
      return tag === "HEADER" && !el.closest("article, main") && !el.querySelector("h1");
    };

    // One walk over the text: how many words each block holds, and how many of them are links.
    const blocks = new Map(), furniture = new Map();
    const inFurniture = (el) => {
      if (!el || el === body) return false;
      if (!furniture.has(el)) furniture.set(el, isFurniture(el) || inFurniture(upTo(el)));
      return furniture.get(el);
    };
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let seen = 0; seen < 60000 && walker.nextNode(); seen++) {
      const text = squash(walker.currentNode.nodeValue);
      if (!text) continue;
      let block = walker.currentNode.parentElement, linked = false;
      while (block && block !== body && INLINE.has(tagOf(block))) { linked = linked || tagOf(block) === "A"; block = upTo(block); }
      if (!block || inFurniture(block)) continue;
      // A card is one link around its blocks.
      linked = linked || Boolean(block.closest("a"));
      const entry = blocks.get(block) || { size: 0, linked: 0 };
      const size = weigh(text);
      entry.size += size;
      if (linked) entry.linked += size;
      blocks.set(block, entry);
    }
    let prose = [];
    for (const [el, entry] of blocks) {
      if (entry.size >= 60 && entry.linked < entry.size * 0.5 && !/^H[1-6]$/.test(tagOf(el)) && (el.getClientRects().length || el.closest("[hidden='until-found']"))) prose.push([el, entry.size]);
    }
    const sums = () => {
      const sum = new Map();
      for (const [el, size] of prose) for (let up = el; up; up = upTo(up)) sum.set(up, (sum.get(up) || 0) + size);
      return sum;
    };
    let sum = sums();
    const before = sum.get(body) || 0;
    // A name such as "share" or "comments" marks an element as beside the article, unless it holds most of the text.
    const named = new Map();
    const isBeside = (el) => {
      if (!el || el === body) return false;
      if (!named.has(el)) named.set(el, (WORDS.test(attr(el, "class") + " " + attr(el, "id")) && (sum.get(el) || 0) < before * 0.5) || isBeside(upTo(el)));
      return named.get(el);
    };
    prose = prose.filter(([el]) => !isBeside(el));
    const inside = sums();
    const total = inside.get(body) || 0;
    // Enough running text, and at least one real paragraph.
    if (total < 700 || !prose.some(([, size]) => size >= 140)) return null;

    const articles = Array.from(document.querySelectorAll("article")).filter((el) => inside.get(el) && !upTo(el)?.closest("article"));
    // The smallest element that holds the text. Inside an article nearly all of it must be there, so nothing is lost.
    let root = articles.length === 1 && inside.get(articles[0]) >= total * 0.6 ? articles[0] : body;
    for (let next = root; next; ) {
      root = next;
      const share = root.closest("article, main, [itemprop='articleBody']") ? 0.97 : 0.85;
      next = Array.from(root.children).find((el) => (inside.get(el) || 0) >= (inside.get(root) || 0) * share);
    }
    while (root !== body && !/^(DIV|ARTICLE|MAIN|SECTION|FORM|CENTER)$/.test(tagOf(root))) root = upTo(root) || body;

    const isOne = articles.length === 1 || /article/i.test(document.querySelector("meta[property='og:type']")?.content || "");
    const here = location.href.split("#")[0];
    // Headings that lead to other pages; one that links to itself is an article's.
    const linkTo = (head) => head.closest("a") || Array.from(head.querySelectorAll("a[href]")).find((el) => squash(el.textContent).length > squash(head.textContent).length * 0.8);
    const heads = Array.from(root.querySelectorAll("h1, h2, h3, h4")).filter((el) => !inFurniture(el) && linkTo(el) && String(linkTo(el).href).split("#")[0] !== here);
    // A front page or a list of stories is not an article.
    if (!isOne) {
      if (location.pathname === "/" && !location.search) return null;
      if (heads.length >= 3 && heads.length >= prose.length / 3) return null;
      if (articles.length >= 3 && !articles.some((el) => inside.get(el) >= total * 0.5)) return null;
      // Paragraphs of an article are neighbors, or each stands in a box of its own beside the others; the lines of
      // cards are neither.
      const groups = (parentOf) => {
        const found = new Map();
        for (const [el, size] of prose) {
          const key = parentOf(el) || body, group = found.get(key) || { size: 0, count: 0 };
          found.set(key, { size: group.size + size, count: group.count + 1 });
        }
        return [...found.values()];
      };
      const neighbors = groups(upTo).filter((group) => group.count > 1).reduce((all, group) => all + group.size, 0);
      const boxed = Math.max(...groups((el) => upTo(upTo(el) || body)).map((group) => group.size));
      if (Math.max(neighbors, boxed) < total * 0.4) return null;
    }
    if (!full) {
      // In doubt the menu leaves its row out; a Reader that is open never asks this.
      // A list of stories that calls itself an article: most texts stand under a heading that leads elsewhere.
      if (heads.length >= 3 && heads.length >= prose.length * 0.6) return null;
      // An index page: many of its words are links, and no heading on it carries the page's title.
      const named = squash(document.title);
      const hasHeadline = Array.from(document.querySelectorAll("h1, h2, h3")).some((el) => {
        const text = squash(el.textContent);
        return text.length > 1 && el.offsetHeight > 1 && named.includes(text) && !inFurniture(el);
      });
      let size = 0, linked = 0;
      for (const [el, entry] of blocks) if (root.contains(el)) { size += entry.size; linked += entry.linked; }
      return !hasHeadline && linked >= size * 0.2 ? null : "article";
    }

    // ---- The article as data ----
    const meta = (...names) => {
      for (const name of names) {
        const value = squash(document.querySelector(`meta[property='${name}'], meta[name='${name}'], meta[itemprop='${name}']`)?.content);
        if (value) return value;
      }
      return "";
    };
    const pageTitle = squash(document.title), ogTitle = meta("og:title", "twitter:title");
    // A heading's words without what stands beside them (an edit link).
    const words = (head) => {
      let text = "";
      const walker = head && document.createTreeWalker(head, NodeFilter.SHOW_TEXT);
      while (walker && walker.nextNode()) {
        let up = walker.currentNode.parentElement;
        while (up !== head && !isFurniture(up) && !WORDS.test(attr(up, "class"))) up = upTo(up);
        if (up === head) text += walker.currentNode.nodeValue;
      }
      return squash(text);
    };
    const headline = Array.from(document.querySelectorAll("h1")).map(words).find((text) => text.length > 1 && (pageTitle.includes(text) || ogTitle.includes(text)));
    const scope = root.closest("article, main") || root;
    const firstHead = words(scope.querySelector("h1"));
    const title = headline || firstHead || ogTitle || pageTitle || location.hostname;
    const person = (el) => { const text = squash(el && el.innerText); return text.length > 1 && text.length < 80 ? text : ""; };
    const author = meta("author", "article:author", "parsely-author");
    const byline = ((/^https?:/i.test(author) ? "" : author) || person(scope.querySelector("[rel='author'], [itemprop='author'], .byline, .author"))).replace(/^(.*\bby\s+|作者\s*[:：]\s*)/i, "");
    const date = meta("article:published_time", "datePublished", "date", "parsely-pub-date") || attr(scope.querySelector("time[datetime]") || body, "datetime");

    const wanted = new Set();
    for (const link of root.querySelectorAll("a[href*='#']")) {
      const [address, name] = [link.href.split("#")[0], link.href.split("#").slice(1).join("#")];
      if (address === here && name) { wanted.add(name); try { wanted.add(decodeURIComponent(name)); } catch {} }
    }

    const isHidden = (el) => {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || (style.webkitTextSecurity || "none") !== "none") return true;
      // Words for screen readers only; a formula keeps its text there.
      return style.position === "absolute" && el.offsetWidth <= 1 && el.offsetHeight <= 1 && !el.querySelector("math, img");
    };

    // Pictures: the ones the page has loaded, but not pixels and icons. One that still waits for scrolling counts when it
    // is from the page's own site or a host that already gave this page a picture.
    const isReal = (img) => img.complete && img.naturalWidth >= 48 && img.naturalHeight >= 48;
    const hostOf = (address) => { try { return new URL(address, document.baseURI).host; } catch { return ""; } };
    const known = new Set([location.host]);
    for (const img of document.images) if (isReal(img)) known.add(hostOf(img.currentSrc || img.src));
    const WAITING = ["data-src", "data-original", "data-lazy-src", "data-actualsrc", "data-url"];
    const picture = (img) => {
      const alt = squash(attr(img, "alt")).slice(0, 500);
      if (isReal(img)) {
        const address = img.currentSrc || img.src;
        // A formula or emoji in the line: its words.
        if (img.offsetHeight > 0 && img.offsetHeight < 28) return alt.length <= 60 ? alt : null;
        if (!/^(https?:|data:image\/)/i.test(address) || address.length > 400000) return null;
        return { t: "img", a: { src: address, alt, width: img.naturalWidth, height: img.naturalHeight } };
      }
      // What stands in for a waiting picture is often one pixel: its size on the page says nothing.
      const waiting = WAITING.map((name) => attr(img, name)).find(Boolean);
      let address = waiting || (img.complete && img.naturalWidth ? "" : img.currentSrc || attr(img, "src"));
      try { address = new URL(address || "data:,", document.baseURI).href; } catch { return null; }
      const width = Number(attr(img, "width")) || 0, height = Number(attr(img, "height")) || 0;
      if (!/^https?:/i.test(address) || !known.has(hostOf(address))) return null;
      if ((width && width < 48) || (height && height < 48) || (!waiting && img.offsetWidth > 0 && img.offsetWidth < 48)) return null;
      return { t: "img", a: { src: address, alt, ...(width && height ? { width, height } : {}) } };
    };

    let left = 600000, count = 0;
    const NAMES = { B: "b", STRONG: "strong", I: "i", EM: "em", U: "u", S: "s", STRIKE: "s", DEL: "del", INS: "ins", MARK: "mark", SUB: "sub", SUP: "sup", CODE: "code", TT: "code", KBD: "kbd", SAMP: "samp", Q: "q", CITE: "cite", SMALL: "small", RUBY: "ruby", RT: "rt", RP: "rp" };
    const HOLDS = { LI: "li", DT: "dt", DD: "dd", BLOCKQUOTE: "blockquote", FIGURE: "figure", FIGCAPTION: "figcaption" };
    const hasWords = (node) => typeof node === "string" ? /\S/.test(node) : node.t === "img" || (node.c || []).some(hasWords);
    const withName = (el, node) => {
      const name = el.id || (tagOf(el) === "A" ? attr(el, "name") : "");
      if (typeof name === "string" && wanted.has(name)) node.a = { ...(node.a || {}), id: name };
      return node;
    };
    // Puts runs of words and links into `tag`; blocks between them stand by themselves.
    const inBlocks = (items, tag) => {
      const out = [];
      let run = [];
      const close = () => {
        if (run.some(hasWords)) out.push({ block: true, node: { t: tag, c: run } });
        else out.push(...run.filter((node) => node.a && node.a.id).map((node) => ({ block: true, node })));
        run = [];
      };
      for (const item of items) { if (item.block) { close(); out.push(item); } else run.push(item.node); }
      close();
      return out;
    };
    const nodes = (items) => items.map((item) => item.node);
    // Where a link goes: a place in the article, a web address, or "".
    const targetOf = (el) => {
      const [address, name] = [(el.href || "").split("#")[0], (el.href || "").split("#").slice(1).join("#")];
      if (address !== here || !name) return /^https?:/i.test(el.href || "") ? el.href : "";
      try { return "#" + decodeURIComponent(name); } catch { return "#" + name; }
    };
    let isTitleGone = false;

    const read = (el, depth) => {
      const out = [];
      for (const child of kids(el)) {
        if (left <= 0 || count > 40000) break;
        if (child.nodeType === 3) {
          const text = child.nodeValue.replace(/\s+/g, " ").slice(0, left);
          left -= text.length;
          if (text) out.push({ node: text });
        } else if (child.nodeType === 1) {
          count += 1;
          out.push(...one(child, depth + 1));
        }
      }
      return out;
    };

    const one = (el, depth) => {
      const tag = tagOf(el);
      if (tag === "BR") return [{ node: { t: "br" } }];
      if (tag === "HR") return [{ block: true, node: { t: "hr" } }];
      if (tag === "MATH") {
        const tex = squash((el.querySelector("annotation") || el).textContent).slice(0, 2000);
        left -= tex.length;
        return tex ? [{ node: { t: "code", c: [tex] } }] : [];
      }
      if (depth > 200 || isFurniture(el) || isBeside(el) || isHidden(el)) return [];
      if (tag === "IMG") {
        const node = picture(el);
        return node ? [typeof node === "string" ? { node } : { block: true, node }] : [];
      }
      if (/^H[1-6]$/.test(tag)) {
        const text = words(el);
        if (!isTitleGone && text && (text === title || tag === "H1" && title.includes(text))) { isTitleGone = true; return []; }
        const name = tag === "H1" ? "h2" : tag.toLowerCase();
        return inBlocks(read(el, depth), name).map((item) => item.node.t === name || item.node.t === "p" ? { block: true, node: withName(el, { ...item.node, t: name }) } : item);
      }
      if (tag === "PRE") {
        const text = (el.innerText || "").slice(0, left);
        left -= text.length;
        return text.trim() ? [{ block: true, node: withName(el, { t: "pre", c: [text] }) }] : [];
      }
      if (tag === "UL" || tag === "OL" || tag === "DL") {
        const isList = (item) => item.block && (tag === "DL" ? /^d[td]$/ : /^li$/).test(item.node.t);
        const rows = inBlocks(read(el, depth), tag === "DL" ? "dd" : "li").map((item) => isList(item) ? item.node : { t: tag === "DL" ? "dd" : "li", c: [item.node] });
        if (!rows.some(hasWords)) return [];
        const start = tag === "OL" && Number.isInteger(el.start) && el.start >= 0 ? { start: el.start } : {};
        return [{ block: true, node: withName(el, { t: tag.toLowerCase(), a: start, c: rows }) }];
      }
      if (tag === "TABLE" && !el.querySelector("table") && attr(el, "role") !== "presentation") {
        const lines = Array.from(el.rows).slice(0, 2000);
        if (lines.length > 1 && lines.some((line) => line.cells.length > 1)) {
          const rows = lines.filter((line) => !isHidden(line)).map((line) => ({ t: "tr", c: Array.from(line.cells).filter((cell) => !isHidden(cell)).map((cell) => withName(cell, {
            t: tagOf(cell) === "TH" ? "th" : "td",
            a: { ...(cell.colSpan > 1 ? { colspan: cell.colSpan } : {}), ...(cell.rowSpan > 1 ? { rowspan: cell.rowSpan } : {}) },
            c: nodes(read(cell, depth))
          })) }));
          return rows.some(hasWords) ? [{ block: true, node: withName(el, { t: "table", c: rows }) }] : [];
        }
      }
      const items = read(el, depth);
      const hasBlock = items.some((item) => item.block);
      if (HOLDS[tag]) {
        const node = withName(el, { t: HOLDS[tag], c: nodes(hasBlock ? inBlocks(items, "p") : items) });
        return hasWords(node) || node.a ? [{ block: true, node }] : [];
      }
      const style = INLINE.has(tag) || tag.includes("-") ? getComputedStyle(el).display : "block";
      const isInline = !hasBlock && (style.startsWith("inline") || style === "contents" || style.startsWith("ruby"));
      const target = tag === "A" ? targetOf(el) : "";
      if (target) {
        // Around a picture or paragraphs the link is a block that holds them; else it is words in a line.
        const link = withName(el, { t: "a", a: { href: target }, c: nodes(hasBlock ? inBlocks(items, "p") : items) });
        if (isInline) return [{ node: link }];
        return hasWords(link) ? [{ block: true, node: hasBlock ? link : { t: "p", c: [link] } }] : [];
      }
      if (isInline) {
        const words = nodes(items);
        const marked = withName(el, { t: NAMES[tag] || "span", c: words });
        return NAMES[tag] || marked.a ? [{ node: marked }] : items;
      }
      const placed = inBlocks(items, "p");
      const mark = withName(el, { t: "span", c: [] });
      return mark.a ? [{ block: true, node: mark }, ...placed] : placed;
    };

    let content = nodes(inBlocks(read(root, 0), "p"));
    // The lead picture often stands between the headline and the text.
    const has = (node, tag) => typeof node !== "string" && (node.t === tag || (node.c || []).some((child) => has(child, tag)));
    if (scope !== root && !content.slice(0, 3).some((node) => has(node, "img"))) {
      const lead = Array.from(scope.querySelectorAll("img"))
        .filter((img) => isReal(img) && !inFurniture(img) && !isBeside(img) && img.offsetWidth >= 200 && img.offsetHeight >= 120 && (img.compareDocumentPosition(root) & Node.DOCUMENT_POSITION_FOLLOWING))
        .sort((a, b) => b.offsetWidth * b.offsetHeight - a.offsetWidth * a.offsetHeight)[0];
      const node = lead && picture(lead);
      const target = targetOf(lead?.closest("a") || {});
      if (node && typeof node !== "string") content = [target ? { t: "a", a: { href: target }, c: [node] } : node, ...content];
    }
    if (!content.some(hasWords)) return null;
    const language = attr(document.documentElement, "lang") || attr(body, "lang");
    return JSON.stringify({ title, byline, date, lang: language, dir: getComputedStyle(root).direction, nodes: content });
    } catch { return null; }
    """#
}
