#!/usr/bin/env python3
"""Make the website's pictures from the originals in this repository.

    python3 scripts/site/shots.py        (needs Pillow with WebP support; the site build does not)

Reads   appstore/screenshots/<store language>/{iphone,ipad}/NN-*.png
Writes  site/assets/shots/<site language>/{iphone,ipad}/NN.webp        (600 px and 1100 px wide)
        site/assets/shots/<site language>/{iphone,ipad}/NN-<width>.webp (the larger copy of a picture a page
                                                                        shows large, named in its srcset)
        site/assets/ext/answer-480-dark.webp                           (the Chrome side panel)
        site/assets/social-preview.jpg                                 (the picture for link previews)

Only the pictures a page uses are written (USED), and a picture of the folder that is no longer on the list
is removed, so the site ships nothing that no page shows. Run it after the App Store screenshots change or
after a page starts or stops using one, then commit the result. The pictures are only resized and
re-encoded; every one comes from a file in this repository, so nothing a storage service or an editor may
have attached to a copy elsewhere can end up on the site.
"""
import os
import re
import sys

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
STORE = {"en": "en-US", "zh-Hans": "zh-Hans", "zh-Hant": "zh-Hant"}
WIDTH = {"iphone": 600, "ipad": 1100}
# The pictures the pages show. Each also gets a second, larger copy, named in the picture's srcset: a phone
# with a dense screen shows the iPhone pictures at up to 1,074 device pixels across, and a wide window shows
# the iPad comparison at more than 1,100.
USED = {"iphone": ("01", "02", "03", "05", "06"), "ipad": ("01", "06")}
LARGE = {"iphone": (900, ("01", "02", "03", "05", "06")), "ipad": (2200, ("01", "06"))}
QUALITY, LARGE_QUALITY = 72, 65
LIMIT = 98_000  # the build refuses any file over 100,000 bytes; a larger copy steps its quality down to fit
EXT = ("docs/wukongmind/design/screenshots/extension-2026-12/answer-480-dark.png", "site/assets/ext/answer-480-dark.webp", 480)
SOCIAL = ("docs/brand/social-preview.png", "site/assets/social-preview.jpg")


def convert(src, dst, width, quality=QUALITY):
    im = Image.open(src).convert("RGB")
    height = round(im.height * width / im.width)
    im = im.resize((width, height), Image.LANCZOS)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    while True:
        im.save(dst, "WEBP", quality=quality, method=6)
        if os.path.getsize(dst) <= LIMIT or quality <= 40:
            return width, height, os.path.getsize(dst)
        quality -= 5


def social(src, dst):
    """Link previews want a JPEG or a PNG. The original is a 1280 x 640 PNG over the build's limit for one file."""
    im = Image.open(src).convert("RGB")
    quality = 86
    while True:
        im.save(dst, "JPEG", quality=quality, optimize=True, progressive=True)
        if os.path.getsize(dst) <= LIMIT or quality <= 60:
            return im.width, im.height, os.path.getsize(dst)
        quality -= 2


def main():
    line = lambda path, made: print("%-56s %dx%d %6d bytes" % ((os.path.relpath(path, ROOT),) + made))
    for lang, store in STORE.items():
        for device, width in WIDTH.items():
            src = os.path.join(ROOT, "appstore", "screenshots", store, device)
            folder = os.path.join(ROOT, "site", "assets", "shots", lang, device)
            keep = set()
            for name in sorted(os.listdir(src)):
                m = re.match(r"(\d\d)-.*\.png$", name)
                if not m or m.group(1) not in USED[device]:
                    continue
                out = os.path.join(folder, m.group(1) + ".webp")
                line(out, convert(os.path.join(src, name), out, width))
                keep.add(os.path.basename(out))
                large, which = LARGE[device]
                if m.group(1) in which:
                    out = os.path.join(folder, "%s-%d.webp" % (m.group(1), large))
                    line(out, convert(os.path.join(src, name), out, large, LARGE_QUALITY))
                    keep.add(os.path.basename(out))
            for name in sorted(set(os.listdir(folder)) - keep):
                os.remove(os.path.join(folder, name))
                print("%-56s removed: no page shows it" % os.path.relpath(os.path.join(folder, name), ROOT))
    out = os.path.join(ROOT, EXT[1])
    line(out, convert(os.path.join(ROOT, EXT[0]), out, EXT[2]))
    out = os.path.join(ROOT, SOCIAL[1])
    line(out, social(os.path.join(ROOT, SOCIAL[0]), out))


if __name__ == "__main__":
    sys.exit(main())
