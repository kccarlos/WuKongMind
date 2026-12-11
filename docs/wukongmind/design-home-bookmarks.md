# Bookmarks on Home: design

Status: design for agent review, then build (owner, 2026-12-09: "我们新加的书签能不能也能放在主页呢"). No app code here. It replaces the "not on Home" lines of [design-bookmarks.md](design-bookmarks.md) (non-goals, section 3, open question 7) and the launch rule of section 7 ("Launch: none", "nothing runs until the person asks"); everything else there stands.

Boards in the [design canvas](https://claude.ai/artifact/Daefr4AsZcSm2EWbTLU9uK), bottom section: **PhoneHomeBookmarks** (Home, long press, AX5), **PhoneHomeBookmarksDark** and **PadHomeBookmarks**. A reviewer opens the canvas, not only this text.

## The section

```
 Sites            (grid, unchanged)
 Bookmarks                     All Bookmarks
 ┌─────────────────────────────────────────┐
 │ ▮  Quiet closet server: the parts list  │  ▮ = bookmark.fill, no site icon
 │    forum.homelab.example                │
 ├─────────────────────────────────────────┤  3 rows at most, newest first
 │ ▮  Roast chicken, the long way          │
 │    recipes.example.org                  │
 └─────────────────────────────────────────┘
 Recent, Continue reading, Following  (unchanged)
```

- **Place:** under Sites (or under the suggested-sites card when there are no sites), above Recent. A page the person saved on purpose ranks above pages the app recorded. Recent, Continue reading and Following do not change; they move down by the section's height (about 230 pt with three rows).
- **Count and order:** the newest **3**, in the list's order (date added). Three matches Recent. No ranking by use: nothing records bookmark opens, and nothing new will.
- **Shown only when it has a row.** No bookmarks, an unreadable file, or only hidden rows (below): no title, no card, no empty-state text.
- **All Bookmarks:** a gold link at the right of the section title, like Recent's "History". It opens the existing Bookmarks sheet (`openBookmarks()`). It costs no extra height and shows whenever the section does, also with one bookmark.

## A bookmark does not look like a site

| | Site tile | Bookmark row |
|---|---|---|
| Is | a host | one page |
| Shape | square in a grid | full-width row in a card |
| Picture | the site's icon or letter, forum badge | `bookmark.fill` in `DCTheme.ink` (gold stays the Agent's) |
| Text | site name | page title (one line), host under it |

The row deliberately has **no site icon**: the same icon twice on one screen is what reads as "listed twice". A page with no title shows its host as the title, as the list does.

**Front pages.** A bookmark of a front page (path `/`, no query) whose site is a tile on Home (same `scheme://host[:port]`) is left out of the Home section: it is already there, one tap away. This is the rule address suggestions use ([design-bookmarks.md](design-bookmarks.md) section 3). The next newest takes its place; the bookmark stays in the list. Any other page of that host is shown.

## Actions

| Gesture | Result |
|---|---|
| Tap | opens the page in the current tab (`openBookmark`), ends address editing |
| Long press (pointer: secondary click) | native menu: **Open in New Tab**, divider, **Remove Bookmark** (destructive) |
| Open in New Tab | `tabs.openTab(url:)`, in front. Disabled with 30 tabs open (`canOpenTab`), as the tab overview's new-tab button is |
| Remove Bookmark | deletes at once: **no confirmation, no Undo** (section 4.2 of the list's design). The next newest fills the place; the last one removes the section |
| Remove fails | the row stays, "Couldn't delete the bookmark." under it, cleared by the next removal |

The list itself has no such menu yet (swipe Delete only); this design does not add one there. No swipe on Home: Home is a scroll view, not a `List`.

## Accessibility, large text, iPad

- **VoiceOver:** the title "Bookmarks" is a header; "All Bookmarks" a button. A row is one element: label = title (or host), value = host, trait button, custom actions "Open in New Tab" and "Remove Bookmark" (as Home's tiles do). After a removal focus goes to the next row, else the previous one, else the Sites title.
- **AX5 (all accessibility sizes):** the link moves under the title; the glyph sits above the text; the title wraps to 3 lines, the host to 2. Hit targets stay at least 44 pt.
- **iPad:** the same card in Home's centred 760 pt column, same 3 rows, pointer highlight. Split view at compact width looks like iPhone.
- **Dark:** existing tokens only (`surface`, `ink`, `inkMuted`, `goldInk`).

## Reuse and strings

`sectionTitle`, `homeCard`, Recent's header link, and `RecentRow`'s layout (a 28 pt glyph column, title, detail) given an icon, title and detail: no new component. New strings (en, zh-Hans, zh-Hant): "All Bookmarks", "Open in New Tab", "Remove Bookmark". Existing: "Bookmarks", "Couldn't delete the bookmark."

## Speed: what is read, and when

Home is the launch screen and today the bookmark file is never read at launch. This changes that, so it is gated.

- **Snapshot:** the store keeps `bookmarks.home.json` beside the list: the newest **14** (3 rows, plus at most 11 hidden front pages, one per tile), rewritten with every change. The first Home reads this few-kilobyte file where it is made, so the first frame already has the section: no second draw, no row moves.
- **Kept:** a small observable object, observed only by `HomeList`. Not an `@Published` of `AppModel`. Later Home appearances, including the address-editing overlay, read nothing: no per-focus, per-keystroke or per-scroll work.
- **Whole list:** never read for launch. Without a snapshot (a list saved before it, or a write that stopped halfway) the first Home reads the list once off the main thread, which writes it.
- **Refreshed:** after every add and delete, from the page menu, Home or the Bookmarks sheet, so Home behind the half-height sheet is not stale.
- **Drawn:** with 2,000 bookmarks Home still looks at 14 and draws 3.

The first build read the whole list after the first frame, and rows below moved. The snapshot removed that, but not the cost: on the iPhone 13 (Debug build) a launch with the section still used 19.8 ms more main-thread time on average (median 26) than without it (limit 5, eight main/branch rounds, 2026-12-10), of which the section's own frames are about 3 ms. The speed gate is not passed. The owner accepted the cost for this build (2026-12-10: "20 ms is acceptable, but see how it can be made faster"); the speed-up is task HB3.

Gates, with a seeded 2,000-bookmark file (`-dc-bookmarks-file`) against baseline:

| Check | Gate |
|---|---|
| Cold launch, `scripts/ios-perf.sh` (`LaunchPerfUITests`), 10 runs | median within +5 ms; p95 recorded |
| Same on the iPhone 13 (`scripts/device-check.sh --xctrace`) | no added main-thread work above 1 ms |
| `HomeList.body` (`PerfProbe.hit`) at launch | as many as today; none per keystroke |
| Browsing and typing perf runs | unchanged within noise |

If a gate is missed, the build does not merge.

## Build (one task, about 100 production lines, tests first)

1. Unit: the Home rows (newest 3; front page of a shown site left out; other pages of that host kept; none gives an empty result).
2. The small observable object with its refresh points, remove, open in new tab. `HomeView`: the section.
3. UI test: add a bookmark, see it on Home, open it, remove it from the long-press menu, the section goes; AX5 reachability.
4. Shots light and dark, iPhone and iPad; the gates above.

Not in scope: folders, tiles for bookmarks, reordering, pinning a bookmark, a setting to hide the section, any other change to Home.
