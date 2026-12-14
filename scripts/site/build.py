#!/usr/bin/env python3
"""Build the WukongMind website (site/) into _site/ and check it.

    python3 -I scripts/site/build.py [--out DIR] [--no-tests]

Standard library only. What is built:

  home      site/home.html, its text in site/lang/<code>/home.json and asks.json, the
            language-neutral facts behind it in site/data.json; home.css and home.js load here only
  privacy   rendered from PRIVACY.md        terms   rendered from TERMS.md (when it exists)
  support   hand-written per language, site/lang/<code>/support.html
  extra     every folder site/pages/<name>/ that holds page.html becomes the page /<name>/ with its
            own page.css, page.js and strings file site/lang/<code>/<name>.json (see NOTES for the
            Developers page). The navigation and footer link to it only when it exists.

site/layout.html is the frame of every page: header, the glass browser bar, the Agent panel and
its sheets (site.js), footer. Its text is in site/lang/<code>/meta.json. Templates hold no
sentences: {{name}} is a value, {{>name}} a partial from site/partials/, <!--if:flag--> a part
that is built only when the flag is set, <!--each:list--> one copy per item of a list of strings.

Languages: LANGS below; en is served at the root, every other code in its own folder. Adding a
language needs its folder under site/lang/, its screenshots under site/assets/shots/, and its
code in LANGS; the build then insists that its strings files have exactly the keys of en.
In every language the step labels (agent.tool, agent.doing) must be the app's own strings in that
language, read from the app's string catalogue; a label the catalogue lacks is a named warning.
The request patterns (agent.kw) must be the same in every language, character for character.
A Chinese language's strings must hold no character that only the other Chinese script has
(check_script), a sentence pinned to that language's README or store listing (data.json
"local_pins") may not be reworded anywhere on its pages, and every page's language links and
hreflang links must lead to that same page in each language (check_language_links).

After building, check() reads the result back and fails on any problem (exit 1): structure and
links of every page, text rules, what the page claims about the repository, clean assets, the
names shared by HTML, CSS and scripts, the hooks the bar and the pages leave for each other
(hooks_check), colour contrast, and the byte budgets printed at the end.
Then domtest.js runs the built scripts against a stand-in DOM and presses through every request,
Stop, the keep sheet, the Scripts list, reset, reload, the theme control and the failure modes
(plain Node, no packages; --no-tests skips it). The build passes only if both pass.
"""
import html
import json
import os
import re
import shutil
import subprocess
import sys
from html.parser import HTMLParser
from urllib.parse import quote

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True
sys.path.insert(0, HERE)  # python3 -I leaves the script's folder off the path
import contrast  # noqa: E402
import dev_checks  # noqa: E402
import meta as site_meta  # noqa: E402
import qr  # noqa: E402
import qr_decode  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(HERE))
SITE = os.path.join(ROOT, "site")
LANGS = ["en", "zh-Hans", "zh-Hant"]  # en is served at the root, every other language in a folder named by its code

# Byte budgets, uncompressed. (aim, hard limit): over the aim is a warning, over the limit fails.
BUDGET = {"html": (60_000, 100_000), "css": (70_000, 70_000), "js": (32_000, 32_000), "fold": (300_000, 300_000), "file": (100_000, 100_000)}
# A page with a budget of its own, by its path in the output. The Developers page is the reference page: it
# carries what the home page no longer does, so it may be larger, and that limit is also its limit as a file.
PAGE_BUDGET = {"developers/index.html": (100_000, 130_000)}


def page_of(rel):
    """A built file's path without its language folder: a page has the same budget in every language."""
    parts = rel.replace(os.sep, "/").split("/")
    return "/".join(parts[1:] if parts[0] in LANGS[1:] else parts)
STYLES, SCRIPTS = ("styles.css", "home.css"), ("site.js", "home.js")
# Class names that are meant to have no CSS rule of their own (none today; add with a reason).
HOOKS = set()
# Classes that are on a page only when their part is on: the star count (config.json, 50 or more) and the
# language links (more than one entry in LANGS).
OPTIONAL = {"star-n", "langs"}
# data- attributes that are in the HTML for a reader other than this website's scripts and style sheets:
# data-nosnippet is for search engines (the planted box must not be quoted as the page).
FOR_OTHERS = {"data-nosnippet"}


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def load(path):
    return json.loads(read(path))


def is_tbd(value):
    return value.endswith("_TBD")


# --- Markdown (the small subset PRIVACY.md and TERMS.md use; anything else fails the build) ---

UNSUPPORTED = re.compile(r"(\||```|\d+\.|\* |<(?!https?://))")


def inline(text, blob):
    codes = []

    def stash(m):
        codes.append(html.escape(m.group(1), quote=False))
        return "\x00%d\x00" % (len(codes) - 1)

    text = re.sub(r"`([^`]+)`", stash, text)
    text = html.escape(text, quote=False)

    def link(m):
        href = m.group(2)
        if not re.match(r"([a-z][a-z0-9+.-]*:|#)", href, re.I):  # a repo-relative file
            href = blob + href
        return '<a href="%s">%s</a>' % (html.escape(href, quote=True), m.group(1))

    text = re.sub(r"\[([^\]]+)\]\(([^)\s]+)\)", link, text)
    text = re.sub(r"&lt;(https?://[^\s&]+)&gt;", r'<a href="\1">\1</a>', text)
    text = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", text)
    text = re.sub(r"(?<![*\w])\*([^*\n]+)\*(?![*\w])", r"<em>\1</em>", text)
    return re.sub("\x00(\\d+)\x00", lambda m: "<code>%s</code>" % codes[int(m.group(1))], text)


def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", re.sub(r"<[^>]+>", "", text).lower()).strip("-")


def markdown(src, blob):
    lines = src.split("\n")
    out, i = [], 0

    def fail(msg):
        raise SystemExit("markdown: %s: %r" % (msg, lines[i]))

    while i < len(lines):
        line = lines[i]
        if not line.strip():
            i += 1
        elif line.startswith("#"):
            m = re.match(r"(#{1,3}) +(.+)$", line)
            if not m:
                fail("heading")
            n, body = len(m.group(1)), inline(m.group(2), blob)
            out.append('<h%d id="%s">%s</h%d>' % (n, slug(body), body, n))
            i += 1
        elif re.match(r"\s*- ", line):
            items = []  # (indent, text)
            while i < len(lines) and (re.match(r"\s*- ", lines[i]) or (lines[i].startswith("  ") and lines[i].strip() and items)):
                m = re.match(r"(\s*)- (.*)$", lines[i])
                if m:
                    items.append([len(m.group(1)), m.group(2)])
                else:
                    items[-1][1] += " " + lines[i].strip()
                i += 1
            out.append(render_list(items, blob))
        elif line.startswith(">"):
            quoted = []
            while i < len(lines) and lines[i].startswith(">"):
                quoted.append(lines[i].lstrip("> ").rstrip())
                i += 1
            if any("[!" in q for q in quoted):
                fail("alert blockquote")
            out.append("<blockquote><p>%s</p></blockquote>" % inline(" ".join(quoted), blob))
        elif UNSUPPORTED.match(line):
            fail("unsupported construct")
        else:
            para = []
            while i < len(lines) and lines[i].strip() and not re.match(r"(#|\s*- |>)", lines[i]):
                if UNSUPPORTED.match(lines[i]):
                    raise SystemExit("markdown: unsupported construct: %r" % lines[i])
                para.append(lines[i].strip())
                i += 1
            out.append("<p>%s</p>" % inline(" ".join(para), blob))
    return "\n".join(out)


def render_list(items, blob):
    def build(pos, indent):
        parts = ["<ul>"]
        while pos < len(items) and items[pos][0] >= indent:
            if items[pos][0] > indent:
                raise SystemExit("markdown: list nested more than one level at once")
            text = inline(items[pos][1], blob)
            pos += 1
            sub_list = ""
            if pos < len(items) and items[pos][0] > indent:
                sub_list, pos = build(pos, items[pos][0])
            parts.append("<li>%s%s</li>" % (text, sub_list))
        parts.append("</ul>")
        return "".join(parts), pos

    return build(0, items[0][0])[0]


# --- Facts read from the repository at build time ---

def repo_facts():
    """Values the page states about the code, each read from the file that decides it. A value that
    cannot be read (a file moved, two targets disagree) is absent, and building a page that shows it fails."""
    facts = {}
    pbx_path = os.path.join(ROOT, "WukongMind.xcodeproj", "project.pbxproj")
    pbx = read(pbx_path) if os.path.exists(pbx_path) else ""
    versions = set(re.findall(r"MARKETING_VERSION = ([0-9][0-9.]*);", pbx))
    if len(versions) == 1:
        facts["version"] = versions.pop()
    targets = set(re.findall(r"IPHONEOS_DEPLOYMENT_TARGET = ([0-9][0-9.]*);", pbx))
    if len(targets) == 1:
        facts["min_os"] = targets.pop().split(".")[0]
    managers = ("Package.swift", "Package.resolved", "Podfile", "Cartfile")
    if pbx and not re.search(r"XC(Remote|Local)SwiftPackageReference|XCSwiftPackageProductDependency", pbx) \
            and not any(os.path.exists(os.path.join(ROOT, m)) for m in managers):
        facts["packages"] = "0"
    license_path = os.path.join(ROOT, "LICENSE")
    if os.path.exists(license_path):
        top = read(license_path)[:400]
        if "Apache License" in top and "Version 2.0" in top:
            facts["license"] = "Apache-2.0"
    tests = 0
    for dirpath, _, files in os.walk(os.path.join(ROOT, "WukongMindTests")):
        for name in files:
            if name.endswith(".swift"):
                tests += len(re.findall(r"^\s*func test\w*\(", read(os.path.join(dirpath, name)), re.M))
    if tests:
        facts["tests"] = "{:,}".format(tests)
    regions = re.search(r"knownRegions = \(([^)]*)\)", pbx)
    if regions:
        langs = [x.strip().strip('"') for x in regions.group(1).split(",") if x.strip() and x.strip() != "Base"]
        facts["langs"] = str(len(langs))
    models_path = os.path.join(ROOT, "WukongMind", "ProviderModels.swift")
    steps = re.findall(r"static let defaultMaxSteps = (\d+)", read(models_path)) if os.path.exists(models_path) else []
    if len(steps) == 1:
        facts["max_steps"] = steps[0]
    try:
        line = subprocess.run(["git", "-C", ROOT, "log", "-1", "--format=%h %cs"], capture_output=True, text=True, timeout=10).stdout.split()
        if len(line) == 2:
            facts["commit"], facts["commit_date"] = line
    except (OSError, subprocess.SubprocessError):
        pass
    return facts


def plain(text):
    """A sentence as compared with its source: no markup, straight quotes, single spaces, lower case."""
    text = html.unescape(re.sub(r"<[^>]+>", "", text)).replace("\u2019", "'").replace("**", "")
    return re.sub(r"\s+", " ", text).strip().lower()


def check_sources(data, strings, agent, repo, others=None):
    """What the English page claims about the source must be in the source. Returns the problems found.
    others: the strings a key may name besides home.json, as {"meta": …, "asks": …, "support": text}."""
    problems, cache = [], {}

    def source(path):
        if path not in cache:
            full = os.path.join(ROOT, path)
            if not os.path.exists(full):
                problems.append("source file %s is gone" % path)
            try:
                cache[path] = read(full) if os.path.isfile(full) else ""
            except UnicodeDecodeError:  # a picture: it only has to exist
                cache[path] = ""
        return cache[path]

    def text_at(key):
        node = strings
        if ":" in key:  # meta:ui.foot_note, asks:asks.keep-it.result, support: (the whole page)
            root, key = key.split(":", 1)
            node = (others or {}).get(root, {})
        for part in key.split(".") if key else []:
            node = node[int(part)] if isinstance(node, list) else node.get(part, {})
        return node if isinstance(node, str) else ""

    for name, tool in data["tools"].items():
        if '"%s"' % tool["name"] not in source(tool["src"]):
            problems.append("tool %s (%s) is not in %s" % (name, tool["name"], tool["src"]))
        for group in ("tool", "doing"):
            label = agent[group].get(name)
            if not label or '"%s"' % label not in source(data["tool_labels"]):
                problems.append("agent.%s.%s: the app has no label %r in %s" % (group, name, label, data["tool_labels"]))
    for group, names in data["providers"].items():
        for name in names:
            if name not in source(data["providers_src"]):
                problems.append("provider %r (%s) is not named in %s" % (name, group, data["providers_src"]))
    doc = re.sub(r"\\\n\s*", "", source(data["build"]["src"]))
    for command in data["build"]["commands"]:
        if command.replace("{{repo_url}}", repo) not in doc:
            problems.append("build command %r is not in %s" % (command, data["build"]["src"]))
    for quote_ in data["quotes"]:
        said = plain(text_at(quote_["key"]))
        if not said:
            problems.append("quote %s: no such string in home.json" % quote_["key"])
        elif plain(quote_["text"]) not in plain(source(quote_["src"])):
            problems.append("quote %s: %s does not contain %r" % (quote_["key"], quote_["src"], quote_["text"]))
        elif plain(quote_["text"]) not in said:
            problems.append("quote %s: the page no longer says %r" % (quote_["key"], quote_["text"]))
    for claim in data.get("claims", []):
        if not text_at(claim["key"]).strip():
            problems.append("claim %s: no such string" % claim["key"])
        elif norm(claim["text"]).lower() not in norm(source(claim["src"])).lower():  # norm, not plain: a "<" in prose is not a tag
            problems.append("claim %s: %s no longer says %r" % (claim["key"], claim["src"], claim["text"]))
    for ask in data["asks"]:
        text = source(ask["src"])
        if ask.get("needle") and ask["needle"] not in text:
            problems.append("ask %s: %s does not contain %r" % (ask["id"], ask["src"], ask["needle"]))
    for fact in data["facts"]:
        source(fact["src"].split("#")[0])
    return problems


# --- The app's own words, in every built language ---

CATALOGUE = "WukongMind/Localizable.xcstrings"  # the app's string catalogue: each English string and its translations
# What the catalogue does not have in a language: a step label that could therefore not be compared, or a label the
# Developers page therefore shows in English. check() prints each line as a warning and counts it; it is not a
# failure, because the app itself shows English there, and it is never a silent pass.
APP_WORDS_MISSING = []


def app_strings(lang):
    """{the English string: the app's own string in lang}, read from the app's string catalogue. An entry's key
    is its English text unless the entry carries an English value of its own. In the catalogue's source language
    every string is its own value. Entries with plural forms have no single value in a translation and are left out."""
    catalogue = json.loads(read(os.path.join(ROOT, CATALOGUE)))
    source, out = catalogue.get("sourceLanguage", "en"), {}
    for key, entry in catalogue["strings"].items():
        there = entry.get("localizations", {})
        english = there.get(source, {}).get("stringUnit", {}).get("value", key)
        value = english if lang == source else there.get(lang, {}).get("stringUnit", {}).get("value")
        if value:
            out[key] = value
            out.setdefault(english, value)
    return out


def app_word(lang, names, english, where, then="the page shows the English"):
    """The app's string for an English one; a named warning and the English string when the app has none."""
    if english not in names:
        line = "%s: %s has no %s value for %r; %s" % (where, CATALOGUE, lang, english, then)
        if line not in APP_WORDS_MISSING:
            APP_WORDS_MISSING.append(line)
    return names.get(english, english)


def check_app_labels(lang, tools, agent, english_agent, names):
    """The step labels a page shows (agent.tool and agent.doing in site/lang/<lang>/meta.json) must be the app's own
    strings in the language of the page, character for character: for each label, what the string catalogue holds
    for the English label (english_agent: the English agent strings; names: app_strings(lang)). The same rule in
    every language: in English the label has to be a string of the catalogue. A label that differs is a problem;
    a label the catalogue has no value for in this language cannot be compared, and that is a warning by name.
    Returns (problems, labels compared)."""
    problems, compared = [], 0
    for group in ("tool", "doing"):
        for name in tools:
            english, said = english_agent[group].get(name), agent[group].get(name)
            where = "site/lang/%s/meta.json agent.%s.%s" % (lang, group, name)
            if english not in names:
                app_word(lang, names, english, where, "the label %r was not compared" % said)
            elif said != names[english]:
                problems.append("%s is %r; the app's %s string for %r is %r (%s)" % (where, said, lang, english, names[english], CATALOGUE))
            else:
                compared += 1
    return problems, compared


def kw_differences(lang, english, kw, path="agent.kw"):
    """Problems for every request pattern of a language that is not, character for character, the English one."""
    problems = []
    for key in sorted(set(english or {}) | set(kw or {})):
        ours, theirs = (english or {}).get(key), (kw or {}).get(key)
        if isinstance(ours, dict) or isinstance(theirs, dict):
            problems += kw_differences(lang, ours if isinstance(ours, dict) else {}, theirs if isinstance(theirs, dict) else {}, "%s.%s" % (path, key))
        elif ours != theirs:
            problems.append("site/lang/%s/meta.json %s.%s is not the pattern of site/lang/%s/meta.json; the patterns must be the same in every language" % (lang, path, key, LANGS[0]))
    return problems


def norm(text):
    """A sentence as compared word for word: capitals and punctuation stay; only quote marks are straightened,
    Markdown bold dropped and white space joined."""
    text = html.unescape(text).replace("**", "")
    for curly, straight in (("\u2018", "'"), ("\u2019", "'"), ("\u201c", '"'), ("\u201d", '"')):
        text = text.replace(curly, straight)
    return re.sub(r"\s+", " ", text).strip()


def visible_text(page):
    """The words of a built page in reading order: the body without scripts, pictures and code blocks. Inline
    tags vanish, every other tag is a space, so a sentence inside one paragraph stays in one piece."""
    body = page[max(page.find("<body"), 0):]
    body = re.sub(r"<(script|style|svg|pre)\b.*?</\1>", " ", body, flags=re.S)
    body = re.sub(r"</?(?:a|b|strong|em|i|span|code|q|small|abbr|cite|mark)\b[^>]*>", "", body)
    return norm(re.sub(r"<[^>]+>", " ", body))


def pin_forms(pin):
    want = norm(pin["text"])
    return {want, want[0].upper() + want[1:]}


def near_copies(pins, pages):
    """No page may carry a near copy of a pinned sentence: wherever one of a pin's probes turns up, it has to sit
    inside an exact pinned sentence. A sentence a page gives twice is held in both places. pages: {name: visible text}."""
    problems = []
    for rel, text in sorted(pages.items()):
        exact = [(m.start(), m.end()) for pin in pins for form in pin_forms(pin) for m in re.finditer(re.escape(form), text)]
        for pin in pins:
            for probe in pin.get("probes", []):
                for m in re.finditer(re.escape(norm(probe)), text, re.I):
                    if not any(a <= m.start() and m.end() <= b for a, b in exact):
                        problems.append("%s: “…%s…” is near the pinned sentence %s (%s) but is not it, word for word" % (
                            rel, text[max(0, m.start() - 50):m.end() + 50], pin["id"], pin["src"]))
    return problems


def check_pins(pins, pages):
    """data.json "pins": sentences the site gives as the repository's own words. Each must still be in its
    source file exactly, must be on the pages that promise it, and no page may carry a near copy: wherever one
    of a pin's probes turns up, it has to sit inside an exact pinned sentence. pages: {name: visible text}."""
    problems = []
    for pin in pins:
        path = os.path.join(ROOT, pin["src"])
        if not os.path.isfile(path) or norm(pin["text"]) not in norm(read(path)):
            problems.append("pin %s: %s no longer says, word for word, %r" % (pin["id"], pin["src"], pin["text"]))
    problems += near_copies(pins, pages)
    for pin in pins:
        for rel in pin.get("must", []):
            if rel not in pages:
                problems.append("pin %s: %s, which has to carry it, was not built" % (pin["id"], rel))
            elif not any(form in pages[rel] for form in pin_forms(pin)):
                problems.append("%s: the pinned sentence %s (%s) is missing: %r" % (rel, pin["id"], pin["src"], pin["text"]))
    return problems


# --- Templates ---

def sub(template, values, where):
    def repl(m):
        key = m.group(1)
        if key not in values:
            raise SystemExit("%s: unknown placeholder {{%s}}" % (where, key))
        return values[key]

    return re.sub(r"\{\{([\w.]+)\}\}", repl, template)


def gates(text, flags, where):
    def repl(m):
        name = m.group(2)
        if name not in flags:
            raise SystemExit("%s: unknown flag <!--if:%s-->" % (where, name))
        return m.group(3) if bool(flags[name]) != bool(m.group(1)) else ""

    return re.sub(r"<!--if:(!?)([\w.-]+)-->(.*?)<!--/if:\2-->", repl, text, flags=re.S)


def each(text, lists, where):
    """<!--each:name-->…<!--/each:name-->: one copy per item. Inside, {{.key}} is the item's string (or {{.}}
    when the item is a string), {{.n}} its number from 1, and <!--if:.key--> keeps a part only when the item has that key."""
    def repl(m):
        name = m.group(1)
        if name not in lists:
            raise SystemExit("%s: unknown list <!--each:%s-->" % (where, name))
        out = []
        for n, item in enumerate(lists[name], 1):
            item = dict(item) if isinstance(item, dict) else {"": item}
            item["n"] = str(n)
            part = re.sub(r"<!--if:(!?)\.(\w+)-->(.*?)<!--/if:\.\2-->", lambda g: g.group(3) if bool(item.get(g.group(2))) != bool(g.group(1)) else "", m.group(2), flags=re.S)

            def field(g):
                if g.group(1) not in item:
                    raise SystemExit("%s: item %d of %s has no %r" % (where, n, name, g.group(1)))
                return item[g.group(1)]

            out.append(re.sub(r"\{\{\.(\w*)\}\}", field, part))
        return "".join(out)

    return re.sub(r"<!--each:([\w.]+)-->(.*?)<!--/each:\1-->", repl, text, flags=re.S)


def expand(text, partials, where):
    for _ in range(3):  # a partial may use another
        text = re.sub(r"\{\{>(\w+)\}\}", lambda m: partials[m.group(1)] if m.group(1) in partials else sys.exit("%s: no partial %s" % (where, m.group(1))), text)
    return text


def flatten(node, prefix, values, lists, resolve):
    """home.json → values t_group_key (strings) and lists group_key (lists of strings or of {key: string})."""
    for key, value in node.items():
        name = prefix + key
        if key.startswith("_"):
            continue
        if isinstance(value, dict):
            flatten(value, name + "_", values, lists, resolve)
        elif isinstance(value, list):
            lists[name] = [{k: resolve(v) for k, v in item.items()} if isinstance(item, dict) else resolve(item) for item in value]
        else:
            values["t_" + name] = resolve(value)


def shape(node):
    """The keys of a strings file, without its sentences: what a translation must match."""
    if isinstance(node, dict):
        return {k: shape(v) for k, v in node.items() if not k.startswith("_")}
    if isinstance(node, list):
        return [shape(v) for v in node]
    return ""


def squeeze_html(page):
    """Drop the indentation of the page's lines. Text inside <pre> and <script> is left alone."""
    parts = re.split(r"(<pre\b.*?</pre>|<script\b.*?</script>)", page, flags=re.S)
    return "".join(part if i % 2 else re.sub(r"\n[ \t]+", "\n", part) for i, part in enumerate(parts))


def squeeze_css(css):
    """Comments, indentation and the line breaks after { } ; , go. Nothing else is rewritten."""
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    css = re.sub(r"\n\s+", "\n", css)
    css = re.sub(r"([{};,])\n", r"\1", css)
    return re.sub(r"\s*\{\s*", "{", css).strip() + "\n"


def squeeze_js(js):
    """Whole-line comments, indentation and blank lines go. Line breaks stay, so no statement is joined to the next.
    The scripts keep to what this needs: no line of a template string starts with // or /*."""
    js = re.sub(r"^[ \t]*/\*.*?\*/[ \t]*\n", "", js, flags=re.S | re.M)
    lines = [line.strip() for line in js.split("\n")]
    return "\n".join(line for line in lines if line and not line.startswith("//")) + "\n"


def json_for_script(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")


def directory(lang, page):
    return "/".join(x for x in ("" if lang == "en" else lang, "" if page == "home" else page) if x)


def href(here, target, fragment=""):
    rel = os.path.relpath(target or ".", here or ".")
    return ("" if rel == "." else rel + "/") + fragment or "./"


def qr_tile(url):
    """The QR code for `url` as inline SVG, proven before it ships: the picture's own path is read back into
    modules and decoded by a decoder that shares nothing with the encoder. A mismatch stops the build."""
    svg = qr.svg(url, border=4)
    size = int(re.search(r'viewBox="0 0 (\d+) \d+"', svg).group(1))
    grid = [[False] * size for _ in range(size)]
    runs = re.findall(r"M(\d+) (\d+)h(\d+)v1h-\d+z", svg)
    if "".join("M%s %sh%sv1h-%sz" % (x, y, w, w) for x, y, w in runs) != re.search(r' d="([^"]+)"', svg).group(1):
        raise SystemExit("qr: the SVG path is not the row-run form this check reads")
    for x, y, w in runs:
        for i in range(int(x), int(x) + int(w)):
            grid[int(y)][i] = True
    if any(any(row[:4]) or any(row[-4:]) for row in grid) or any(any(row) for row in grid[:4] + grid[-4:]):
        raise SystemExit("qr: the 4-module quiet zone is not empty")
    inner = [row[4:-4] for row in grid[4:-4]]
    try:
        got = qr_decode.decode(inner)["text"]
    except AssertionError as e:
        raise SystemExit("qr: the generated code does not decode: %s" % e)
    if got != url or inner != qr.matrix(url):
        raise SystemExit("qr: the generated code reads %r, not %r" % (got, url))
    return svg.replace("<svg ", '<svg class="qr-svg" aria-hidden="true" focusable="false" ', 1), len(inner)


def render_asks(data, strings, ring):
    """The request list: data.json says which requests exist, what proves them and which ones this website can
    run; asks.json says them in one language. A request the site can run is a button with a ring."""
    out = []
    for group in data["ask_groups"]:
        rows = []
        for ask in (a for a in data["asks"] if a["group"] == group):
            text = strings["asks"][ask["id"]]
            say = html.escape(text["say"], quote=True)
            if ask.get("runs"):
                head = '<button type="button" class="ask-say" data-ask="%s">%s<span>%s</span></button>' % (say, ring, say)
            else:
                head = '<p class="ask-say"><span>%s</span></p>' % say
            # A request this website runs shows its result when it is pressed; one it cannot run says it in a line.
            result = '<p class="ask-res">%s</p>' % text["result"] if text.get("result") else ""
            if not ask.get("runs") and not result:
                sys.exit("asks.json: %s cannot run here, so it needs a result line" % ask["id"])
            rows.append('<li class="ask" id="ask-%s">%s%s</li>' % (ask["id"], head, result))
        runs = any(a.get("runs") for a in data["asks"] if a["group"] == group)
        out.append('<div class="ask-group"><h3 class="ask-h">%s</h3><ul class="ask-list%s" role="list">\n%s\n</ul></div>' % (strings["groups"][group], "" if runs else " plain", "\n".join(rows)))
    return "\n".join(out)


def build(out):
    config = load(os.path.join(SITE, "config.json"))
    data = load(os.path.join(SITE, "data.json"))
    repo = config["repo_url"]
    blob = repo + "/blob/main/"
    facts = repo_facts()
    sources = {"privacy": "PRIVACY.md"}
    if os.path.exists(os.path.join(ROOT, "TERMS.md")):
        sources["terms"] = "TERMS.md"
    docs = {p: markdown(read(os.path.join(ROOT, f)).rstrip("\n"), blob) for p, f in sources.items()}
    pages_dir = os.path.join(SITE, "pages")
    extra = sorted(n for n in (os.listdir(pages_dir) if os.path.isdir(pages_dir) else []) if os.path.isfile(os.path.join(pages_dir, n, "page.html")))
    pages = ["home", "privacy", "support"] + (["terms"] if "terms" in sources else []) + extra
    has_tf, has_email = not is_tbd(config["testflight_url"]), not is_tbd(config["support_email"])
    stars = int(config.get("github_stars") or 0)
    host, _, site_path = re.sub(r"^https?://", "", config["base_url"]).partition("/")
    for key in ("support_email", "testflight_url"):
        if is_tbd(config[key]):
            print("note: %s is %s; the part of the site that needs it is not rendered" % (key, config[key]))
    qr_svg, qr_modules = qr_tile(config["testflight_url"]) if has_tf else ("", 0)
    if has_tf:
        print("qr: %d×%d modules for %s, decoded back from the SVG by the independent decoder" % (qr_modules, qr_modules, config["testflight_url"]))

    shutil.rmtree(out, ignore_errors=True)
    assets = os.path.join(SITE, "assets")
    shutil.copytree(assets, os.path.join(out, "assets"), ignore=lambda d, names: [n for n in names if d == os.path.join(assets, "shots") and n not in LANGS])
    for name in STYLES:
        write(os.path.join(out, name), squeeze_css(read(os.path.join(SITE, name))))
    for name in SCRIPTS:
        write(os.path.join(out, name), squeeze_js(read(os.path.join(SITE, name))))
    for name in extra:
        for kind, squeeze in (("css", squeeze_css), ("js", squeeze_js)):
            path = os.path.join(pages_dir, name, "page." + kind)
            if os.path.isfile(path):
                write(os.path.join(out, "%s.%s" % (name, kind)), squeeze(read(path)))
    head_script = squeeze_js(read(os.path.join(SITE, "head.js"))).strip()
    pdir = os.path.join(SITE, "partials")
    partials = {n[:-5]: read(os.path.join(pdir, n)).strip() for n in sorted(os.listdir(pdir)) if n.endswith(".html")}
    flags = {"tf": has_tf, "email": has_email, "langs": len(LANGS) > 1, "stars": stars >= 50, "pages": bool(extra)}
    flags.update({"page-" + n: True for n in extra})
    flags.setdefault("page-developers", False)
    write(os.path.join(out, ".nojekyll"), "")
    english = {}

    for lang in LANGS:
        src = os.path.join(SITE, "lang", lang)
        meta = load(os.path.join(src, "meta.json"))
        if meta.get("html_lang") != lang:  # the sitemap, the link-preview locale and the address go by the folder's name
            raise SystemExit("site/lang/%s/meta.json: html_lang is %r; it must be the folder's name, %r" % (lang, meta.get("html_lang"), lang))
        home_strings, ask_strings = load(os.path.join(src, "home.json")), load(os.path.join(src, "asks.json"))
        extra_strings = {n: load(os.path.join(src, n + ".json")) for n in extra}
        files = dict({"meta.json": meta, "home.json": home_strings, "asks.json": ask_strings}, **{n + ".json": s for n, s in extra_strings.items()})
        if lang == "en":
            english = {name: shape(node) for name, node in files.items()}
        for name, node in files.items():
            if shape(node) != english[name]:
                raise SystemExit("site/lang/%s/%s does not have the same keys and list lengths as site/lang/en/%s" % (lang, name, name))
        names = app_strings(lang)
        missing = [a["id"] for a in data["asks"] if a["id"] not in ask_strings["asks"]]
        if missing:
            raise SystemExit("site/lang/%s/asks.json has no text for: %s" % (lang, ", ".join(missing)))
        for page in pages:
            here = directory(lang, page)
            root = os.path.relpath(".", here) + "/" if here else ""
            link = lambda p, frag="": href(here, directory(lang, p), frag)
            values = {
                "root": root, "repo_url": repo, "blob": blob, "home": link("home"), "privacy": link("privacy"), "support": link("support"),
                "terms": link("terms") if "terms" in sources else link("privacy"), "support_email": config["support_email"],
                "testflight_url": config["testflight_url"], "email_line": "", "shots": "%sassets/shots/%s" % (root, lang),
                "host": host, "page": page, "stars": "{:,}".format(stars),
                "warning_src": data["warning_src"].get(lang, data["warning_src"]["en"]),
            }
            values.update({"f_" + k: v for k, v in facts.items()})
            values.update({"page_" + n: link(n) for n in extra})
            if has_email:
                values["email_line"] = sub(read(os.path.join(src, "email.html")), values, lang + "/email.html")
            ui = {"u_" + k: sub(v, values, lang + "/meta.json ui") for k, v in meta["ui"].items()}
            values.update(ui)
            values.update({"u_say_" + k: html.escape(v, quote=True) for k, v in meta["agent"]["say"].items()})
            head_extra = body_end = ""
            lists = {}
            if page in docs:
                note = sub(read(os.path.join(src, "privacy_note.html")), values, lang + "/privacy_note.html").strip()
                inner = '<div class="doc"%s>\n%s\n</div>' % (' lang="en"' if lang != "en" else "", docs[page])
                body = (note + "\n" if note else "") + inner
            elif page == "home":
                resolve = lambda s: sub(s, values, lang + "/home.json")
                flatten(home_strings, "", values, lists, resolve)
                for f in data["facts"]:
                    if "f_" + f["key"] not in values:
                        sys.exit("fact %s could not be read from the repository" % f["key"])
                values["asks"] = render_asks(data, ask_strings, partials["ring"])
                values["qr_svg"] = qr_svg
                values["mailto"] = "mailto:?subject=%s&amp;body=%s" % (quote(home_strings["get"]["mail_subject"], safe=""), quote(config["testflight_url"], safe=""))
                body = read(os.path.join(SITE, "home.html"))
                head_extra = '<link rel="stylesheet" href="%shome.css">' % root
                body_end = '<script src="%shome.js" defer></script>' % root
            elif page in extra:
                resolve = lambda s: sub(s, values, "%s/%s.json" % (lang, page))
                dev_checks.apply(page, extra_strings[page], values, lists, blob, repo,
                                 (lambda english, l=lang, n=names: app_word(l, n, english, "%s/developers" % l)) if lang != "en" else None)
                flatten(extra_strings[page], "", values, lists, resolve)
                body = read(os.path.join(pages_dir, page, "page.html"))
                if os.path.isfile(os.path.join(pages_dir, page, "page.css")):
                    head_extra = '<link rel="stylesheet" href="%s%s.css">' % (root, page)
                if os.path.isfile(os.path.join(pages_dir, page, "page.js")):
                    body_end = '<script src="%s%s.js" defer></script>' % (root, page)
            else:
                body = '<div class="doc">\n%s\n</div>' % read(os.path.join(src, page + ".html"))

            def title_of(p):
                return extra_strings[p]["page"] if p in extra else meta["pages"][p]

            lists["nav"] = [{"href": link("home", "#" + anchor), "label": label} for anchor, label in meta["nav"]]
            lists["pages"] = [{"href": link(p), "label": title_of(p)["short"], "current": "1" if p == page else ""} for p in extra]
            lists["legal"] = [{"href": link(p), "label": title_of(p)["short"], "current": "1" if p == page else ""} for p in pages if p != "home" and p not in extra]
            lists["langs"], alternates = [], []
            for other in LANGS:
                target = directory(other, page)
                om = load(os.path.join(SITE, "lang", other, "meta.json"))
                lists["langs"].append({"href": href(here, target), "code": om["html_lang"], "label": om["label"], "current": "1" if other == lang else ""})
                alternates.append('<link rel="alternate" hreflang="%s" href="%s">' % (om["html_lang"], config["base_url"] + (target + "/" if target else "")))
            alternates.append('<link rel="alternate" hreflang="x-default" href="%s">' % (config["base_url"] + (directory("en", page) + "/" if directory("en", page) else "")))
            # What site.js says and matches in this language, and the few facts it needs about this page.
            agent = dict(site_meta.agent_strings(meta["agent"]), page=page, match="*://%s/%s*" % (host, site_path))
            if page != "home":
                # The patterns for the Questions (agent.kw.faq) only ever lead to a Question on the page itself
                # (site.js: getElementById('faq-…')), and only the home page has them; without one the bar gives the
                # same answer as for a sentence it does not know. So the other pages do not carry them (1.4 kB each).
                # check() holds every built page to this: all the patterns, and the Questions' exactly where they are.
                agent["kw"] = dict(agent["kw"], faq={})
            values.update({
                "lang": meta["html_lang"], "title": html.escape(sub(title_of(page)["title"], values, lang + " page title")),
                "description": html.escape(sub(title_of(page)["description"], values, lang + " page description")),
                "canonical": config["base_url"] + (here + "/" if here else ""), "alternates": "\n".join(alternates),
                "head_script": head_script, "head_extra": head_extra, "body_end": body_end, "agent_json": json_for_script(agent),
            })
            site_meta.head(page, meta["html_lang"], [x["code"] for x in lists["langs"]], values, config, facts, has_tf)
            where = "%s/%s" % (lang, page)

            def render(text):
                text = each(expand(text, partials, where), lists, where)
                return sub(gates(text, flags, where), values, where)

            values["body"] = render(body)
            write(os.path.join(out, here, "index.html"), squeeze_html(render(read(os.path.join(SITE, "layout.html")))))
        if lang == "en":
            problems = check_sources(data, home_strings, meta["agent"], repo,
                                     {"meta": meta, "asks": ask_strings, "support": read(os.path.join(src, "support.html"))})
            if problems:
                raise SystemExit("\n".join("source check: " + p for p in problems))
    site_meta.finish(out, config, LANGS, pages, load(os.path.join(SITE, "lang", "en", "meta.json")))
    return {"pages": pages, "extra": extra, "facts": facts, "blob": blob, "head_script": head_script, "config": config}


# --- Checks ---

class Page(HTMLParser):
    """One built page, read back: ids, classes, links, and the structural rules a screen reader depends on."""
    VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}
    BLOCK = {"div", "p", "ul", "ol", "dl", "table", "section", "article", "aside", "header", "footer", "nav", "figure", "figcaption",
             "h1", "h2", "h3", "h4", "h5", "h6", "pre", "form", "fieldset", "details", "dialog", "blockquote", "main", "li", "dt", "dd"}
    TEXT = {"p", "span", "b", "strong", "em", "button", "label", "h1", "h2", "h3", "h4", "h5", "h6", "summary", "dt", "pre", "caption"}

    def __init__(self):
        super().__init__()
        self.ids, self.classes, self.links, self.problems = set(), set(), [], []
        self.lang, self.title, self.refs, self.h1, self.level = None, "", [], 0, 0
        self.vars_used, self.vars_set, self.eager, self.actions, self.labels_for, self.stack, self.text = set(), set(), [], set(), [], [], []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        # Nesting a browser would silently repair (and so change the page under the stylesheet and the scripts):
        # a block inside text-level content, or one control inside another.
        inside = [t for t in self.stack if t in self.TEXT]
        if tag in self.BLOCK and inside:
            self.problems.append("<%s> inside <%s>: a browser closes the <%s> first" % (tag, inside[-1], inside[-1]))
        if tag in ("a", "button", "label", "details") and any(t in ("a", "button", "label") for t in self.stack):
            self.problems.append("<%s> inside another link, button or label" % tag)
        if tag == "li" and (not self.stack or self.stack[-1] not in ("ul", "ol")):
            self.problems.append("<li> outside a list")
        if self.stack and self.stack[-1] in ("ul", "ol") and tag != "li":
            self.problems.append("<%s> directly inside <%s>" % (tag, self.stack[-1]))
        if tag not in self.VOID:
            self.stack.append(tag)
        if "id" in a:
            if a["id"] in self.ids:
                self.problems.append("id %s is used twice" % a["id"])
            self.ids.add(a["id"])
        self.classes.update((a.get("class") or "").split())
        self.vars_used.update(re.findall(r"var\((--[\w-]+)", a.get("style") or ""))
        self.vars_set.update(re.findall(r"(--[\w-]+)\s*:", a.get("style") or ""))
        for attr in ("aria-controls", "aria-labelledby", "aria-describedby", "for", "form"):
            self.refs += [(attr, ref) for ref in (a.get(attr) or "").split()]
        if a.get("data-wk"):
            self.actions.add(a["data-wk"])
        if tag == "html":
            self.lang = a.get("lang")
        if re.fullmatch(r"h[1-6]", tag):
            level = int(tag[1])
            self.h1 += level == 1
            if level > self.level + 1:
                self.problems.append("<%s> follows <h%d>: a heading level is skipped" % (tag, self.level))
            self.level = level
        if tag == "img":
            if a.get("alt") is None:
                self.problems.append("<img src=%s> has no alt" % a.get("src"))
            if not (a.get("width") and a.get("height")):
                self.problems.append("<img src=%s> has no width and height" % a.get("src"))
            if a.get("loading") != "lazy":
                self.eager.append(a.get("src"))
        if tag == "button" and a.get("type") != "button":
            self.problems.append("<button> without type=button")
        if tag == "a" and a.get("href") is None:
            self.problems.append("<a> without href")
        if tag == "a" and a.get("target") == "_blank":
            self.problems.append("<a target=_blank> (%s): links open in the same tab" % a.get("href"))
        if tag in ("input", "select", "textarea") and a.get("type") != "hidden" and not (a.get("id") or a.get("aria-label") or a.get("aria-labelledby")):
            self.problems.append("<%s> has no id for a label and no aria-label" % tag)
        if tag == "dialog" and not (a.get("aria-labelledby") or a.get("aria-label")):
            self.problems.append("<dialog> has no name")
        # The footer says the page loads nothing from other servers. Links may leave; resources may not.
        loads = tag in ("script", "img", "source", "iframe", "video", "audio", "embed", "object", "track") or (
            tag == "link" and not set((a.get("rel") or "").split()) <= {"canonical", "alternate"})
        for attr in ("src", "srcset", "href", "data", "poster"):
            if loads and re.match(r"\s*(https?:)?//", a.get(attr) or ""):
                self.problems.append("<%s %s=%s> loads from another server" % (tag, attr, a[attr]))
        for attr in ("href", "src"):
            if tag in ("a", "link", "img", "script") and a.get(attr):
                self.links.append(a[attr])
        if tag == "img" and a.get("srcset"):  # every size of a picture has to be there, not only the first
            self.links.extend(c.split()[0] for c in a["srcset"].split(",") if c.strip())

    def handle_endtag(self, tag):
        if tag in self.VOID:
            return
        if not self.stack or self.stack[-1] != tag:
            self.problems.append("</%s> closes <%s>" % (tag, self.stack[-1] if self.stack else "nothing"))
            if tag in self.stack:
                while self.stack.pop() != tag:
                    pass
            return
        self.stack.pop()

    def handle_data(self, data):
        if self.stack and self.stack[-1] == "title":
            self.title += data
        elif not (self.stack and self.stack[-1] in ("script", "style", "pre", "code")):
            self.text.append(data)

    def close(self):
        super().close()
        if self.stack:
            self.problems.append("unclosed: %s" % ", ".join(self.stack))
        if self.h1 != 1:
            self.problems.append("%d <h1> elements (one is expected)" % self.h1)
        self.problems += ["%s points at #%s, which is not on the page" % ref for ref in self.refs if ref[1] not in self.ids]


def css_rules(css):
    """(selectors, at-rule preludes, declaration text) of a style sheet, comments removed; nested at-rules are walked."""
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    selectors, at_rules, declarations = [], [], []
    for m in re.finditer(r"([^{};]+)\{([^{}]*)", css):
        prelude = m.group(1).strip()
        if prelude.startswith("@"):
            at_rules.append(prelude)
            if re.match(r"@(property|font-face|page)", prelude):
                declarations.append(m.group(2))
        elif not re.fullmatch(r"(from|to|[\d.]+%)(\s*,\s*(from|to|[\d.]+%))*", prelude):
            selectors.append(prelude)
            declarations.append(m.group(2))
        else:
            declarations.append(m.group(2))
    return css, selectors, at_rules, declarations


def js_names(js):
    """Class and id names a script uses, by the few forms the site's scripts keep to: selector strings given to
    $ / $$ / closest / matches, classList calls, and class="…" / id="…" inside markup strings."""
    sel_cls, sel_ids, made_cls, made_ids = set(), set(), set(), set()
    for m in re.finditer(r"(?:\$\$?|\.closest|\.matches|querySelector(?:All)?)\(\s*(['\"`])(.*?)\1", js):
        bare = re.sub(r"\[[^\]]*\]", "", m.group(2))
        sel_cls.update(re.findall(r"\.(-?[A-Za-z_][\w-]*)", bare))
        sel_ids.update(re.findall(r"#([A-Za-z_][\w-]*)", bare))
    sel_ids.update(re.findall(r"getElementById\(\s*['\"]([\w-]+)['\"]\s*\)", js))  # a whole name; 'faq-' + k is hooks_check's
    for m in re.finditer(r"classList\.(?:add|remove|toggle|contains)\(([^)]*)\)", js):
        made_cls.update(re.findall(r"['\"]([\w-]+)['\"]", m.group(1)))
    for m in re.finditer(r"class=\\?\"([^\"\\]*)", js):
        made_cls.update(t for t in m.group(1).split() if re.fullmatch(r"[\w-]+", t))
    for m in re.finditer(r"\bel\(\s*'\w+'\s*,\s*'([\w -]+)'", js):
        made_cls.update(m.group(1).split())
    for m in re.finditer(r"className\s*=\s*['\"]([^'\"]*)['\"]", js):
        made_cls.update(m.group(1).split())
    made_ids.update(re.findall(r"\bid=\\?\"([\w-]+)", js))
    made_ids.update(re.findall(r"\.id\s*=\s*['\"]([\w-]+)['\"]", js))
    # head.js keeps the registry of scripts the website can keep; "c" is the class a script puts on <html>.
    made_cls.update(re.findall(r"\bc:\s*'(wk-s-[\w-]+)'", js))
    return sel_cls, sel_ids, made_cls, made_ids


def cross_check(out, parsed, built):
    """Every name shared by HTML, CSS and the scripts must exist on both sides. Returns the problems found."""
    problems = []
    home = parsed[os.path.join(out, "index.html")]
    every = list(parsed.values())
    html_cls = set().union(*(p.classes for p in every))
    html_ids = set().union(*(p.ids for p in every))
    css_names = STYLES + tuple(n + ".css" for n in built["extra"] if os.path.isfile(os.path.join(out, n + ".css")))
    css_cls, css_ids, defined, used, keyframes, animations = set(), set(), set(), set(), set(), set()
    for name in css_names:
        text, selectors, at_rules, declarations = css_rules(read(os.path.join(SITE, name) if name in STYLES else os.path.join(out, name)))
        for a, b in ("{}", "()", "[]"):
            if text.count(a) != text.count(b):
                problems.append("%s: %d %s but %d %s" % (name, text.count(a), a, text.count(b), b))
        for sel in selectors:
            bare = re.sub(r"\[[^\]]*\]", "", sel)
            css_cls.update(re.findall(r"\.(-?[A-Za-z_][\w-]*)", bare))
            css_ids.update(re.findall(r"#([A-Za-z_][\w-]*)", bare))
        for rule in at_rules:
            keyframes.update(re.findall(r"@keyframes\s+([\w-]+)", rule))
            defined.update(re.findall(r"@property\s+(--[\w-]+)", rule))
        for block in declarations:
            defined.update(re.findall(r"(?:^|[;\s])(--[\w-]+)\s*:", block))
            used.update(re.findall(r"var\((--[\w-]+)", block))
            for value in re.findall(r"animation(?:-name)?\s*:([^;}]+)", block):
                animations.update(w for w in re.findall(r"[A-Za-z_][\w-]*", value) if w in keyframes or w.startswith("wk-"))
        if re.search(r"gradient\(", text):
            problems.append("%s: a gradient (the design has none)" % name)
        bare_colours = re.sub(r"#(?:fff(?:fff)?|000(?:000)?)\b", "PURE", text, flags=re.I)
        if "PURE" in bare_colours or re.search(r"\b(white|black)\b(?!-)", re.sub(r"[\w-]*(white|black)[\w-]+|[\w-]+(white|black)", "", text)):
            problems.append("%s: pure white or pure black" % name)
        if re.search(r"!important", text) and name == "home.css":
            problems.append("%s: !important" % name)
    scripts = {"head.js": built["head_script"]}
    scripts.update({n: read(os.path.join(SITE, n)) for n in SCRIPTS})
    scripts.update({n + ".js": read(os.path.join(out, n + ".js")) for n in built["extra"] if os.path.isfile(os.path.join(out, n + ".js"))})
    js_sel_cls, js_cls, js_ids = set(), set(), set()
    for name, js in scripts.items():
        sel_cls, sel_ids, made_cls, made_ids = js_names(js)
        js_sel_cls |= sel_cls
        js_cls |= made_cls
        js_ids |= made_ids
        defined.update(re.findall(r"setProperty\(\s*['\"](--[\w-]+)", js))
        used.update(re.findall(r"var\((--[\w-]+)", js))
        pages_with = every if name in ("head.js", "site.js") else [home] if name == "home.js" else [parsed[os.path.join(out, name[:-3], "index.html")]]
        for p in pages_with:
            for i in sorted(sel_ids - p.ids - made_ids):
                problems.append("%s looks for #%s, which is not on %s" % (name, i, "every page" if len(pages_with) > 1 else "its page"))
        for c in sorted(sel_cls - html_cls - js_cls - made_cls):
            problems.append("%s looks for .%s, which no page and no script has" % (name, c))
    for p in every:
        used |= p.vars_used
        defined |= p.vars_set
    for c in sorted(html_cls - css_cls - js_sel_cls - HOOKS):
        problems.append("class %s is in the HTML but has no CSS rule and no script looks for it" % c)
    for c in sorted(js_cls - css_cls - HOOKS):
        problems.append("class %s is set by a script but has no CSS rule" % c)
    for c in sorted(css_cls - html_cls - js_cls - OPTIONAL):
        problems.append("CSS has a rule for .%s, which no page and no script uses" % c)
    for i in sorted(css_ids - html_ids - js_ids):
        problems.append("CSS has a rule for #%s, which is on no page" % i)
    for v in sorted(used - defined):
        problems.append("var(%s) is used but never defined" % v)
    for v in sorted(defined - used):
        problems.append("%s is defined but never used" % v)
    for k in sorted(animations - keyframes):
        problems.append("animation %s has no @keyframes" % k)
    for k in sorted(keyframes - animations):
        problems.append("@keyframes %s is never used" % k)
    handled = set(re.findall(r"^\s*'([\w-]+)':", re.search(r"ACT\s*=\s*\{(.*?)\n\s*\};", scripts["site.js"], re.S).group(1), re.M))
    for action in sorted(set().union(*(p.actions for p in every)) - handled):
        problems.append('data-wk="%s" is in the HTML but site.js has no such action' % action)
    print("cross-check: %d classes and %d ids in HTML, %d classes in CSS, %d names in scripts, %d custom properties, %d keyframes" % (
        len(html_cls), len(html_ids), len(css_cls), len(js_cls | js_sel_cls | js_ids), len(defined), len(keyframes)))
    return problems


def hooks_check(out, parsed, built):
    """What the names above do not cover: the hooks one file leaves for another by an attribute, an event, a
    function of window.WK, a string key or a file path. The bar (layout.html, head.js, site.js, meta.json) and
    the pages (home.html, home.js, a page's own page.html and page.js, the other string files) are written
    apart, and each of these is a place where one of them can change a name the other still uses.
    Returns the problems found."""
    problems = []
    strip = lambda js: re.sub(r"/\*.*?\*/|(?<![:'\"\\])//[^\n]*", "", js, flags=re.S)
    scripts = {"head.js": strip(built["head_script"])}
    scripts.update({n: strip(read(os.path.join(SITE, n))) for n in SCRIPTS})
    scripts.update({n + ".js": strip(read(os.path.join(out, n + ".js"))) for n in built["extra"] if os.path.isfile(os.path.join(out, n + ".js"))})
    pages = {os.path.relpath(path, out).replace(os.sep, "/"): re.sub(r"<script\b.*?</script>", "", read(path), flags=re.S) for path in parsed}
    attrs = {rel: set(re.findall(r"\s(data-[a-z][\w-]*)(?=[\s=>/])", " ".join(re.findall(r"<[a-zA-Z][^<>]*>", text)))) for rel, text in pages.items()}
    homes = ["/".join(x for x in (directory(lang, "home"), "index.html") if x) for lang in LANGS]

    # 1. data- attributes. A script that reads one needs a page that has it (its own page, for a page's own
    #    script) or a script that sets it; an attribute in the HTML needs a script or a style sheet that reads it.
    css = "".join(read(os.path.join(SITE, n)) for n in STYLES) + "".join(read(os.path.join(out, n + ".css")) for n in built["extra"] if os.path.isfile(os.path.join(out, n + ".css")))
    css_reads = set(re.findall(r"\[(data-[a-z][\w-]*)", css))
    kebab = lambda name: "data-" + re.sub(r"[A-Z]", lambda m: "-" + m.group(0).lower(), name)
    js_reads, js_sets, js_stems = {}, set(), set()
    for name, js in scripts.items():
        js_reads[name] = set(re.findall(r"data-[a-z][\w-]*", js)) | {kebab(n) for n in re.findall(r"\bdataset\.([A-Za-z]\w*)", js)}
        js_stems |= set(re.findall(r"['\"](data-[a-z][\w-]*)['\"]\s*\+", js))  # 'data-row' + n reads data-row0, data-row1, …
        js_sets |= set(re.findall(r"setAttribute\(\s*['\"](data-[a-z][\w-]*)", js)) | {kebab(n) for n in re.findall(r"\bdataset\.([A-Za-z]\w*)\s*=[^=]", js)}
    for name, reads in sorted(js_reads.items()):
        own = homes if name == "home.js" else [rel for rel in attrs if rel.endswith(name[:-3] + "/index.html")] if name not in ("head.js", "site.js") else list(attrs)
        on_pages = set().union(*(attrs[rel] for rel in own if rel in attrs)) if own else set()
        for a in sorted(reads - on_pages - js_sets):
            if not any(b.startswith(a) for b in on_pages if a in js_stems):
                problems.append("%s reads %s, which is on %s" % (name, a, "no page" if name in ("head.js", "site.js") else "no element of its page"))
    all_reads = set().union(*js_reads.values()) | css_reads
    for a in sorted(set().union(*attrs.values()) - all_reads - FOR_OTHERS):
        if not any(a.startswith(stem) for stem in js_stems):
            problems.append("%s is in the HTML but no script and no style sheet reads it" % a)

    # 2. Events of this website (wk:…): one a script waits for must be one a script sends.
    sent = set(re.findall(r"\bemit\(\s*'(wk:[\w-]+)'|CustomEvent\(\s*'(wk:[\w-]+)'", "\n".join(scripts.values())))
    sent = {a or b for a, b in sent}
    for name, js in sorted(scripts.items()):
        for event in sorted(set(re.findall(r"addEventListener\(\s*'(wk:[\w-]+)'", js)) - sent):
            problems.append("%s waits for the event %s, which no script sends" % (name, event))

    # 3. window.WK: what a script calls or reads there must be put there by a script.
    given = set(re.findall(r"\bW\.(\w+)\s*=[^=]", "\n".join(scripts.values())))
    m = re.search(r"window\.WK\s*=\s*\{(.*?)\}\s*\};", scripts["head.js"], re.S)
    given |= set(re.findall(r"(?:^|[{,])\s*(\w+)\s*:", re.sub(r"\{[^{}]*\}", "", m.group(1)))) if m else set()
    for name, js in sorted(scripts.items()):
        for part in sorted(set(re.findall(r"\bW\.(\w+)\b(?!\s*=[^=])", js)) - given):
            problems.append("%s uses WK.%s, which no script defines" % (name, part))

    # 4. Strings of the bar, per language: every T.… that site.js names must be in that language's meta.json
    #    ("agent"), the header's links must be sections of the home page in the page's own order, and the
    #    questions the bar can point to must be the questions on the page.
    for lang, rel in zip(LANGS, homes):
        full = read(os.path.join(out, rel))
        block = re.search(r'<script type="application/json" id="wk-i18n">(.*?)</script>', full, re.S)
        agent = json.loads(block.group(1)) if block else {}
        for path in sorted(set(re.findall(r"\bT((?:\.[A-Za-z_]\w*)+)", scripts["site.js"]))):
            node = agent
            for part in path[1:].split("."):
                if isinstance(node, str):  # T.a.x.replace(…): a method of the string
                    break
                if not isinstance(node, dict) or part not in node:
                    problems.append("site.js uses the string T%s, which %s/meta.json (agent) does not have" % (path, lang))
                    break
                node = node[part]
        sections = re.findall(r"<section\b[^>]*\bid=\"([\w-]+)\"", pages[rel])
        nav = [anchor for anchor, _ in load(os.path.join(SITE, "lang", lang, "meta.json"))["nav"]]
        if [a for a in sections if a in nav] != nav:
            problems.append("%s/meta.json: the header's links (%s) are not sections of the home page in its order (%s)" % (lang, ", ".join(nav), ", ".join(sections)))
        asked = sorted((agent.get("kw") or {}).get("faq") or {})
        there = sorted(re.findall(r"<details\b[^>]*\bid=\"faq-([\w-]+)\"", pages[rel]))
        if asked != there:
            problems.append("%s: the questions the bar can open (meta.json agent.kw.faq: %s) are not the questions of the page (#faq-…: %s)" % (lang, ", ".join(asked), ", ".join(there)))

    # 5. Files under assets/: one that no page, style sheet or script names is not shipped.
    text = "\n".join(pages.values()) + css + "\n".join(scripts.values())
    for dirpath, _, names in os.walk(os.path.join(out, "assets")):
        for n in sorted(names):
            rel = os.path.relpath(os.path.join(dirpath, n), os.path.join(out, "assets")).replace(os.sep, "/")
            if "assets/" + rel not in text:
                problems.append("assets/%s is shipped but no page, style sheet or script uses it" % rel)
    # 6. The panel beside the page: site.js says from which window width, styles.css how wide the panel is, and
    #    the pages' style sheets from which width of the page their widest layout holds. The first has to leave
    #    room for the third, or a page drops to its narrow layout the moment the panel opens.
    wide = re.search(r"media\('\(min-width: ([\d.]+)em\)'\)", scripts["site.js"])
    side = re.search(r"html\.wk-side\s*\{[^}]*--side:\s*([\d.]+)rem", css)
    layouts = [float(x) for x in re.findall(r"@container page \(min-width: ([\d.]+)rem\)", css)]
    if not (wide and side and layouts):
        problems.append("the side panel's breakpoint (site.js), its width (--side in styles.css) or the pages' container queries were not found")
    elif float(wide.group(1)) - float(side.group(1)) < max(layouts):
        problems.append("site.js puts the panel beside the page from %sem, which leaves %grem for the page; the widest layout of the pages starts at %grem" % (
            wide.group(1), float(wide.group(1)) - float(side.group(1)), max(layouts)))
    # 7. Container queries: a style sheet that asks about a named container needs that name to be given, or every
    #    one of its rules silently never applies and the page stays in its narrow layout.
    named = set(re.findall(r"container(?:-name)?\s*:\s*([A-Za-z_][\w-]*)", css))
    for name in sorted(set(re.findall(r"@container\s+([A-Za-z_][\w-]*)\s*\(", css)) - named):
        problems.append("a style sheet asks about the container “%s”, which no rule names" % name)
    print("hooks: %d data- attributes, %d events, %d parts of WK, %d string paths of the bar, checked on both sides" % (
        len(set().union(*attrs.values())), len(sent), len(given), len(set(re.findall(r"\bT((?:\.[A-Za-z_]\w*)+)", scripts["site.js"])))))
    return problems


# Nobody signs this website. No generator or author tag, no line that says who or what produced the site, and
# no commit-style trailer, in what ships or in the files it is built from. (The app's own terms may say that
# an answer comes from "the AI provider you choose"; that is about the app, and is not what this looks for.)
SIGNED = re.compile(
    rb'<meta\s+name="(generator|author)"'
    rb"|co-" rb"authored-by"
    rb"|\b(this|the)\s+(web)?(site|page)s?\s+(was|were|is|are)\s+(made|built|generated|written|designed|created|authored)\s+(by|with)\b"
    rb"|\b(made|built|generated|written|designed|created|authored|powered)\s+(by|with)\s+(an?\s+|the\s+)?(AI|LLM|language\s+model|assistant|chatbot)\b(?!\s+provider)",
    re.I)


VOICE = (
    (r"[!\uff01]", "an exclamation mark"),
    (r"(?i)\b(the first|the only|fastest|best-in-class|revolutionary|seamless(ly)?|effortless(ly)?|magic(al)?|supercharge\w*|unlock\w*)\b", "a claim or filler word"),
    (r"\breleases\b", "the word “releases”"),
    (r"(?i)on-device AI", "“on-device AI”"),
    (r"\bagent\b", "“agent” without its capital A"),
    (r"App Store badge|Download on the App Store", "an App Store badge"),
    (r"(?i)\bdownload", "“download” (the beta is installed through TestFlight)"),
    # Absolutes the copy edit took out, each wider than the document it rested on (the list with sources is in
    # the claims ledger, section 2). They stay out.
    (r"(?i)anything sensitive", "“anything sensitive” (README.md names four things the Agent asks before)"),
    (r"(?i)nowhere but", "“nowhere but” (PRIVACY.md lists more than one place data goes)"),
    (r"(?i)nothing is kept", "“nothing is kept” (conversations and history are stored; say what is kept only with approval)"),
    (r"(?i)nothing to sign up for", "“nothing to sign up for” (say: no WukongMind account)"),
    (r"(?i)the same agent", "“the same Agent” (the Chrome extension is a separate codebase)"),
    (r"(?i)the one signal", "“the one signal” (no document says what the project can count)"),
    (r"(?i)acts (only )?where you can see", "“acts where you can see it” (saved scripts and requests run without a screen)"),
    (r"(?i)\b(App Store|Chrome Web Store)\b[^.]{0,40}\byet\b|\byet\b[^.]{0,40}\b(App Store|Chrome Web Store)\b", "“yet” beside a store name (a promise no document makes; say “at this time”)"),
)
# The words of the pinned sentences (data.json "pins"), which the voice rules leave as their source wrote them.
EXEMPT = []


def check_voice(lang, node, path=""):
    problems = []
    if isinstance(node, dict):
        for k, v in node.items():
            if not (k.startswith("_") or k in ("kw", "html_lang")):
                problems += check_voice(lang, v, path + "." + k)
    elif isinstance(node, list):
        for i, v in enumerate(node):
            problems += check_voice(lang, v, "%s[%d]" % (path, i))
    elif isinstance(node, str):
        text = norm(re.sub(r"<[^>]+>", "", node))
        for words in EXEMPT:
            text = text.replace(words, " ")
        for pattern, what in VOICE:
            if re.search(pattern, text):
                problems.append("%s%s: %s in %r" % (lang, path, what, text[:60]))
    return problems


# A language written in one Chinese script, with the code page that holds the other script's own forms and the code
# page of its own: a character the first can encode and the second cannot is a form of the other script.
OTHER_SCRIPT = {"zh-Hans": ("cp950", "gb2312", "Traditional"), "zh-Hant": ("gb2312", "cp950", "Simplified")}


def encodes(char, codec):
    try:
        char.encode(codec)
        return True
    except UnicodeEncodeError:
        return False


def check_script(lang, name, node, path=""):
    """A Chinese language's strings are in its own script: none of the other script's own forms (text pasted from the
    other language's file shows up here). The request patterns hold both scripts on purpose and are left out. This
    finds characters only; a word spelt with characters both scripts share is not found."""
    problems = []
    if isinstance(node, dict):
        for k, v in node.items():
            if not (k.startswith("_") or k == "kw"):
                problems += check_script(lang, name, v, path + "." + k)
    elif isinstance(node, list):
        for i, v in enumerate(node):
            problems += check_script(lang, name, v, "%s[%d]" % (path, i))
    elif isinstance(node, str) and lang in OTHER_SCRIPT:
        other, own, script = OTHER_SCRIPT[lang]
        found = sorted({c for c in node if "\u4e00" <= c <= "\u9fff" and encodes(c, other) and not encodes(c, own)})
        if found:
            problems.append("%s/%s%s: %s (%s characters) in a %s string: %r" % (lang, name, path, " ".join(found), script, lang, node[:60]))
    return problems


def check_language_links(out, config):
    """Every page names itself in every language. Its <link rel="alternate" hreflang> set and the links of its
    language lists (the <a> elements that carry hreflang) must lead to this same page in each language, worked out
    here from where the page is and not from what the build meant to write. The not-found page is served at any
    address, so its language links go to each language's home, from the root."""
    problems, pages = [], 0
    codes = {lang: load(os.path.join(SITE, "lang", lang, "meta.json"))["html_lang"] for lang in LANGS}
    for dirpath, _, files in sorted(os.walk(out)):
        for name in sorted(files):
            if not name.endswith(".html"):
                continue
            path = os.path.join(dirpath, name)
            rel, text = os.path.relpath(path, out).replace(os.sep, "/"), read(path)
            parts = rel.split("/")
            folder = parts[0] if parts[0] in LANGS[1:] else ""
            inner = "/".join(parts[1 if folder else 0:-1])
            lost = rel == site_meta.NOT_FOUND
            if not lost and name != "index.html":
                continue
            pages += 1
            want = {codes[lang]: "/".join(x for x in ("" if lang == LANGS[0] else lang, "" if lost else inner) if x) for lang in LANGS}
            if not lost:
                expected = {code: config["base_url"] + (d + "/" if d else "") for code, d in want.items()}
                expected["x-default"] = expected[codes[LANGS[0]]]
                got = dict(re.findall(r'<link rel="alternate" hreflang="([^"]+)" href="([^"]+)">', text))
                if got != expected:
                    problems.append("%s: its hreflang links are not this page in each language: %s, expected %s" % (
                        rel, json.dumps(got, sort_keys=True), json.dumps(expected, sort_keys=True)))
            seen = set()
            for tag in re.findall(r"<a\b[^>]*\bhreflang=\"[^>]*>", text):
                a = dict(re.findall(r'([\w-]+)="([^"]*)"', tag))
                code, target = a["hreflang"], html.unescape(a.get("href", ""))
                seen.add(code)
                dest = site_meta.rooted(out, config, target) or os.path.normpath(os.path.join(dirpath, target))
                if code not in want:
                    problems.append("%s: a language link to %s, which is not a language of this website" % (rel, code))
                elif os.path.normpath(dest) != os.path.normpath(os.path.join(out, want[code])) or bool(site_meta.rooted(out, config, target)) != lost:
                    problems.append("%s: the language link for %s goes to %s, not to this page in that language (%s)" % (
                        rel, code, target, (want[code] + "/") if want[code] else "the home page"))
                if a.get("lang") != code:
                    problems.append("%s: the language link for %s does not mark its label with lang=\"%s\"" % (rel, code, code))
                if ("aria-current" in a) != (not lost and code == codes[folder or LANGS[0]]):
                    problems.append("%s: the language link for %s is %s as the current page" % (rel, code, "marked" if "aria-current" in a else "not marked"))
            if len(LANGS) > 1 and seen != set(want):
                problems.append("%s: language links for %s; the languages are %s" % (rel, ", ".join(sorted(seen)) or "none", ", ".join(sorted(want))))
    print("language links: on %d pages the hreflang links and the language lists lead to the same page in %s" % (pages, ", ".join(LANGS)))
    return problems


def check(out, built):
    parsed, problems, sizes = {}, [], {"html": {}, "css": 0, "js": len(built["head_script"].encode()), "fold": {}}
    blob = built["blob"]
    pins = load(os.path.join(SITE, "data.json")).get("pins", [])
    EXEMPT[:] = sorted({form for pin in pins for form in pin_forms(pin)}, key=len, reverse=True)
    tools, agents = load(os.path.join(SITE, "data.json"))["tools"], {}
    for lang in LANGS:
        agents[lang] = load(os.path.join(SITE, "lang", lang, "meta.json"))["agent"]
        wrong, compared = check_app_labels(lang, tools, agents[lang], agents[LANGS[0]], app_strings(lang))
        problems += wrong
        print("app labels: %s: %d of %d step labels (agent.tool, agent.doing) are the app's own %s strings in %s, character for character" % (
            lang, compared, 2 * len(tools), lang, CATALOGUE))
    # The request patterns are one set of words for every language (English, Simplified and Traditional words in the same
    # patterns), so that a sentence typed in any of them is read alike on every page. A language's copy may not drift.
    for lang in LANGS[1:]:
        problems += kw_differences(lang, agents[LANGS[0]].get("kw"), agents[lang].get("kw"))
    print("patterns: agent.kw and agent.kw.faq (%d patterns) are the same, character for character, in %s" % (
        sum(len(v) if isinstance(v, dict) else 1 for v in agents[LANGS[0]]["kw"].values()), ", ".join(LANGS)))
    for lang in LANGS:
        for name in sorted(os.listdir(os.path.join(SITE, "lang", lang))):
            if name.endswith(".json"):
                problems += check_voice("%s/%s" % (lang, name), load(os.path.join(SITE, "lang", lang, name)))
                problems += check_script(lang, name, load(os.path.join(SITE, "lang", lang, name)))
            elif name.endswith(".html"):
                problems += check_voice("%s/%s" % (lang, name), read(os.path.join(SITE, "lang", lang, name)))
                problems += check_script(lang, name, read(os.path.join(SITE, "lang", lang, name)))
        if lang in OTHER_SCRIPT:
            print("script: %s: no %s-only character in site/lang/%s (the request patterns aside)" % (lang, OTHER_SCRIPT[lang][2], lang))
    for top in (SITE, os.path.dirname(os.path.abspath(__file__))):
        for dirpath, _, files in os.walk(top):
            for name in sorted(files):
                if name.endswith((".html", ".css", ".js", ".json", ".py", ".svg", ".md")):
                    with open(os.path.join(dirpath, name), "rb") as f:
                        m = SIGNED.search(f.read())
                    if m:
                        problems.append("%s: “%s” reads as a signature; this website is not signed by a tool" % (os.path.relpath(os.path.join(dirpath, name), ROOT), m.group(0).decode()))
    for dirpath, _, files in os.walk(out):
        for name in sorted(files):
            path = os.path.join(dirpath, name)
            rel, size = os.path.relpath(path, out), os.path.getsize(path)
            with open(path, "rb") as f:
                raw = f.read()
            if name.endswith((".html", ".css", ".js", ".svg")) and SIGNED.search(raw):
                problems.append("%s: “%s” reads as a signature; this website is not signed by a tool" % (rel, SIGNED.search(raw).group(0).decode()))
            file_limit = PAGE_BUDGET.get(page_of(rel), BUDGET["file"])[1]
            if size > file_limit:
                problems.append("%s is %d bytes (limit %d)" % (rel, size, file_limit))
            if name.endswith(".css") and re.search(rb"@import|url\(\s*[\"']?\s*(https?:)?//", raw):
                problems.append("%s: a stylesheet that loads from another server" % rel)
            if name.endswith((".js", ".html")):
                m = re.search(rb"\b(fetch\s*\(|XMLHttpRequest|sendBeacon|document\.cookie|WebSocket|EventSource|importScripts|new\s+Image)", raw)
                if m:
                    problems.append("%s: “%s”: the page says it sends nothing and sets no cookies" % (rel, m.group(1).decode()))
            if re.search(rb"c2pa|<metadata|jumb", raw, re.I):
                problems.append("%s carries a provenance or metadata block (c2pa / <metadata>)" % rel)
            if name.endswith(".css"):
                sizes["css"] += size
            if name.endswith(".js"):
                sizes["js"] += size
            if name.endswith(".html"):
                text = raw.decode("utf-8")
                p = Page()
                p.feed(text)
                p.close()
                parsed[path] = p
                sizes["html"][rel] = size
                sizes["fold"][rel] = sum(os.path.getsize(os.path.normpath(os.path.join(dirpath, s))) for s in p.eager if not re.match(r"https?:", s) and os.path.isfile(os.path.normpath(os.path.join(dirpath, s))))
                if not p.lang:
                    problems.append("%s: <html> has no lang" % rel)
                if not p.title.strip():
                    problems.append("%s: empty <title>" % rel)
                if "{{" in text or "_TBD" in text or "<!--if:" in text or "<!--each:" in text:
                    problems.append("%s: leaked placeholder text" % rel)
                if re.search(r"<script(?![^>]*\bsrc=)(?![^>]*application/json)[^>]*>", text) and text.count("<script>") != 1:
                    problems.append("%s: an inline script other than the one in <head>" % rel)
                if re.search(r"\son\w+=\"", text):
                    problems.append("%s: an inline event handler" % rel)
                for tag in re.findall(r'<[a-z][^>]*\bclass="(?:[^"]* )?note(?: [^"]*)?"[^>]*>', text):
                    if ' id="wk-note"' not in tag:
                        problems.append("%s: %s has the class of the bar's bubble (.note), which is styled for #wk-note alone; a note in the text is .doc-note" % (rel, tag[:80]))
                body_text = " ".join(p.text)
                if "!" in body_text and rel == "index.html":
                    problems.append("%s: an exclamation mark in the page text" % rel)
                problems += ["%s: %s" % (rel, x) for x in p.problems]
                block = re.search(r'<script type="application/json" id="wk-i18n">(.*?)</script>', text, re.S)
                top = rel.split(os.sep)[0]
                source = agents[top if top in LANGS[1:] else LANGS[0]]["kw"]
                want = source if re.search(r'\bid="faq-', text) else dict(source, faq={})
                if not block or json.loads(block.group(1)).get("kw") != want:
                    problems.append("%s: the request patterns in the page are not those of meta.json (all of agent.kw; agent.kw.faq exactly when the page has the Questions)" % rel)
    internal = external = repo_links = 0
    for path, p in parsed.items():
        rel = os.path.relpath(path, out)
        for url in p.links:
            if re.match(r"(https?:|mailto:)", url):
                if "//" in re.sub(r"^https?://", "", url):
                    problems.append("%s: malformed URL (double slash) %s" % (rel, url))
                if url.startswith(blob):  # a file of this repository: it must exist, and so must the heading it names
                    repo_links += 1
                    target, _, fragment = url[len(blob):].partition("#")
                    full = os.path.join(ROOT, target)
                    if not os.path.exists(full):
                        problems.append("%s: %s is not in the repository" % (rel, target))
                    elif fragment and target.endswith(".md"):
                        anchors = {re.sub(r"[^\w\- ]", "", h.lower()).replace(" ", "-") for h in re.findall(r"^#+ +(.+?)\s*$", read(full), re.M)}
                        if fragment not in anchors:
                            problems.append("%s: %s has no heading #%s" % (rel, target, fragment))
                external += 1
                continue
            internal += 1
            target, _, fragment = url.partition("#")
            target = target.split("?")[0]
            dest = (site_meta.rooted(out, built["config"], target) or os.path.normpath(os.path.join(os.path.dirname(path), target))) if target else path
            if os.path.isdir(dest):
                dest = os.path.join(dest, "index.html")
            if not os.path.isfile(dest):
                problems.append("%s: broken link %s" % (rel, url))
            elif fragment and dest in parsed and fragment not in parsed[dest].ids:
                problems.append("%s: missing anchor %s" % (rel, url))
    english = {os.path.relpath(path, out): visible_text(read(path)) for path in parsed if os.path.relpath(path, out).split(os.sep)[0] not in LANGS[1:]}
    problems += check_pins(pins, english)
    print("pins: %d sentences held word for word against %d source files, on %d English pages" % (len(pins), len({p["src"] for p in pins}), len(english)))
    for lang in LANGS[1:]:
        local = load(os.path.join(SITE, "data.json")).get("local_pins", {}).get(lang, [])
        for pin in local:
            source = os.path.join(ROOT, pin["src"])
            if not os.path.isfile(source) or norm(pin["text"]) not in norm(read(source)):
                problems.append("local pin %s (%s): %s no longer says, word for word, %r" % (pin["id"], lang, pin["src"], pin["text"]))
            for rel in pin["must"]:
                page = os.path.join(out, lang, rel)
                if page not in parsed:
                    problems.append("local pin %s: %s/%s, which has to carry it, was not built" % (pin["id"], lang, rel))
                elif norm(pin["text"]) not in visible_text(read(page)):
                    problems.append("%s/%s: the pinned sentence %s (%s) is missing: %r" % (lang, rel, pin["id"], pin["src"], pin["text"]))
        problems += near_copies(local, {os.path.relpath(path, out): visible_text(read(path)) for path in sorted(parsed)
                                        if os.path.relpath(path, out).split(os.sep)[0] == lang})
        print("local pins: %s: %d sentences held word for word against %d source files in that language" % (lang, len(local), len({p["src"] for p in local})))
    print("pages: %d built, %d internal links, %d external links (not fetched), %d of them files of this repository (checked on disk)" % (len(parsed), internal, external, repo_links))
    problems += check_language_links(out, built["config"])
    problems += cross_check(out, parsed, built)
    problems += hooks_check(out, parsed, built)
    problems += site_meta.check(out, built["config"], LANGS, built["pages"], built["head_script"])
    rows, contrast_problems = contrast.table(read(os.path.join(SITE, "styles.css")), (read(os.path.join(SITE, "home.css")),))
    problems += contrast_problems
    print("contrast: %d colour pairs in light, dark and the ink panel; lowest text %.2f, lowest graphic %.2f" % (
        len(rows), min(r[4] for r in rows if r[3] == "text"), min(r[4] for r in rows if r[3] == "graphic")))
    node = shutil.which("node")
    for name in sorted(n for n in os.listdir(out) if n.endswith(".js")) if node else []:
        result = subprocess.run([node, "--check", os.path.join(out, name)], capture_output=True, text=True)
        if result.returncode:
            problems.append("%s: node --check: %s" % (name, result.stderr.strip().split("\n")[-1]))
    if not node and built.get("strict"):
        problems.append("node is not installed; in CI the scripts must be syntax-checked and their tests run")
    elif not node:
        print("note: node is not installed; the scripts were not syntax-checked")

    warnings = list(APP_WORDS_MISSING)
    print("byte budget (uncompressed)                  bytes     aim    limit")

    def row(label, size, kind):
        aim, limit = PAGE_BUDGET.get(page_of(label), BUDGET[kind]) if kind == "html" else BUDGET[kind]
        mark = "FAIL" if size > limit else "over aim" if size > aim else "ok"
        print("  %-38s %8d %7d %8d  %s" % (label, size, aim, limit, mark))
        if size > limit:
            problems.append("%s is %d bytes (limit %d)" % (label, size, limit))
        elif size > aim:
            warnings.append("%s is %d bytes (aim %d)" % (label, size, aim))

    for rel, size in sorted(sizes["html"].items()):
        row(rel, size, "html")
    row("all CSS", sizes["css"], "css")
    row("all JS (files and the inline script)", sizes["js"], "js")
    for rel, size in sorted(sizes["fold"].items()):
        if size:
            row("pictures not lazy-loaded, " + rel, size, "fold")
    for w in warnings:
        print("  warning:", w)
    print("check: %d problems, %d warnings" % (len(problems), len(warnings)))
    for x in problems:
        print("  FAIL", x)
    return not problems


def main():
    out = os.path.join(ROOT, "_site")
    if "--out" in sys.argv:
        out = os.path.abspath(sys.argv[sys.argv.index("--out") + 1])
    # In CI (GitHub Actions sets CI=true) or with --require-tests, a build whose tests did not run is a failed build.
    strict = "--require-tests" in sys.argv or os.environ.get("CI") == "true"
    built = build(out)
    built["strict"] = strict
    print("built %s: %d languages × %d pages (%s)" % (out, len(LANGS), len(built["pages"]), ", ".join(built["pages"])))
    print("facts: " + ", ".join("%s=%s" % kv for kv in sorted(built["facts"].items())))
    if not check(out, built):
        return 1
    if "--no-tests" in sys.argv:
        if strict:
            print("--no-tests is for a local build; in CI, or with --require-tests, the tests must run")
        return 1 if strict else 0
    return 0 if behaviour(out, strict) else 1


def behaviour(out, strict=False):
    """What the scripts do, pressed and typed through against a stand-in DOM by domtest.js, once per language.
    Needs Node, which the check of the scripts' syntax already uses; without it this is skipped with a note,
    unless strict (CI), where a build that could not run its tests fails."""
    ok = True
    for lang in LANGS:
        page = os.path.join(out, directory(lang, "home"), "index.html")
        try:
            done = subprocess.run(["node", os.path.join(HERE, "domtest.js"), page], capture_output=True, text=True, timeout=300)
        except (OSError, subprocess.TimeoutExpired) as e:
            print("domtest (%s): not run: %s" % (lang, e))
            return not strict and not isinstance(e, subprocess.TimeoutExpired)
        print("\n".join(line for line in (done.stdout + done.stderr).splitlines() if line.strip() and not line.startswith("  pass")))
        ok = ok and done.returncode == 0
    return ok


if __name__ == "__main__":
    sys.exit(main())
