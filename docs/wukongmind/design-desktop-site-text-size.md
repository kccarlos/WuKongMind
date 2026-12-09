# Request Desktop Site and text size per site: design

Status: **approved design, build in progress** (task DS9, B9; gap found by [gaps-b5-b10.md](gaps-b5-b10.md), verdict "missing"). Boards: `PhoneDesktopSiteTextSize` (light) and `PhoneDesktopSiteTextSizeDark` (dark) in the design canvas https://claude.ai/artifact/Daefr4AsZcSm2EWbTLU9uK. Their eleven frames are listed against the states of section 3.

Reference screenshots (simulator, iPhone, light; **outside the repo**, in `/Volumes/Ext/dev/build/wukongmind-ds9-desktop-site-text-size/`, copied from the G1 run in `/Volumes/Ext/dev/build/wukongmind-gaps-b5-b10/`):
- `B9-B10-page-menu.png`: the page menu (Home, the host row with a chevron, back/forward/reload/home, Share, Find on Page, History, Settings).
- `B9-site-submenu.png`: the host row opened: "Block Ads on This Site" and "Open links in apps on this site". **This is the menu the two new rows go into.**
- `B9-B10-settings-root.png`: Settings root, with nothing for desktop site or text size.
Dark and iPad are drawn on the boards (section 3), not captured from the app.

## 1. What exists today

| Fact | Where |
|---|---|
| One fixed user agent: Safari's own string for this OS; **mobile on iPhone, "Macintosh; Intel Mac OS X 10_15_7" on iPad** (iPad Safari asks for the desktop site). Set once on the web view when it is created. | `WukongMind/LinkPolicy.swift:118-131` (`LinkPolicy.userAgent(osVersion:isPad:)`), `WukongMind/ForumBrowser.swift:673` |
| No `preferredContentMode`, no `pageZoom`, no text zoom anywhere in `WukongMind/` (so iPhone always gets `WKContentModeRecommended`, which is mobile; some iPads get desktop from the system). | G1, `gaps-b5-b10.md` row B9 |
| The per-site pattern to reuse: `AppSettings.appLinkSiteOverrides: [String: Bool]` (normalized host to value), a lookup that walks from the host to its parent domains, a setter that **removes the entry when the value matches the default**, and a Settings list "Sites with their own setting" with swipe to delete. | `WukongMind/Models.swift:154` (field), `:219` (coding key), `:325` (`decodeIfPresent ... ?? [:]`); `LinkPolicy.swift:18-31` (`allowsApps(forHost:)`), `:137-149` (`opensApps`, `setOpensApps`); `SettingsAssistantPages.swift:1069-1084` (the list) |
| The site submenu: the host row of the page menu, shown for any ordinary http(s) page, holding "Block Ads on This Site" and `AppLinkMenuItems` ("Open links in apps on this site", "Open in app"). | `WukongMind/PhoneBrowserBar.swift:2250-2275` (header section), `:1855-1882` (`AppLinkMenuItems`) |
| The place every main-frame navigation passes **before** it commits, where the per-site ad rules are already prepared "before its requests start". | `WukongMind/ForumBrowser.swift:1634-1665` (`decidePolicyFor navigationAction`, `contentBlocker.prepare(forTopURL:)`) |
| One construction site, but **one web view per tab**: `BrowserTabs` builds a `ForumBrowserModel` per tab and each allocates its own web view (agent tabs included). `pageZoom` and `customUserAgent` are per web view, so the apply code lives in the model's delegate (one place), and a change in one tab does not reach the others by itself (section 3). | `ForumBrowser.swift:672-677`, `BrowserTabs.swift:250-262` (`browserFactory`) |
| Settings are saved by `AppModel` with a trailing 400 ms save; a new field decodes with `decodeIfPresent`, so old saves load. | `AppModel.swift:363-376`, `Models.swift:325` |

API facts, read from the iOS 27.2 SDK headers (deployment target is iOS 17.0): `WKWebpagePreferences.preferredContentMode` (iOS 13+; "ignored on subframe navigation"; set per navigation in `webView(_:decidePolicyFor:preferences:decisionHandler:)`); `WKWebView.pageZoom` (iOS 14+; "equivalent to the CSS zoom property on all page content"). **`WKWebpagePreferences` has no user-agent property in this SDK**, so the user agent can only be set on the web view (`customUserAgent`), which is the property we already set.

## 2. Who it is for, and the rules

- A person on **iPhone** who lands on a mobile page that hides what they need (a table, a forum's full toolbar, a desktop-only form): **Request Desktop Site**.
- A person on **iPad** with the page in a narrow window, or who wants the phone layout: the same toggle, reading **Request Mobile Site** (the default there is already the desktop one, so the setting is "the other one").
- A person who finds one site's text too small or too large: **Text Size** for that site only, not a global change and not the system Dynamic Type.

Rules this design follows (owner's, quoted from the plan):
- **Design first for anything the person sees**: this page, approved before a build.
- **Speed is a hard gate.** Nothing new runs on page load, navigation, scrolling, typing or launch unless a measured number shows it costs nothing a person would feel (section 7).
- **Smallest complete change; the existing per-site pattern, not a new one.** One new settings field, two menu rows, one list extension.
- **One App Store build, no feature flags, nothing hidden** (section 9).

Non-goals: a global default for desktop site or text size (v1 is per site; Settings has no global switch; open question 3); per-tab or per-page settings (a setting is for the site, like ads and app links); a reader mode; changing the iPad's default; user-agent strings the person types; zoom by pinch (the system's pinch zoom is untouched and is not saved).

## 3. The screens and states

The page menu does not change. Only the **site submenu** (the host row) grows by two rows, under the existing two, separated from them by a divider:

```
  127.0.0.1                         v
  ----------------------------------
  [shield]  Block Ads on This Site
  [arrow]   Open links in apps on this site
  ----------------------------------
  [desktop] Request Desktop Site        (a checkmark when on; iPad: "Request Mobile Site")
  [textformat.size] Text Size     100%  >
```

**Request Desktop Site** is a menu `Toggle` like its two neighbours (same shell, same `DCHaptics.tap()`), shown by a checkmark when on, icon `desktopcomputer` (iPad: `iphone`). Off by default. Turning it on stores the site and **reloads the current page** (a menu choice that did nothing visible would look broken; Safari reloads too). The row shows its state by the checkmark only; there is no banner, no toast.

**Text Size** (icon `textformat.size`) is a `Picker(.menu)` of presets with the current value as its subtitle (checkmark on the current one), the same Menu-in-Menu pattern as the host row itself: **50%, 75%, 85%, 100%, 115%, 125%, 150%, 175%, 200%, 300%** (Safari's list). The row's trailing text is the current value ("100%"). Choosing a value applies it at once, **without a reload**: `pageZoom` changes layout in place. Choosing 100% removes the site's text-size entry. Why a picker and not A-/A+ buttons: a menu closes after each tap, so stepping five times would take five menu opens; a picker reaches any size in one. Why a menu and not a sheet: smallest version; it is one choice per site.

**States** (each has a test, section 8):
| State | What the person sees |
|---|---|
| Ordinary https or http page | both rows |
| No host (blank page, `about:`, Home) | the host row is not shown today (`ForumMenuHeader.plainHost`), so neither are the rows |
| Forum page (`headerForum != nil`) | the forum's own menu has "Block Ads on This Site" in its account menu (`PhoneBrowserBar.swift:2290-2301`) but not `AppLinkMenuItems`. The two rows go **in the same place for both menus**: a small `SiteViewMenuItems` view next to `AppLinkMenuItems`, used in the ordinary menu and in the forum menu |
| **Another open tab on the same site** | the change applies to the tab where it was made (reload for desktop, `pageZoom` at once for size). Other tabs of that host keep their layout and zoom **until their next navigation or reload**, then load with the setting. Chosen because re-zooming or reloading a tab the person is not looking at can lose its scroll or a typed form; a test pins it (DS3) |
| Setting on, page loading | the checkmark is on at once; the reload starts; the page arrives in the new mode |
| Page that ignores desktop mode (a responsive site that looks the same) | nothing special: the checkmark stays.  We do not detect it |
| Site with a setting, opened later (new tab, relaunch, redirect, back/forward) | loads in its mode from the first request (section 6) |
| Back or forward to a page of another site | that site's setting applies: the zoom and mode are per navigation, never carried over from the page before |
| Settings › Sites with their own setting | a row per host with any override, one line of text: "Desktop site · Text 125%" (section 4) |

**Board frames** (`PhoneDesktopSiteTextSize` light, `PhoneDesktopSiteTextSizeDark` dark; same eleven frames in each, in the canvas https://claude.ai/artifact/Daefr4AsZcSm2EWbTLU9uK):
| Frame | State above |
|---|---|
| 1 · Site submenu, ordinary https page | Ordinary https or http page |
| 2 · Switch on, page reloading | Setting on, page loading |
| 3 · Text Size submenu: the presets | the preset picker (Text Size) |
| 4 · 125% applied, menu opened again | Site with a setting, opened later (the value as subtitle) |
| 5 · Another open tab on the same site | Another open tab on the same site |
| 6 · Forum page: the forum's own menu | Forum page |
| 7 · No host: Home, blank page, about: | No host |
| 8 · Settings › Browser › Sites with their own setting | Settings › Sites with their own setting |
| 9 · Dynamic Type AX5: the submenu | accessibility (section 6) |
| 10 · Dynamic Type AX5: the Settings row | accessibility (section 6) |
| 11 · iPad: Request Mobile Site, in a popover | the iPad label and icon |

The two states with no frame need none: "Page that ignores desktop mode" and "Back or forward to a page of another site" change nothing on screen.

**Light and dark, iPhone and iPad.** The submenu is a system `Menu`, so tint, materials and dark mode come from iOS; the new rows add no colour, no custom background and no new asset. On iPad the menu is the same view in a popover; the only difference is the label and icon of the first row. The boards draw each in light and dark; DS3's proof is a screenshot of the built menu in each (light, dark, iPhone, iPad).

### Exact English strings
(zh-Hans and zh-Hant follow in the build, in `Localizable.xcstrings`, by the same pass as every other string.)

| Where | String |
|---|---|
| Submenu, iPhone | `Request Desktop Site` |
| Submenu, iPad | `Request Mobile Site` |
| Submenu | `Text Size` |
| Preset labels | `50%` `75%` `85%` `100%` `115%` `125%` `150%` `175%` `200%` `300%` (formatted with `Text(value, format: .percent)`, so the locale writes them) |
| Settings list row, desktop on iPhone | `Desktop site` |
| Settings list row, mobile on iPad | `Mobile site` |
| Settings list row, text | `Text 125%` |
| Settings list row, both | the two joined by " · ": `Desktop site · Text 125%` |
| Settings list footer (new, under the section) | `Set from the menu of a page. Swipe a site and tap Reset to go back to the default for that site.` |
| VoiceOver label of the Text Size row | `Text Size, 125 percent` |
| VoiceOver hint of the Request row | the host, like its neighbours (`.accessibilityHint(host)`) |
| VoiceOver value of the Request row | system: "on" / "off" |

The Settings section header stays "Sites with their own setting" (it already names this). The existing row texts "Opens apps" and "Stays in WukongMind" stay and join the same line (section 4).

## 4. Where it is stored

One new field next to `appLinkSiteOverrides`, same file, same decoding rule:

```swift
/// Per-site page view: desktop or mobile layout and text size (normalized host -> value).
var siteViewOverrides: [String: SiteView] = [:]

struct SiteView: Codable, Equatable {
    var flipsContentMode = false   // true: the other layout than the device default
    var textPercent = 100          // one of the presets
}
```

- **Key: the normalized host**, as `appLinkSiteOverrides` (`ContentBlockingRules.normalizedHost`: lowercased, no "www."). **The lookup walks to the parent domain**, as `allowsApps(forHost:)` does, so a setting on `example.com` also covers `m.example.com`. A setting made on a subdomain is stored on that subdomain (like `setOpensApps`).
- **Stored as "the other one", not as "desktop"**: `flipsContentMode` is relative to the device default (iPhone default mobile, iPad default desktop), so one stored value means "Request Desktop Site" on an iPhone and "Request Mobile Site" on an iPad, and an iCloud-restored or migrated setting never means the opposite on the other device. (Open question 4 asks whether settings should sync at all; today the whole `AppSettings` is one value, so the field follows whatever `AppSettings` does and adds no new storage.)
- **The entry is removed when both fields are the default**, like `setOpensApps` clears the override: the dictionary only holds sites the person changed. A Settings list "Reset" swipe action resets the whole entry.
- **Where it lives**: in `AppSettings` in `state.json` through the existing save path. No new file, no `UserDefaults`, nothing read at launch beyond what `AppSettings` already decodes (one more key, a dictionary that is empty for almost everyone). Old saves decode (`decodeIfPresent`).
- **A pure resolver**, a small `struct SiteViewPolicy` (or an extension of `LinkSettings`, whichever is smaller in the build): `func view(forHost:) -> (contentMode: WKWebpagePreferences.ContentMode, userAgent: String, pageZoom: CGFloat)`, taking `isPad`. All the decisions are in it; the delegate only reads three values. It is a value type tested without WebKit.

**Settings list.** The existing "Sites with their own setting" section (`SettingsAssistantPages.swift:1069`) shows when `appLinkSiteOverrides` is non-empty and deletes only that. It becomes one list over the union of hosts in `appLinkSiteOverrides` and `siteViewOverrides`: each row is the host and one secondary line made of the parts that site has ("Opens apps", "Desktop site", "Text 125%"; joined by " · "); a "Reset" swipe action (the footer's wording, and the "Reset to defaults" accessibility action) removes **all** overrides of that host (both dictionaries), as today's swipe-to-delete removes the one it has. No new Settings page, no new row at the Settings root.

## 5. How it applies on load, without a flash

All of it happens in the one place that already runs before every main-frame navigation commits:

1. Replace `webView(_:decidePolicyFor:decisionHandler:)` (`ForumBrowser.swift:1634`) by the `preferences:` variant (same body; the `.allow` case now passes preferences back). That is the only delegate change.
2. In the `.allow` case, for a main-frame navigation with an http or https URL (the branch that already calls `contentBlocker.prepare(forTopURL:)`), read the resolver for `url.host` and set, **before `decisionHandler`**:
   - `preferences.preferredContentMode = .desktop` or `.mobile` (never `.recommended` once a site has a setting; with no setting leave `.recommended`, which is exactly today's behaviour);
   - `webView.customUserAgent` to the mobile or the desktop string, both from `LinkPolicy.userAgent(isPad:)` (iPad's string is already the Macintosh one; the iPhone's is the mobile one; no new string is invented). It is assigned only when it differs from the current value, so the common case writes nothing.
3. **Zoom is applied at commit, not in decidePolicy.** `pageZoom` is a web-view property: set while the old page is still on screen it would re-zoom the outgoing page (a visible flash), and a navigation that ends in `.cancel` (a download, `canShowMIMEType == false` at `ForumBrowser.swift:1629`) would leave the current page at another site's zoom. So `webView(_:didCommit:)` (already implemented at `ForumBrowser.swift:1737`) sets `pageZoom = percent / 100` from the resolver for the committed URL's host, writing only on change; WebKit has not painted the new page at that point. The user agent and content mode, which only affect the next request and layout, are set in decidePolicy. A cancelled navigation therefore changes neither the page's zoom nor (when the mode is only written for a navigation that is allowed) its mode.
4. Because decidePolicy runs for the first request **and for every redirect**, a site's setting holds across `http` to `https` and `www` redirects, and the first request already carries the right mode and user agent, and the size is applied at commit. No second load, no post-load script, no `evaluateJavaScript`, no `WKUserScript`: **nothing runs after the page appears**, so there is no flash and no reflow after paint.
5. Toggling in the menu writes the setting, then calls the browser's existing reload (`ForumBrowser.swift:1062`), which goes through the same delegate. A text size change sets `pageZoom` directly on the current page and needs no reload.
6. **Not covered, and said so**: a pushState navigation (same document) does not call decidePolicy and cannot change host, so it needs nothing; a navigation to a host with no setting resets the web view to the defaults (content mode recommended, zoom 1, the original user agent): the same code path writes the default values (zoom at commit) when the previous page had a setting, so a setting never leaks to the next site.

**What the build must prove first (DS2's first test, a spike inside the task, not a guess):** that `webView.customUserAgent` assigned inside `decidePolicyFor` is the user agent of **that** navigation's request. WebKit documents the property as the user agent "for all requests" but not the exact moment. The test loads a local page from the UI-test server twice (site with and without a setting) and asserts the `User-Agent` header the server saw. If the first request still carries the old string, the fallback is to cancel and load the same URL again once (the pattern the file already uses for `.reloadInPlace`), only for navigations whose mode differs from the web view's current one; that costs one extra request, only for a site with a setting, and only on the first navigation after the change. The design stays the same.

## 6. Accessibility

- **VoiceOver**: both rows are one element each, with the strings of section 3. The toggle reads "Request Desktop Site, on". The Text Size picker's options are announced "100 percent, selected". The Settings list row reads "example.com, Desktop site, Text 125 percent". The "Reset" swipe action in Settings is also an accessibility action ("Reset to defaults").
- **Dynamic Type up to AX5**: the rows are system menu rows (text styles, wrap, no fixed height); the Settings row is a `LabeledContent`-style two-line row whose secondary line wraps instead of truncating. A test at `.accessibility5` asserts the Text Size row is hittable and not clipped (the same pattern as the existing Dynamic Type UI tests).
- **Page text vs. the system text size**: this setting scales the **page**, not the app. The app's own UI keeps following the system's Dynamic Type. A person who uses a large system text size and finds pages small now has a per-site control; we do **not** read the system size to scale pages on our own (that is a different feature; question 5).
- **Reduce Motion, Increase Contrast, Bold Text**: nothing animates (a reload is the system's); no custom colours.
- **Haptics**: `DCHaptics.tap()` on the toggle, as its neighbours; none on the picker (system selection).

## 7. Speed budget

Owner's rule: nothing new on page load, navigation, scrolling, typing or launch unless a measured number shows it costs nothing a person would feel.

| Where | New cost | Gate |
|---|---|---|
| **Launch** | none: the field is one more key in the `AppSettings` that already decodes, an empty dictionary for almost everyone | `scripts/ios-perf.sh` cold-launch median and p95 before and after: within noise |
| **Navigation / page load** | the delegate reads one dictionary (usually empty: one failed lookup, a few host-parent steps for a short host) and writes up to three properties **only when a value changes**. The `preferences:` variant replaces the existing method, so there is no second callback. No script, no extra request on the normal path | `ios-perf.sh` browsing run (`BrowsingPerfUITests`): navigation timings within noise against the baseline; and a unit-test microbenchmark: the resolver for 1,000 hosts with 50 overrides under a budget stated in the test |
| **Scrolling** | none: content mode is set before the page commits and `pageZoom` at commit; nothing is observed while scrolling | the scroll check of `ios-perf.sh` unchanged |
| **Typing** (address bar, page fields) | none | unchanged |
| **Menu open** | two rows build when the host row is opened (a SwiftUI `Menu`'s content is built on tap); the Text Size picker has ten static items | the menu opens as today (`-dc-perf-probe` span, no main-thread stall over 16 ms) |
| **Toggle / text size change** | one reload (desktop) or one property write (text size) | not on a hot path; a person asked for it |

Nothing runs in the background, no timer, no observer, no script injected, nothing is fetched. The numbers come from `scripts/ios-perf.sh --out <result.json> --compare <baseline.json>`, which is the repo's own script: it runs local `xcodebuild` on this Mac under `/tmp/wukongmind-local-xcodebuild.lock`, waits for free memory, load and disk, and keeps DerivedData on `/Volumes/Ext` (so it respects the local-load rules, but it does not go through `remote-test.sh`; a build task that wants the run on the mini says so in its brief). The functional tests of each build go through `scripts/remote-test.sh`. The numbers are pasted as raw output in each build's proof (the rule: proof is the raw output of a named run).

## 8. Privacy and Apple review

- **Privacy.** The setting is a host name and two small values, stored on the device in the app's own state (and wherever `AppSettings` is already synced, question 4). It is never sent to a server, never put in a prompt, a log or analytics, and not shown to the model: the Agent's page tools see the page as the web view renders it, nothing more. The user agent we send is one of the two we already send today (iPhone's or the Macintosh one); the Macintosh one is what iPad Safari sends, so Request Desktop Site adds no new fingerprint. **On iPad, Request Mobile Site sends the iPhone string** (`LinkPolicy.userAgent(isPad: false)`), which iPad Safari does not send: a rare, person-chosen, per-site string that says "iPhone" on an iPad, so a site may serve the phone layout it would serve a phone (question 8). No permission prompt, no new data type for the App Privacy answers (the host list is "browsing history"-adjacent data kept on the device and not collected). A person who wants the list gone clears it in Settings; "Data & privacy" clear flows that reset Settings also reset it (DS4 checks).
- **App Store review.** Request Desktop Site and per-site text size are standard browser features (Safari has both) built only on public WebKit API (`preferredContentMode`, `pageZoom`, `customUserAgent`), the same fixed Safari-format strings the app already sends: no private API, no hidden mode, no flag, no remote switch, no per-store difference, **one build** (guideline 2.5.1 public APIs; 2.3.1 nothing hidden). Review notes: "Browser > any page > the host row > Request Desktop Site / Text Size, per site". The user agent still claims to be Safari for the OS, as before; nothing here pretends to be another app or another vendor's browser. Nothing in the diff changes the content-blocking rules, the link policy or the Agent's safety rules.
- **Safety.** A site setting does not change what the Agent may do: ask, auto and Your step work on the page as rendered, in either layout.

## 9. Build tasks

Every build is at most 300 production lines. **Tests first, inside each task**: the failing tests and an edge-case list come first on the same branch, then the code that makes them green; an assertion is never weakened. Simulator builds and tests run through `scripts/remote-test.sh`; speed numbers through `scripts/ios-perf.sh`; the phone only through `scripts/device-check.sh`.

| # | Task | Production lines | Tests first (edge cases) | Depends on |
|---|---|---|---|---|
| DS1 | **Model and resolver.** `SiteView`, `AppSettings.siteViewOverrides` (+ coding key, `decodeIfPresent`), `SiteViewPolicy` resolver (host walk to parent, `isPad` default flip, content mode, user agent from `LinkPolicy.userAgent`, zoom), and `AppModel.siteView(for:)` / `setDesktop(_:on:)` / `setTextPercent(_:on:)` that remove the entry at defaults | about 110 | exact host; `www.`; subdomain inherits parent; a setting on a subdomain wins; iPhone vs iPad flip; 100% and no flip removes the entry; unknown preset value is clamped to the nearest preset; old `state.json` without the key loads; encode/decode round trip; no host (`nil`, `about:blank`) returns the defaults | none |
| DS2 | **Apply on navigation.** Switch the delegate to the `preferences:` variant; set content mode and `customUserAgent` for main-frame http(s) navigations before `decisionHandler`, and `pageZoom` in the existing `didCommit`, writing only on change; reset to defaults for a host with no setting; reload on a mode change. **First test: the User-Agent header the UI-test server sees** (and the viewport width the page reports) for a site with and without a setting; fall back to cancel-and-reload only if it fails (section 5) | about 90 | first request already desktop; zoom is set at commit and the old page keeps its own zoom until then; a navigation from a 150% site that ends in `.cancel` keeps the current page at 150%; redirect keeps the setting; back/forward across two sites applies each site's; a site with a setting then a site without goes back to defaults; subframe and pushState untouched; `javascript:`, `about:` and `data:` URLs untouched; agent-driven `load()` gets the same result; the existing link-policy cases still pass unchanged | DS1 |
| DS3 | **Menu rows.** `SiteViewMenuItems` in the site submenu (ordinary and forum menus), Request Desktop Site / Request Mobile Site toggle, Text Size submenu with the preset picker, identifiers `menuToggleDesktopSite` and `menuTextSize`, strings (English; zh-Hans and zh-Hant in the same task, as every string) | about 110 | rows present on an ordinary page and on a forum page; absent without a host; the toggle reloads and the page reports desktop width; picking 150% changes the page's reported zoom (`devicePixelRatio`/`innerWidth`) with no reload; picking 100% removes the entry; a second tab on the same host keeps its layout and zoom until it navigates or reloads, then loads with the setting; VoiceOver labels; `.accessibility5` is hittable; screenshots light, dark, iPhone, iPad | DS1, DS2 |
| DS4 | **Settings list and docs.** Extend "Sites with their own setting" over both dictionaries (row line, swipe removes every override of the host, footer), `DEVELOPMENT.md` and `ARCHITECTURE.md` lines, the App Store review notes, a strings check | about 80 | a host with only a size shows only "Text 125%"; a host in both dictionaries is one row; swipe clears both; the list is hidden when both are empty; a Settings reset clears the new field; the `ios-perf.sh` before/after numbers are pasted | DS1, DS3 |

Total about 390 lines in four builds; the largest is about 110. Order: DS1, DS2, DS3, DS4.

## 10. Open questions (each with a recommended answer)

1. **Does the iPad get "Request Mobile Site"** (the inverse), or only iPhone gets a row? Recommended: yes, one stored flag, two labels (section 4): an iPad in a narrow window or Split View often wants the phone layout, and a switch that is missing on iPad would be a gap Safari does not have.
2. **Text size by `pageZoom` (scales the whole page like browser zoom) or by a text-only scale?** Recommended: `pageZoom`: public API, one property, set at commit, no script. A text-only scale needs a private WebKit setting or an injected style and a reflow after paint; both fail the speed rule or the public-API rule. The cost: images and layout scale together, as in Safari's Page Zoom.
3. **A global default (a Settings > Browser "Request desktop site everywhere" and a global text size)?** Recommended: not in v1. The brief asks for per site; a global one needs its own screen and its default interacts with the iPad flip. The data model has room (`flipsContentMode` per host does not preclude a global field later).
4. **Should `siteViewOverrides` sync with iCloud?** Recommended: follow `appLinkSiteOverrides` exactly; the build checks what `AppSettings` does today and adds nothing special. If `AppSettings` is device-local, so is this. (The device-relative flag in section 4 makes a later sync safe.)
5. **Scale pages from the system Dynamic Type size automatically?** Recommended: no. It changes every page for everyone, can break layouts, and it is a different feature; the per-site control covers the need.
6. **Does a site-submenu setting apply to the whole registrable domain or only the host the person was on?** Recommended: the host and its subdomains (the parent walk), exactly like "Open links in apps on this site"; a setting made on `example.com` covers `m.example.com`, one made on `m.example.com` stays there.
7. **If `customUserAgent` set in `decidePolicyFor` turns out to apply only from the next request** (section 5), is one extra request for a first navigation acceptable? Recommended: yes, only for a site with a setting, only when its mode differs from the web view's current one, through the existing `.reloadInPlace` pattern; measure in DS2 and report the number.

8. **iPad Request Mobile Site: send the iPhone user agent or an iPad-mobile one?** Recommended: reuse `LinkPolicy.userAgent(isPad: false)` (no new string to maintain, content mode `.mobile` gives the phone layout either way); revisit only if a site misbehaves on iPad with it.

## Not checked

- Desktop mode and layout width (measured in DS3, iOS 27.2 simulator, iPhone): a page's `innerWidth` is the same in mobile and desktop mode (402 with `width=device-width`, 980 without a viewport meta), so the DS3 test proves the mode through `navigator.platform` (it changes) and the User-Agent header, not the width.

- Real device (iPhone 13): not touched; the screenshots are simulator evidence from the G1 run.
- Dark and iPad captures of the built submenu: the boards draw them; DS3 captures all four.
- The exact moment `customUserAgent` takes effect inside `decidePolicyFor` (section 5, the first DS2 test) and whether `AppSettings` syncs (question 4): both are answered in the build, not guessed here.
