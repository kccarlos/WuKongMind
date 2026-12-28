# Ask before page data goes to another site

Status: **design for review, nothing built on iOS yet** (task A5d, the A5 design). One screen, the smallest version: the board "CrossSiteAsk" of the unified design canvas (`design/unified-canvas/CrossSiteAsk.dc.html` and `CrossSiteAskDark.dc.html`, a new section at the bottom of `canvas.json`, see [design/README.md](design/README.md)). PNG exports follow once the owner approves the boards.

Owner (plan): "Ask before data leaves the site. In Auto, a send of page data to another site asks first; 'Allow for this task on this site'. Uses the P0-2 cross-site cases." Owner 2026-12-08: "yes" to drafting this design now.

Reference, ported not invented: `callLeavesPageSite`, `grantSiteOfCall`, `grantIsPlaintext`, `taskGrantKey` and `sameSiteAndPort` in `Extension/src/shared/tools/action-class.ts` and `tool-registry.ts` (#319 Auto asks before sending data to another site; #329 Allow for this task on one site; #331 the cross-site `http_request` card says what goes where); the redirect guard in `Extension/src/background/tools/outside-page-tools.ts`, `http-client.ts` and `dnr-redirect-guard.ts`; the Chrome card in `Extension/src/sidepanel/views/ConfirmationCard.ts`. Where this doc and that code differ, the code is right.

## Today on iOS

- One global switch, **Confirm before writes** (`agentConfirmBeforeWrites`, **on** by default, `Models.swift`). On: `confirmationFor` in `ToolRegistry+Network.swift` asks before every `http_request`, same site or not, GET included. Off: `http_request` to any site, with no cookies, runs unasked.
- Only one cross-site case always asks: `http_request` with the person's cookies to another site ("Send a request to X using your login there?").
- `wukong.fetch` inside `run_js` refuses another site when the switch is on; with it off, it may reach any site (`scriptFetch`, `AgentNetworkTools.swift`). `navigate`, `tabs` and the voice browse tools never ask today (no gate in them).
- iOS has no Auto/Ask mode and no per-site rules. So "in Auto" becomes: **in every setting**, as in the extension where the cross-site ask applies in both Auto and Ask. With the default (on) the new card mostly improves a card that already shows (it names the receiver and the data); the new asks are for `run_js`, `navigate`, `tabs` and a person who turned the switch off.

## What counts as page data leaving the site

The rule is the extension's, unchanged: a call **leaves the page's site** when it could send something to a site that is not the page's own, or once the run has read beyond the page. "Same site" is `sameSiteAndPort`: same scheme, same port, same registrable domain. Reading the page stays free; only a send is judged.

| iOS tool | Asks when | Notes |
| --- | --- | --- |
| `http_request` | The URL is not same-site-and-port with the tab's page, **or** it is same-site but a query or fragment names another site (an open redirect), **or** the run has read beyond the page. | A same-site GET stays free; a same-site write (POST, a body, a Cookie header) is the ordinary write card, not this one. With cookies to another site, the existing login card keeps its own wording and is never grantable. |
| `run_js` | The code may send off the page, **or** the run has read beyond the page. | **iOS differs from the extension here.** The extension's isolated world is fenced by a CSP to the page's own origin, so `runJsMaySendOffPage` ignores `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource` and `sendBeacon` there. iOS's isolated world is exempt from the page CSP and only `wukong.fetch` is hooked (`AgentBridge.swift`), so a plain `fetch` to another site would go unseen. iOS therefore judges `run_js` in **both** worlds with the extension's page-world branch (`codeMaySendOffPage(code) \|\| classifyCode(code) === 'write'`) and never the fence swap. A script that only reads the DOM never asks. The send is judged on the code text before it runs; no page injection. |
| `navigate`, `tabs` (open, with a URL) | The URL is http(s), not same-site-and-port, and was **not offered** to the Agent (not in the person's prompt, a page it read or the tab list); after a read beyond the page, any URL not offered. | A link the person or the page gave is not a send. A URL the model built itself can carry data in its path or query. | A same-site URL whose path, query or fragment names another site (an open redirect) leaves too, even when offered (`goesThere` in `callLeavesPageSite`).
| `page_tool_call` | Not as a cross-site send by itself: it has no URL argument and runs on the page the person is on. | It keeps today's rule (an ordinary write card under Confirm before writes, or a Your step on a checkout or consent page). Like every tool that acts on the page (it is not page-free in `siteTargetsOfToolCall`), after a read beyond the page it asks, with the page's host as the receiver. |
| `open_link` (voice, no longer declared) | Never alone: the link is the page's own `href`. After a read beyond the page it asks, with the link's host as the receiver. | Same as the extension's click: a link click follows the page's own href. |
| `browse_open`, `browse_focus` (the Agent), `browse_move` (voice), `open_page`, `read_post` (no longer declared) | Like `navigate`: asks only for a URL that was not offered, or after a read beyond the page. | They take ids or URLs from lists the Agent was offered, so they usually pass. |
| `find_site`, `show_cards`, `open_chat` | Never. | They open nothing. The addresses `find_site` gives count as offered: the user's own sites, and the app's fixed list of well-known sites (`WellKnownSite`, matched by exact name), whose addresses are constants and carry nothing from a page. Its web search address counts only when the user's request has the same words. An address the Agent writes from memory still asks. |
| `script_save`, `script_update` | A `match_rules`, `connect` or `test_urls` host is not the page's site (`siteTargetsOfToolCall` adds them as targets), or the run has read beyond the page. | Today an approval card shows unless **Save scripts without asking** is on, and then nothing asks, so a script saved with `connect: ["evil.example"]` could send data later. The cross-site ask applies even with that switch on. Never grantable (a script outlives the run). |
| Read tools (`read_page`, `tabs` list, forum reads) | Only after a read beyond the page **and** only when they send free text (a search query) or a URL/id not offered. | Same as `readSendsSomething`. |

**An address the user said** (iOS). A bare host in the user's own words ("open bbc.com", also right against Chinese: "打开bbc.com看看") counts as offered for its home page over https, with "www." or without. No other subdomain, path or query is covered, and a host named on a page gets no such reading.

**Same-site `run_js` that only reads.** A same-site `run_js` that passes the token accept-list plain-read check skips the cross-site ask, since it cannot write or send (decided for A5b3, 2026-12-08).

**Read beyond the page.** The run flag `readBeyondPage` is set when a tool result brought in content from another site or another tab than the one the run started on. It makes every later send ask, wherever it goes, and makes the call **ungrantable** (what was read there could leave with it).

**Redirects.** A request that went ahead unasked as same-site must not be carried to another site: a hop to another site fails with the extension's "redirect left the site" error. A request that went ahead on a grant stays on the granted site, and on https if the grant was made over https.

### Rows: reuse and extra

The shared table [safety-fixtures.json](safety-fixtures.json), group `crossSite`, covers only the same-site judgement (10 rows: subdomain, scheme, port, lookalike domain, `co.uk`, `github.io`, a non-URL). iOS will load it unchanged (the file's own `_about` says so; the loader does not exist yet). **Gaps found:** `AgentSite.sameSite` compares registrable domains only: it ignores scheme and port, and its two-level-suffix list (`co`, `com`, ...) does not know shared suffixes such as `github.io`, so `alice.github.io` and `bob.github.io` come out as the same site where the shared row says false. Build 1 fixes all three, and the fixture must pass unchanged. No Swift test loads the table yet; the iOS test will. The audit code has no cross-site logic.

The build adds a second group `leavesSite` to the same file (tool, args, `pageUrl`, `readBeyondPage`, offered URLs, expected true or false). Its expected values are **produced by running the extension's `callLeavesPageSite`**, not written by hand, and `safety-fixtures.test.ts` runs them there too, so the two platforms cannot drift. Rows needed, one per line:

1. `http_request` GET, same site and port → stays.
2. `http_request` GET, another site → leaves.
3. `http_request` POST to the page's own site → stays (a same-site write is the ordinary write card).
4. `http_request` POST to another site → leaves.
5. `http_request` GET same site, query `?next=https://evil.example` → leaves (open redirect).
6. `http_request` GET same host, other port → leaves.
7. `http_request` GET same host, `http` against an `https` page → leaves.
8. `http_request` GET, `www` against `api` subdomain of the same site → stays.
9. `http_request` GET same site with `readBeyondPage` → leaves.
10. `navigate` to another site, URL offered in the prompt → stays; not offered → leaves; `about:blank` → stays.
11. `navigate` same site, after `readBeyondPage`, URL not offered → leaves.
12. `run_js`, both worlds: a `fetch` to another site, a DOM-only read, `wukong.fetch` to the page's site. Code strings come from the cases in `Extension/test/unit/agent-mode.test.ts`, `allow-for-task.test.ts` and the `f54-auto-cross-site-ask` e2e spec. **Expected values are the page-world branch's, not the isolated-world ones: the table marks these rows `iosOnly` (isolated `fetch` to another site → leaves on iOS, stays in the extension), so the vitest side checks the extension's own value and the Swift side the iOS value and the two cannot agree on the wrong answer.**
13. A read tool carrying a search query, before and after `readBeyondPage` (cases from the same files).
14. `page_tool_call` → stays (no URL); leaves after `readBeyondPage`.
14a. `navigate` to an offered same-site URL whose query names another site → leaves.
14b. `script_save` with `connect: ["other.example"]` → leaves; with only the page's own site → stays.
14c. Rows for iOS-only tools: `tabs` open with a URL, `open_link`, `open_page`, `browse_open`, `browse_move`, `browse_focus`, `read_post`. The extension has no such tools, so nothing can be generated: the build 1 author writes them by hand from the table above, marked `iosOnly`, and the two-sided review checks them against it.
15. Grant key rows (separate group `grantKey`): https grant does not cover an http call; http grant covers https; two sites in one call → no grant; `readBeyondPage` → no grant; same-site-only send that leaves → no grant.

## The ask card

The board shows the smallest version, in the Agent drawer's conversation under the tool row "Asking first":

- **Tool row** "Asking first" with the receiving host as its second line (never the body).
- **Card** (the M3 confirmation card's shell, `surface`, hairline edge, `radius-lg`): kicker "Another site"; heading **This sends data to tripnotes.example**; one line "You are on news.example. tripnotes.example is a different site and will receive:"; a **preview** box with the method and URL once and a cleaned, cut preview of what is sent.
- Three buttons, each at least 44 pt: **Allow once** (primary), **Allow for this task on tripnotes.example** (secondary), **Don't allow** (quiet). The composer shows "Waiting for your answer"; **Stop** is the composer's ring and cancels the card.

**Who receives what.** The receiver is the destination's host (for `run_js`, every host the code names; more than one shows "several sites" and offers no grant). What is the preview, built like the extension's `sendPreview`: the method and URL, then the body cleaned (no markup, no invisible characters), query secrets redacted with the same rows as `safety-fixtures.json` `sensitiveQueryKeys` and `redactUrl`, cut at 200 characters. A cookie or Authorization header is named ("with your login there"), never its value. For `run_js` the preview shows the first lines of the code, cut, as plain text. Page text in the preview is data, never a link.

**What the Agent sees.** Allow (once or for the task): the call runs. Don't allow: the extension's declined result, `isError`, marked declined, so it does not retry the same send.

## The grant: "Allow for this task on this site"

Ported from #329, one run, nothing stored.

- **Key:** run id, action class, kind (page actions, requests, or another tool on its own), the destination's `siteRuleKey` (its registrable domain), and whether the call may travel over plain http. One way: a grant made over http also covers https; one made over https never covers http.
- **Scope:** only calls with that kind to that site in this run. Redirects stay on that site (and on https): `AgentHTTPClient` already strips cookies on cross-site and https to http hops (`perform`/`validateScriptHop`); build 3 reuses that and adds only the off-site refusal. After Allow once on a `run_js` card, `scriptFetch` still refuses another site while Confirm before writes is on (the person was asked about the script, not about each request); that refusal stays, so a script that needs another site uses `http_request`, which asks with its own card. It covers the cross-site card and, for that site, the ordinary write card, so one answer settles it. Under the extension's site rules an Ask or Block rule beats a grant; iOS has no site rules, so none applies.
- **Ends:** when the run ends, Stop, a new run, or the app is closed. In memory only: never in `state.json`, never in the audit log as a setting; the audit log records "allowed for this task" with the host.
- **Never grantable** (the extension's list): a call after a read beyond the page; `run_js` that may send off the page (the destinations are unseen); a call with two sites or none; a grant on a call that leaves while its only visible site is the page's own (it goes somewhere unseen); script saves; Your step; the cookie ("using your login") card. These cards show **Allow once** and **Don't allow** only.
- **Shared suffixes** (`github.io`, `co.uk`) are never a grant site: one grant must not cover every subdomain owner.

With the drawer closed the card comes up over the page by itself, and another page or a closed tab makes the request void: [design-unified.md](design-unified.md), "The card over the page".

## One card per call: Confirm before writes and Your step

The order is fixed, and the first that applies is the only card:

1. **Your step** (design-your-step.md): payments, consent, passwords, codes. The call never runs. No cross-site card, no grant.
2. **Script save** with an off-site host: one card. Build 3 merges the cross-site line ("will be able to send data to tripnotes.example") into the existing script approval card, so a save never shows two cards, and it applies when Save scripts without asking is on.
3. **Cookie to another site** ("using your login there"): its own card, no grant.
4. **Cross-site send** (this design). A granted site goes ahead.
5. **Confirm before writes** (the existing write card), for same-site writes only. With the switch on, a cross-site send shows the cross-site card **instead of** the write card, never both. With it off, same-site writes stay free and a cross-site send still asks.

Unchanged: the Your step card, the write card text, the setting's name and default.

## Speed

The judgement runs **only when the tool call arrives**, on the call's arguments, the tab's live URL and two in-memory sets (offered URLs, the run flag). It is URL parsing and string tests: no page injection, no extra `evaluateJavaScript`, no content blocker, nothing at page load, tab switch or scroll. `readBeyondPage` and the offered-URL set are updated from tool results already in hand, with a cap on the set (the 500 most recent URLs). The card is made on the main actor, like every confirmation.

## Wording, VoiceOver, Dynamic Type

All fixed strings in English, 简体中文 and 繁體中文, with translator comments; hosts and previews are never translated. The card is one container, label "Asking first: this sends data to tripnotes.example", identifiers `agentCrossSiteCard`, `agentCrossSiteOnce`, `agentCrossSiteTask`, `agentCrossSiteDeny`. One announcement when it appears ("This sends data to tripnotes.example, another site. Allow once, allow for this task, or don't allow."); focus stays. Text styles only (headline, footnote, body semibold, preview in caption monospaced); the preview wraps, buttons wrap to two lines at accessibility sizes, 44 pt minimum. Reduce Motion: nothing animates.

## Build tasks

Four tasks of 150 to 300 lines each, slotted as T7 to T10 in the plan's agent-core order after A2 (named build 1 to 4 here; if those ids are taken, they follow T10); each leaves one small test of the real thing. Safety changes need two-sided review.

- **Build 1 (T7) Judge and fixtures** (~250 lines): `sameSiteAndPort` for iOS (`AgentSite` gets scheme, port and shared-suffix handling), the `leavesSite` and `grantKey` groups in `safety-fixtures.json` generated from the extension and run by its vitest, and the Swift `CrossSiteJudge` (the iOS tools' branches of `callLeavesPageSite`, `grantSiteOfCall`, `grantIsPlaintext`). Test: every fixture row passes unchanged on both sides.
- **Build 2 (T8) Run state** (~200 lines): `readBeyondPage`, the offered-URL set and the run's in-memory grant set, set from tool results and cleared when the run ends. Test: a recorded run that reads another tab turns later same-site sends into asks, and the grant set is empty after Stop.
- **Build 3 (T9) Gate and wiring** (~300 lines): `AgentConfirmationGate` gets the three-answer cross-site confirmation; `ToolRegistry` asks before `http_request`, `run_js`, `navigate`, `tabs` and `script_save`/`script_update` in the order above (one card per call), the redirect refusal for granted and unasked same-site requests, the redirect hop check in `AgentHTTPClient`, the voice browse tools. Test with recorded tool calls: no request reaches the network before an answer; Allow once runs; Allow for the task runs the second call to the same site without a card; Don't allow returns the declined result; a Your step call shows only its own card.
- **Build 4 (T10) Card, strings, UI test** (~200 lines): the `AgentCrossSiteCard` view in light and dark, preview builder with redaction, VoiceOver, Dynamic Type, en/zh-Hans/zh-Hant strings. UI test: a local fixture page whose script posts to a second local host: the card appears, the preview has no secret, Allow for this task skips the second card.

Device check via `scripts/device-check.sh` only, after build 4.

## Not in this design

Code, a per-site rules screen, a stored allow-list, a change to the Your step card, a new Settings switch (the extension's Auto/Ask split does not exist on iOS), and notifications.
