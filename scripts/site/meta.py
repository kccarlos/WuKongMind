"""What the website needs around its pages: link-preview tags, the Content-Security-Policy, structured data,
sitemap.xml, 404.html, the preview picture and the small icon; and the checks that hold them true.

build.py calls three functions and nothing else of this file:
    head(...)    once per page, before the layout is filled: sets {{csp}} and {{meta_head}}
    finish(...)  once, after every page is written: the files that are not pages
    check(...)   from check(): problems, as a list of sentences

Rules this file keeps:
  - Everything is made from files of this repository. Nothing is fetched and nothing new is installed.
  - Structured data states only what a file of the repository decides: the version and the oldest iOS from the
    Xcode project, the licence from LICENSE, the copyright line from NOTICE. No rating, no price, no person.
  - The policy lists the inline head script by its SHA-256 and allows no inline style at all, so a page that
    gains an inline script, an inline style or a request to another host stops working in the browser too, not
    only in the build. (What the demo keeps, "Larger text" and "No distractions", is a class on <html> whose rule
    is in styles.css; see head.js.)
  - The link-preview picture is one file, site/assets/social-preview.jpg, written by scripts/site/shots.py from
    docs/brand/social-preview.png. The build copies site/assets as it is; this file only names the picture and
    checks that it is there, that it is the size the tags say, and that its address is absolute.

By hand, once (needs Pillow, like shots.py):  python3 -I scripts/site/meta.py --icon
makes site/assets/icon-32.png from icon-180.png, for browsers that do not draw an SVG favicon.
"""
import base64
import hashlib
import html
import json
import os
import re
import struct
from urllib.parse import urljoin, urlsplit

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
SITE = os.path.join(ROOT, "site")

# The picture a link preview shows: (path under site/ and on the website, media type, width, height).
# scripts/site/shots.py writes it; it is under build.py's per-file limit like every other file.
PREVIEW = ("assets/social-preview.jpg", "image/jpeg", 1280, 640)
# What a script would need to add style text to a page. The policy allows none, so the build refuses them.
ADDS_STYLE = re.compile(r"createElement\(\s*['\"]style['\"]\s*\)|setAttribute\(\s*['\"]style['\"]|\.cssText\b|insertRule\(|adoptedStyleSheets|\.innerHTML\b|insertAdjacentHTML")
# The languages the website is addressed in, with the folder of each (English at the root).
ADDRESS_LANGS = ("", "zh-Hans/", "zh-Hant/")
# The pages the app, the store listing and the READMEs link to in every language.
ADDRESS_PAGES = ("", "privacy/", "support/", "terms/")
# ON since site/lang has all three languages and build.py LANGS lists them. The build fails unless every address
# below base_url that the repository points to exists in the built website:
#     {"", "zh-Hans/", "zh-Hant/"} × {"", "privacy/", "support/", "terms/"}   (12 addresses)
# and unless every other address under base_url found in the files of LINKING is one of them or another built page.
# check() prints the addresses it looked for. Turning this off, or taking a language out of build.py LANGS, brings
# back the broken links the review called a Blocker.
REQUIRE_LINKED_ADDRESSES = True
# Where the repository points at the website.
LINKING = ("README.md", "README.zh-Hans.md", "README.zh-Hant.md", "PRIVACY.md", "TERMS.md", "SECURITY.md", "appstore", "Extension",
           "WukongMind/AppModel+Onboarding.swift", "WukongMindTests/AIDataConsentTests.swift")
NOT_FOUND = "404.html"
# og:locale wants language_TERRITORY; these are the values the preview services know for the site's languages.
OG_LOCALE = {"en": "en_US", "zh-Hans": "zh_CN", "zh-Hant": "zh_TW"}


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


def sha256(text):
    return "'sha256-%s'" % base64.b64encode(hashlib.sha256(text.encode("utf-8")).digest()).decode()


def policy(head_script):
    """One policy for every page. A <meta> cannot carry frame-ancestors, report-uri or sandbox, so they are absent."""
    return "; ".join([
        "default-src 'none'",
        "script-src 'self' " + sha256(head_script),
        "style-src 'self'",
        "img-src 'self'",
        "base-uri 'none'",
        "form-action 'none'",
    ])


def site_root(config):
    """/WuKongMind/ for https://kccarlos.github.io/WuKongMind/."""
    return urlsplit(config["base_url"]).path


def copyright_line():
    m = re.search(r"^Copyright \d{4} .+$", read(os.path.join(ROOT, "NOTICE")), re.M)
    if not m:
        raise SystemExit("meta: NOTICE has no line “Copyright <year> <holder>”; the structured data quotes it")
    return m.group(0).strip()


def structured(config, facts, description, has_tf):
    """schema.org SoftwareApplication for the home page. Every value is read from the repository; a value that
    cannot be read is left out, never guessed."""
    data = {
        "@context": "https://schema.org",
        "@type": "SoftwareApplication",
        "name": "WukongMind",
        "description": description,
        "url": config["base_url"],
        "applicationCategory": "BrowserApplication",
        "isAccessibleForFree": True,
        "sameAs": config["repo_url"],
        "copyrightNotice": copyright_line(),
    }
    if "min_os" in facts:
        data["operatingSystem"] = "iOS %s or later" % facts["min_os"]
    if "version" in facts:
        data["softwareVersion"] = facts["version"]
    if facts.get("license") == "Apache-2.0":
        data["license"] = "https://www.apache.org/licenses/LICENSE-2.0"
    if has_tf:
        data["installUrl"] = config["testflight_url"]
    return json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")


def jpeg_size(path):
    """(width, height) of a JPEG file, read from its frame header; None when the file is not a JPEG."""
    with open(path, "rb") as f:
        raw = f.read()
    if raw[:2] != b"\xff\xd8":
        return None
    i = 2
    while i + 9 < len(raw) and raw[i] == 0xFF:
        marker, length = raw[i + 1], struct.unpack(">H", raw[i + 2:i + 4])[0]
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            height, width = struct.unpack(">HH", raw[i + 5:i + 9])
            return width, height
        i += 2 + length
    return None


def head(page, lang, langs, values, config, facts, has_tf):
    """Fills values["csp"] and values["meta_head"] for one page. values already holds title, description (both
    escaped for HTML) and head_script."""
    picture, kind = config["base_url"] + PREVIEW[0], PREVIEW[1]
    tags = ['<meta property="og:locale%s" content="%s">' % ("" if other == lang else ":alternate", OG_LOCALE[other])
            for other in sorted(langs, key=lambda x: x != lang) if other in OG_LOCALE] + [
        '<meta property="og:image" content="%s">' % picture,
        '<meta property="og:image:type" content="%s">' % kind,
        '<meta property="og:image:width" content="%d">' % PREVIEW[2],
        '<meta property="og:image:height" content="%d">' % PREVIEW[3],
        '<meta property="og:image:alt" content="WukongMind">',
        '<meta name="twitter:card" content="summary_large_image">',
    ]
    if page == "home":
        tags.append('<script type="application/ld+json">%s</script>' % structured(config, facts, html.unescape(values["description"]), has_tf))
    values["meta_head"] = "\n".join(tags)
    values["csp"] = '<meta http-equiv="Content-Security-Policy" content="%s">' % policy(values["head_script"])


def agent_strings(agent):
    """What ships to the browser in #wk-i18n: the strings and patterns, without the notes to translators."""
    return {k: v for k, v in agent.items() if not k.startswith("_")}


def not_found(out, config, strings):
    """404.html, which GitHub Pages serves for every address of the project that has no file. It is the built
    Support page with its content replaced: the same frame, bar and scripts as every page. It can be shown at
    any depth (/WuKongMind/a/b/c), so every address in it starts at the root of the website."""
    root = site_root(config)
    page = read(os.path.join(out, "support", "index.html"))
    words = {k: html.escape(v) for k, v in strings["pages"]["404"].items()}

    def once(pattern, repl, text, count=1):
        text, n = re.subn(pattern, lambda m: repl, text, flags=re.S)
        if n != count:
            raise SystemExit("meta: 404.html: expected %d of %s in the Support page, found %d" % (count, pattern, n))
        return text

    page = once(r"<title>.*?</title>", "<title>%s</title>" % words["title"], page)
    page = once(r'<meta name="description" content="[^"]*">', '<meta name="description" content="%s">\n<meta name="robots" content="noindex">' % words["description"], page)
    page = once(r'<meta property="og:title" content="[^"]*">', '<meta property="og:title" content="%s">' % words["title"], page)
    page = once(r'<meta property="og:description" content="[^"]*">', '<meta property="og:description" content="%s">' % words["description"], page)
    page = once(r'<link rel="canonical"[^>]*>\n', "", page)
    page = once(r'<meta property="og:url"[^>]*>\n', "", page)
    page = re.sub(r'<link rel="alternate" hreflang[^>]*>\n', "", page)
    page = page.replace(' aria-current="page"', "")
    page = once(r'"page":"support"', '"page":"404"', page)
    body = '<div class="doc">\n<h1>%s</h1>\n<p>%s</p>\n<p><a href="%s">%s</a></p>\n</div>' % (words["h"], words["p"], html.escape(root, quote=True), words["home"])
    page = once(r'(?<=<main id="main">\n).*?(?=\n</main>)', body, page)

    def absolute(m):
        url = html.unescape(m.group(3))
        if url.startswith("#") or re.match(r"[a-z][a-z0-9+.-]*:", url):
            return m.group(0)
        return "%s%s%s%s" % (m.group(1), m.group(2), html.escape(urljoin(root + "support/", url), quote=True), m.group(2))

    # Every address in the frame was written from /support/; the body's own link already starts at the root.
    page = re.sub(r'(\s(?:href|src)=)(")([^"]*)"', absolute, page)
    # The links to the other languages were links to their Support pages. Here they lead to each language's home.
    page = re.sub(r'(<a href="%s(?:[\w-]+/)?)support/(" hreflang=)' % re.escape(html.escape(root, quote=True)), r"\1\2", page)
    if re.search(r'\ssrcset="(?!/)', page):
        raise SystemExit("meta: 404.html: a srcset in the frame of the page is not rewritten to start at the root")
    write(os.path.join(out, NOT_FOUND), page)


def sitemap(out, config, langs, pages):
    """Every built page, once, with its other languages when there are any."""
    def address(lang, page):
        return config["base_url"] + "".join(part + "/" for part in ("" if lang == "en" else lang, "" if page == "home" else page) if part)

    many = len(langs) > 1
    rows = ['<?xml version="1.0" encoding="UTF-8"?>',
            '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"%s>' % (' xmlns:xhtml="http://www.w3.org/1999/xhtml"' if many else "")]
    for page in pages:
        for lang in langs:
            rows.append("<url><loc>%s</loc>%s</url>" % (html.escape(address(lang, page)), "".join(
                '<xhtml:link rel="alternate" hreflang="%s" href="%s"/>' % (other, html.escape(address(other, page))) for other in langs) if many else ""))
    rows.append("</urlset>")
    write(os.path.join(out, "sitemap.xml"), "\n".join(rows) + "\n")


def finish(out, config, langs, pages, strings):
    """The files that are not pages. (The preview picture is in site/assets and is copied with it.)"""
    if not os.path.isfile(os.path.join(SITE, PREVIEW[0])):
        raise SystemExit("meta: site/%s is missing; every page names it as its link-preview picture. Run scripts/site/shots.py" % PREVIEW[0])
    not_found(out, config, strings)
    sitemap(out, config, langs, pages)


def rooted(out, config, target):
    """The file a link that starts at the root of the website (/WuKongMind/…) points to, or None for any other link."""
    root = site_root(config)
    return os.path.normpath(os.path.join(out, target[len(root):])) if target.startswith(root) else None


def linked_addresses(config):
    """Every address under base_url that a file of the repository names, with the file that names it."""
    found, base = {}, config["base_url"]
    paths = []
    for name in LINKING:
        full = os.path.join(ROOT, name)
        if os.path.isdir(full):
            paths += [os.path.join(d, n) for d, _, names in os.walk(full) for n in names if n.endswith((".md", ".txt", ".swift", ".json"))]
        elif os.path.isfile(full):
            paths.append(full)
    for path in sorted(paths):
        for m in re.finditer(re.escape(base) + r"([\w\-./]*)", read(path)):
            found.setdefault(m.group(1).rstrip(".").split("#")[0], os.path.relpath(path, ROOT))
    return found


def check(out, config, langs, pages, head_script):
    problems = []
    csp = policy(head_script)
    tokens = dict(re.findall(r"^\s*--(ground): (#[0-9a-f]{6});", read(os.path.join(SITE, "styles.css")), re.M)[:1])
    dark = re.search(r"prefers-color-scheme: dark\)\s*\{[^}]*?--ground: (#[0-9a-f]{6});", read(os.path.join(SITE, "styles.css")), re.S)
    colours = dict(re.findall(r"\b(light|dark): '(#[0-9a-f]{6})'", read(os.path.join(SITE, "head.js"))))
    if colours != {"light": tokens.get("ground"), "dark": dark and dark.group(1)}:
        problems.append("head.js: the toolbar colours %s are not the --ground tokens of styles.css" % colours)
    for dirpath, _, names in os.walk(out):
        for name in sorted(n for n in names if n.endswith(".html")):
            rel = os.path.relpath(os.path.join(dirpath, name), out)
            text = read(os.path.join(dirpath, name))
            inline = re.findall(r"<script>(.*?)</script>", text, re.S)
            if inline != [head_script]:
                problems.append("%s: the inline script is not the head script the policy was made for" % rel)
            if 'content="%s"' % csp not in text:
                problems.append("%s: no Content-Security-Policy, or not the one made for this build" % rel)
            elif text.index("Content-Security-Policy") > text.index("<title>"):
                problems.append("%s: the Content-Security-Policy must come before everything it governs" % rel)
            if re.search(r"<style\b|\sstyle=\"", text):
                problems.append("%s: an inline style; the Content-Security-Policy would block it" % rel)
            for tag in ('property="og:image" content="%s%s"' % (config["base_url"], PREVIEW[0]), 'property="og:image:type" content="%s"' % PREVIEW[1], 'name="twitter:card"', 'name="color-scheme"'):
                if tag not in text:
                    problems.append("%s: <head> lacks %s" % (rel, tag))
            if rel != NOT_FOUND and ('rel="canonical"' not in text or 'hreflang="x-default"' not in text):
                problems.append("%s: no canonical address or no hreflang" % rel)
            for box in re.findall(r"<(\w+)\b([^>]*\bdata-clutter\b[^>]*)>", text):
                if "data-nosnippet" not in box[1] and not re.search(r"<%s\b[^>]*\bdata-clutter\b[^>]*>\s*<\w+[^>]*\bdata-nosnippet\b" % box[0], text):
                    problems.append("%s: the planted <%s data-clutter> has no data-nosnippet, so a search engine may quote the demo's box as the page" % (rel, box[0]))
    for lang in langs:
        if lang not in OG_LOCALE:
            problems.append("meta.py: OG_LOCALE has no entry for the language %s, so its pages would name no locale in link previews" % lang)
    if not re.match(r"https://[^/]+/", config["base_url"]):
        problems.append("config.json: base_url must be an absolute https address; link previews need the picture's full address")
    picture = os.path.join(out, PREVIEW[0])
    if not os.path.isfile(picture):
        problems.append("%s is not in the built website" % PREVIEW[0])
    elif jpeg_size(picture) != PREVIEW[2:]:
        problems.append("%s is %s, and the pages say it is %d by %d" % ((PREVIEW[0], jpeg_size(picture)) + PREVIEW[2:]))
    stray = sorted(n for n in os.listdir(os.path.join(out, "assets")) if n.startswith("social-preview") and "assets/" + n != PREVIEW[0])
    if stray:
        problems.append("assets/%s: a second link-preview picture; %s is the only one" % (stray[0], PREVIEW[0]))
    for name in sorted(n for n in os.listdir(out) if n.endswith(".js")) + [None]:
        m = ADDS_STYLE.search(head_script if name is None else read(os.path.join(out, name)))
        if m:
            problems.append("%s: “%s” would add style text or markup to a page; the Content-Security-Policy allows no inline style" % (name or "the head script", m.group(0)))
    for name in ("sitemap.xml", NOT_FOUND, "assets/icon-32.png"):
        if not os.path.isfile(os.path.join(out, name)):
            problems.append("%s is not in the built website" % name)
    listed = set(re.findall(r"<loc>([^<]+)</loc>", read(os.path.join(out, "sitemap.xml")))) if os.path.isfile(os.path.join(out, "sitemap.xml")) else set()
    for loc in sorted(listed):
        if not os.path.isfile(os.path.join(out, loc[len(config["base_url"]):], "index.html")):
            problems.append("sitemap.xml lists %s, which was not built" % loc)
    if len(listed) != len(langs) * len(pages):
        problems.append("sitemap.xml lists %d addresses for %d languages × %d pages" % (len(listed), len(langs), len(pages)))
    # Blocker B1: the app, the store listing and the READMEs point at addresses in three languages.
    wanted = {lang + page: "the app and the store listing" for lang in ADDRESS_LANGS for page in ADDRESS_PAGES}
    wanted.update(linked_addresses(config))
    missing = sorted(a for a in wanted if not os.path.isfile(os.path.join(out, a, "index.html") if not os.path.splitext(a)[1] else os.path.join(out, a)))
    if REQUIRE_LINKED_ADDRESSES:
        problems += ["%s%s is linked from %s and is not in the built website" % (config["base_url"], a, wanted[a]) for a in missing]
        print("linked addresses: %d addresses below %s that the app, the store listing and the READMEs point to; %d are in the built website: %s" % (
            len(wanted), config["base_url"], len(wanted) - len(missing), ", ".join(a or "(home)" for a in sorted(wanted))))
    elif missing:
        print("note: REQUIRE_LINKED_ADDRESSES is off (scripts/site/meta.py). %d addresses the repository points to are not built: %s" % (len(missing), ", ".join(a or "(home)" for a in missing)))
    return problems


def icon():
    from PIL import Image
    source, target = os.path.join(SITE, "assets", "icon-180.png"), os.path.join(SITE, "assets", "icon-32.png")
    Image.open(source).convert("RGB").resize((32, 32), Image.LANCZOS).save(target, optimize=True)
    print("wrote %s (%d bytes)" % (os.path.relpath(target, ROOT), os.path.getsize(target)))


if __name__ == "__main__":
    import sys
    if sys.argv[1:] == ["--icon"]:
        icon()
    else:
        sys.exit("usage: python3 -I scripts/site/meta.py --icon")
