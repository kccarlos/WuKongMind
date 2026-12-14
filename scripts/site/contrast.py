#!/usr/bin/env python3
"""WCAG contrast of every colour pair the website uses, computed from the tokens in site/styles.css.

    python3 -I scripts/site/contrast.py        prints the table; exit 1 if a pair is under its minimum

build.py calls table() on every build. Text needs 4.5:1, graphics that carry meaning (the ring,
control borders, the focus outline) need 3:1. PAIRS below is the list of pairs the style sheets are
allowed to use; a rule that sets both `color` and `background` to tokens must be on it, and
`--faint` may only be used where PAIRS says so. Three scopes are computed: light, dark, and the
ink panel (the dark tokens, re-declared by `.ink`, on a page of either theme).
"""
import os
import re
import sys

TEXT, GRAPHIC = 4.5, 3.0
# (foreground token, background token, kind, where it is used)
PAIRS = (
    ("ink", "ground", "text", "body text"),
    ("ink", "surface", "text", "cards, sheets, the Agent panel"),
    ("ink", "raised", "text", "code blocks, the user bubble, a chip while pressed"),
    ("ink", "gold-wash", "text", "the clutter box, the kept-change note"),
    ("ink", "jade-wash", "text", "a result made from a page's content"),
    ("ink", "cin-wash", "text", "the warning card"),
    ("ink", "glass", "text", "the header and the browser bar"),
    ("muted", "ground", "text", "secondary text"),
    ("muted", "surface", "text", "secondary text on cards"),
    ("muted", "raised", "text", "captions on raised blocks"),
    ("muted", "glass", "text", "navigation links in the header"),
    ("faint", "ground", "text", "small labels, plate numbers"),
    ("faint", "surface", "text", "small labels on cards"),
    ("gold-ink", "ground", "text", "links"),
    ("gold-ink", "surface", "text", "links on cards"),
    ("gold-ink", "raised", "text", "links in raised blocks"),
    ("gold-ink", "gold-wash", "text", "the demo seal"),
    ("cin", "ground", "text", "warning headings"),
    ("cin", "surface", "text", "Delete, warnings on cards"),
    ("cin", "cin-wash", "text", "the warning card heading"),
    ("ok", "surface", "text", "the done line in the panel"),
    ("warn", "surface", "text", "the failed state"),
    ("warn", "raised", "text", "the caution card heading"),
    ("on-gold", "gold", "text", "the one gold button"),
    ("on-cin", "cin", "text", "the Stop button"),
    ("gold", "ground", "graphic", "the Agent ring on the page"),
    ("gold", "surface", "graphic", "the Agent ring in the bar and the panel"),
    ("strong", "ground", "graphic", "control borders"),
    ("strong", "surface", "graphic", "control borders on cards"),
    ("strong", "raised", "graphic", "switch track, range thumb border"),
    ("faint", "ground", "graphic", "the ring's 'unavailable' state"),
    ("faint", "surface", "graphic", "the ring's 'unavailable' state on cards"),
    ("gold-ink", "raised", "graphic", "the focus outline, worst case"),
    ("warn", "surface", "graphic", "the ring's 'failed' state"),
    ("warn", "raised", "graphic", "the caution card's edge"),
)
# Inside the ink panel only these backgrounds occur.
INK_BACKGROUNDS = ("surface", "raised", "cin-wash", "jade-wash", "gold-wash", "gold", "cin")
# What may show through the translucent glass, per scope: the opaque grounds of the page.
BEHIND_GLASS = ("ground", "surface", "raised", "gold-wash", "ink-panel")


def parse(colour):
    colour = colour.strip()
    m = re.fullmatch(r"#([0-9a-f]{6})", colour, re.I)
    if m:
        return tuple(int(m.group(1)[i:i + 2], 16) for i in (0, 2, 4)) + (1.0,)
    m = re.fullmatch(r"rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)(?:\s*[,/]\s*([\d.]+))?\s*\)", colour)
    if m:
        return (int(m.group(1)), int(m.group(2)), int(m.group(3)), float(m.group(4) or 1))
    raise ValueError("cannot read the colour %r" % colour)


def over(top, bottom):
    a = top[3]
    return tuple(top[i] * a + bottom[i] * (1 - a) for i in range(3)) + (1.0,)


def luminance(c):
    def channel(v):
        v /= 255
        return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4

    return 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2])


def ratio(a, b):
    la, lb = sorted((luminance(a), luminance(b)), reverse=True)
    return (la + 0.05) / (lb + 0.05)


def tokens(css):
    """The colour tokens of the light and dark themes, read from styles.css."""
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)

    def block(pattern):
        m = re.search(pattern + r"\s*\{([^}]*)\}", css)
        if not m:
            raise SystemExit("contrast: styles.css has no %s block" % pattern)
        found = {}
        for name, value in re.findall(r"--([\w-]+)\s*:\s*([^;]+);", m.group(1)):
            try:
                found[name] = parse(value)
            except ValueError:
                pass
        return found

    light = block(r":root")
    dark = block(r':root\[data-theme="dark"\],\s*\.ink')
    auto = block(r':root:not\(\[data-theme="light"\]\)')
    return light, dark, auto


def table(styles_css, other_css=()):
    light, dark, auto = tokens(styles_css)
    rows, problems = [], []
    if auto != dark:
        problems.append("contrast: the automatic dark theme (prefers-color-scheme) and the chosen dark theme do not have the same tokens")
    if set(light) != set(dark):
        problems.append("contrast: light and dark do not define the same tokens: %s" % ", ".join(sorted(set(light) ^ set(dark))))
    for scope, theme in (("light", light), ("dark", dark), ("ink", dark)):
        behind = [dark["surface"] if n == "ink-panel" else theme[n] for n in BEHIND_GLASS]
        for fg, bg, kind, where in PAIRS:
            if scope == "ink" and bg not in INK_BACKGROUNDS:
                continue
            if fg not in theme or bg not in theme:
                problems.append("contrast: no token --%s or --%s" % (fg, bg))
                continue
            grounds = [over(theme[bg], b) for b in behind] if theme[bg][3] < 1 else [theme[bg]]
            worst = min(ratio(over(theme[fg], g), g) for g in grounds)
            need = TEXT if kind == "text" else GRAPHIC
            rows.append((scope, fg, bg, kind, worst, need, where))
            if worst < need:
                problems.append("contrast: %s on %s is %.2f in %s (needs %.1f): %s" % (fg, bg, worst, scope, need, where))
    allowed = {(fg, bg) for fg, bg, kind, _ in PAIRS if kind == "text"}
    faint_ok = {bg for fg, bg, _, _ in PAIRS if fg == "faint"}
    for css in (styles_css,) + tuple(other_css):
        css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
        for selector, body in re.findall(r"([^{}]+)\{([^{}]*)\}", css):
            fg = re.search(r"(?:^|;)\s*color\s*:\s*var\(--([\w-]+)\)", body)
            bg = re.search(r"(?:^|;)\s*background(?:-color)?\s*:\s*var\(--([\w-]+)\)", body)
            if fg and bg and (fg.group(1), bg.group(1)) not in allowed:
                problems.append("contrast: %s sets %s on %s, a pair that is not on the list in contrast.py" % (selector.strip(), fg.group(1), bg.group(1)))
            if fg and bg and fg.group(1) == "faint" and bg.group(1) not in faint_ok:
                problems.append("contrast: %s puts --faint on --%s" % (selector.strip(), bg.group(1)))
    return rows, problems


def main():
    site = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "site")
    texts = []
    for name in ("styles.css", "home.css"):
        with open(os.path.join(site, name), encoding="utf-8") as f:
            texts.append(f.read())
    rows, problems = table(texts[0], texts[1:])
    print("| scope | foreground | background | kind | ratio | needs | used for |")
    print("| --- | --- | --- | --- | ---: | ---: | --- |")
    for scope, fg, bg, kind, value, need, where in rows:
        print("| %s | %s | %s | %s | %.2f | %.1f | %s |" % (scope, fg, bg, kind, value, need, where))
    for p in problems:
        print("FAIL", p)
    print("%d pairs, %d problems" % (len(rows), len(problems)))
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
