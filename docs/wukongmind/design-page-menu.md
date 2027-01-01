# Page menu: one Home, one "this site" row: design

Status: **decided by the owner 2026-12-09** (one Home, the house in the icon row; Block Ads in the "this site" submenu on every page), details proposed here, build not started. Boards: `PhonePageMenu` and `PhonePageMenuDark` in the design canvas https://claude.ai/artifact/Daefr4AsZcSm2EWbTLU9uK (forum page, ordinary page, site submenu). Line numbers are at `9aad035f`; MN1 (Sign-in help removal) lands first and shifts them. All of `PhoneBrowserBar.swift` unless named. iPad shows the same `ForumMenuButton` in the same bar; there is no separate More menu.

## 2026-12-10: forum home and sign-in rows removed

**Decided by the owner**, asked whether to delete the forum home row and the Sign in / Open account row with the logic behind them: "对删掉" (yes, delete them). This overrides the **move** verdicts for those two rows below and every mention of them in the tables after it. The site row holds Block Ads, links in apps, Open in app, desktop site and text size on every page, and is not shown for a host none of them can use (an IPv6 literal). Signing in happens on the web page; the app no longer reads signed-in state or a username. Cookies, the content blocker's sign-in pages, forum reading, Home and the house are unchanged.

## What is wrong today

- **Two Homes.** The root row "Home" (`:2207`, start page) and the house in the icon row (`:2224`, a forum's `/latest`), a few rows apart.
- **The house names the last forum.** Its label comes from `barForum` (`:2417`) and it loads `homeSiteURL` (`AppModel+Browse.swift:24`), which keeps the last forum, so on an ordinary page it reads "<last forum> home" and leaves for that forum.
- **Block Ads moves around.** Account submenu on a forum page, mixed with sign-in (`:2375`); host row elsewhere (`:2331`). "Open links in apps" and "Open in app" are missing on forum pages.

## Every row

| Today | Verdict | After, and why |
|---|---|---|
| Home (`:2207`) | **delete** | The house does this. |
| Host row, ordinary pages (`:2329`) | **keep**, on every web page | The "this site" row, titled with the host as today, globe icon. |
| Forum account submenu: forum name and account line (`:2356`) | **flatten** | One button on forums only: "Sign in" or "Open account", subtitle the account line. It would hold one item. The forum's icon stays on the menu button. |
| Sign in / Open account (`:2359`) | **move** | That button. |
| Sign-in help (`:2369`) | **delete** | MN1. |
| Block Ads on This Site (`:2332`, `:2377`) | **move** | Site row, every page, written once. |
| Open links in apps on this site, Open in app (`:1855`) | **keep** | Site row, now on forum pages too. |
| Request Desktop Site / Mobile, Text Size (`:1885`) | **keep** | Site row. |
| Back, Forward, Reload / Stop (`:2214`) | **keep** | Icon row. |
| House (`:2224`) | **keep**, changed | Label always "Home"; opens WukongMind's start page (`actions.showForumsHome`), from any page. On the start page it changes nothing. |
| Forum's own home (the house's old job) | **move** | First row of the site row on forum pages: "<forum> home" (`app.goHome()`), icon `bubble.left.and.bubble.right`. |
| Watch / Unwatch topic, Translate (`:2397`) | **keep** | Topic pages only. |
| Add Bookmark, Share, Save as PDF, Find on Page (`:2236`) | **keep** | Page rows. Since January 2027 **Show Reader** comes first on a page with an article. |
| Bookmarks, Downloads, History, Settings (`:2262`) | **keep** | Library rows. |

## Order, before and after

| | Today | After |
|---|---|---|
| 1 | Home | Site row (host) › |
| 2 | Host row › (ordinary) or account row › (forum) | Sign in / Open account (forum only) |
| 3 | Icon row | Icon row |
| 4 | Topic rows, page rows, library rows | unchanged |

On iPhone, where the bar has no Back button since December 2026, two rows follow the icon row: "Pages before and after" (a list, only when there are any) and "Scripts on this page".

**Inside the site row**, top to bottom: "<forum> home" (forum only); divider; Block Ads on This Site, Open links in apps on this site, Open in app (https only); divider (as today); Request Desktop Site, Text Size.

States: the start page, or a tab with no page, has no site row and no account row. A sign-in page has no Block Ads switch (nothing is blocked there, `isBlockingHere` is nil). With blocking off, the switch shows off, as today. A forum with no sign-in or account page has no account row. A last forum is never named on a page that is not that forum (`ForumMenuHeader`, unchanged).

## Block Ads: one place in the menu

[design-unified.md](design-unified.md) said Block Ads lives only in the This page popover and never in a menu; [design-desktop-site-text-size.md](design-desktop-site-text-size.md) §3 kept it in the site submenu. **The menu's site row is its place**: a native menu `Toggle` (state shown by a checkmark), the same on every page. The This page popover's "Block ads here" (`pageBlockAdsToggle`) stays as it is: it is reached only through the Agent panel, and it is the same setting. Both docs are updated.

## Strings, accessibility, devices

- **No new string.** "Home", "%@ home", "Sign in", "Open account", the three account lines and every site row string exist. The house's "Sites" fallback goes.
- **VoiceOver:** the house is "Home"; the site row is the host; the account button is its title then the account line; Block Ads reads on / off; the menu button keeps "Page menu" with the forum's name as value.
- **Large text, dark, Reduce Motion:** a native `Menu`; the system lays it out and scrolls it. No custom view or colour.
- **iPhone and iPad:** the same view and rows; iPad shows it as a popover and says "Request Mobile Site". The keyboard menu's Home (⇧⌘H, `WorkspaceLayout.swift:253`) is not in this menu and stays.
- **Speed:** nothing new runs on load, navigation, scrolling, typing or launch. The menu builds when opened, with one row less; a forum's site row adds the two app-link rows ordinary pages already have.
- **Apple:** native menu, one build, no flag, nothing hidden.

## Identifiers and tests

Survive: `forumSwitcher`, `browserHome`, `forumMenuSite` (now also on forums), `menuToggleAdsOnSite`, `menuToggleAppLinksOnSite`, `menuOpenInApp`, `menuToggleDesktopSite`, `menuTextSize`, `forumMenuAccountOpen` (now the flat button), the `forumMenu*` page rows, `pageBlockAdsToggle`. Gone: `switcherAllForums`, `forumMenuAccount`, `forumMenuSignInHelp` (MN1). Menu rows can lose identifiers on iOS 27, so tests match labels too.

| Test (`WukongMindUITests/`) | Change |
|---|---|
| `UITestSupport.swift:255` | It waits on `switcherAllForums` and ignores the result, so deleting the row would only add 5 s per menu open. Wait on `buttons["Downloads"]`, a row of every page menu. |
| `UITestSupport.swift:262` | `buttons["Home"]` now finds the house; no change. |
| `PhysicalDeviceSmokeTests.swift:29-34` | Tapping "Not signed in" now signs in at once; the submenu step goes. |
| `PhysicalDeviceSmokeTests.swift:44-60` | Opens the account row for Sign-in help: MN1 removes the block (a tap would now sign in). |
| `PhysicalDeviceSmokeTests.swift:503-527` | " home" and Block Ads are in the site row: drop the account-row tap (`:518`) and open the site row. `buttons["Home"]` (`:513`) stays true. |
| `SiteViewMenuUITests.swift:17-22` | `openForumAccountMenu` matches "sign", which would now tap Sign in. Open the host row instead. |
| `ForumMenuUITests.swift:23`, `XComLiveUITests.swift:114` | "No `forumMenuAccount`" would pass vacuously: assert no `forumMenuAccountOpen` / "Sign in" button. |
| `XComLiveUITests.swift:39`, `DrawerUITests.swift:755`, `ForumMenuHeaderTests` | No change. |

## Build

| # | Task | Production lines | Tests first (edge cases) | Depends on |
|---|---|---|---|---|
| MN-B1 | **One Home and one site row.** Delete the root Home section; the house calls `actions.showForumsHome`, labelled "Home"; delete `homeLabel`; one site row for forum and ordinary pages with the forum's home, Block Ads, `AppLinkMenuItems`, `SiteViewMenuItems`; the account submenu becomes one button; test changes above | about 60, net negative or near zero | forum page: site row has all rows, account button signed in and out; ordinary page after a forum: no forum name anywhere, the house opens the start page; forum page: the house opens the start page and "<forum> home" opens `/latest`; sign-in page: no Block Ads; start page: no site or account row; run with `scripts/remote-test.sh` | MN1 |

iPad screenshots of the built menu are MN3's.

**Not checked:** nothing was run on a simulator. That `buttons["Home"]` finds the house in the palette, and that the account button's label carries the account line, are the build's first tests.
