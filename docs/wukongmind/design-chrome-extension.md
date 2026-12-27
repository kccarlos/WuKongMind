# Chrome extension design: same system, desktop posture

Status: proposal, 2026-12-03. Applies to `Extension/` only. The iOS app is unchanged.

## Why

The extension ports the iOS layout almost one to one: 44px round buttons, a mic as large as send, a horizontally scrolling chip row, always-visible answer actions, a mascot filling half the empty panel, and a setup banner on top of every page. That posture fits a thumb on a phone. In Chrome the user has a mouse, a keyboard, many tabs, and the page itself right next to the panel, and the panel is a narrow column (320 to 600px, user-resizable) that shares the screen with the page.

DiscourseCopilot (Forumind for Chrome) already solved most of the desktop posture for the same audience. We take its structure and density, and keep WukongMind's look.

## What stays (from the WukongMind design system)

Everything in [design/design-system](design/design-system/README.md) that is about identity:

- Four colours and their meanings: ink for structure, gold for the Agent and the one primary action, jade for website content, cinnabar only for stop and errors. No gradients. Text on gold is `on-gold`.
- The gold ring and its six states as the Agent's single signature. No sparkle icon.
- Seals (`radius-sm`) for chips and badges, `radius-md` for buttons and fields, `radius-lg` for cards. Hairlines, not shadows; shadows only for things that float.
- Warm paper and lacquer-black grounds, system fonts (mono for machine things), copy rules ("just ask", short and plain, failure is said in a sentence, sentence case, no exclamation marks), three languages.
- Motion rules: only live signals and short cause-and-effect transitions, 250ms or less, Reduce Motion honoured.

What does not carry over: the 44pt touch-target rule, iOS Dynamic Type sizes, and SF Symbols as the icon source (use equivalent outline stroke icons).

## What changes: the desktop posture

### 1. Density for a pointer

| | iOS today | Extension |
|---|---|---|
| Body text | 17px (`body`) | 13px; answers read at 14px |
| Conversation text | 15px (`subheadline`) | 13px |
| Secondary text | 13px (`footnote`) | 12px |
| Buttons, fields | 44px | 32px; 28px compact; 36px for the single primary action |
| Icon buttons | 44px round | 28px square hit area, 16px icon, `radius-md` |
| Composer send / mic | 44px round, side by side, equal | Send is a 28px gold ring button inside the composer. Mic is a 16px icon button beside it, secondary |
| Panel margins | 16px | 12px |

Add a desktop token layer (`--wk-desktop-*` or a `[data-density="desktop"]` scope) on top of the shared tokens instead of editing the shared values, so the iOS mapping in `tokens.json` stays true.

### 2. The header names the page, not the app

Borrowed from DiscourseCopilot. The top row shows where you are: a site tile (the existing `forumPalette` tile colours, or the favicon), the site name, and the host. On the right: the ring (Agent state), history, settings. Remove the large "WukongMind" wordmark from the working panel; the brand lives in the ring, the colours, onboarding and the store listing.

Below the header, a compact page card: kind of page ("Topic on Discourse Meta", "Article", "Hacker News story"), the page title, and at most two actions that fit this page (for a thread: Summarize, Ask the forum; for an article: Summarize, Make it readable). The primary one is gold, the other secondary. One line under them: "Runs in the background. You can keep browsing." This replaces the horizontally scrolling suggestion row as the main entry. How the actions are chosen is in [Suggestions](#9-suggestions).

### 3. Setup and permission states own the panel, once

- No permanent banners. "Allow User Scripts" appears only when the user (or the Agent) is about to save or run a site script, inline in that flow, with the button that opens the extension's details page. The raw extension ID is never shown.
- Missing access to a site is a full-panel state like DiscourseCopilot's: what was found ("Discourse forum found"), one sentence on why, three numbered steps, one gold button "Allow access to <host>", and "Only this site. You can remove access anytime in Settings."
- First-run provider setup happens in the panel: a short radio list (Chrome built-in AI, OpenRouter, OpenAI, Anthropic, Local), "More providers", key field with Show, model prefilled, "Test & save". A "Not set up" seal in the header until done. Settings remains the place for everything else.
- The empty state keeps the mascot, at 64px, above one line and the page card. It no longer fills half the panel.

### 4. Answers as cards with their own controls

Borrowed from DiscourseCopilot's agent answer:

- Each run is a card: the question as the title, a site seal, and a meta line "6 steps · 4 sources · 20m ago".
- Steps fold into one row ("6 steps · 4 sources", ring turning while working); expanded, each tool row is one line with an ink icon and its result count.
- Citations stay jade seals (`[1]`). A "Sources · 4" list under the answer, each with an open-in-tab icon. Clicking a citation scrolls the page to that passage and highlights it when the source is on the current page.
- Actions sit in one compact row of icon buttons with labels on hover: Copy, Read aloud, Keep, Report. On narrow widths only icons. No full-width stacked text buttons.
- **Keep** saves the conversation from History cleanup (as Forumind's kept topics): a bookmark toggle (`aria-pressed`, label "Keep conversation") that sets the conversation's `kept` flag. Settings → Sync & Backup → Keep conversations is Forever by default, so nothing is deleted until the user picks 7, 30 or 90 days. The choice is per device (local storage, not synced or backed up), because Keep flags and the open conversation are local. With a limit, History cleanup deletes conversations not updated for that long. It runs when the service worker starts and once a day (`chrome.alarms`), and never deletes a kept conversation, the one the side panel shows, or one with work queued or running. Kept conversations show a "Kept" mark in History, can be un-kept there (with a limit set, un-keeping one older than the limit says that cleanup will remove it), and open and continue like any other.
- A follow-up field scoped to the answer is optional; the main composer stays the default.

### 5. A keyboard-first composer

- Enter sends and Shift+Enter adds a line (both exist today, IME-safe). Add: Esc stops a run (or closes a popover), ↑ in an empty composer edits the last question. A one-line hint under the composer the first few times: "Enter to send · Shift+Enter for a new line".
- Context and model live in the composer, as in DiscourseCopilot: a scope seal ("This page ▾" / "Selection" / "This page + 2 tabs"), and a model seal ("Anthropic · claude-sonnet-5 ▾"). Token budget is shown only in Developer Mode.
- `/` opens a command menu with the page's suggestions and common actions (summarize, make dark, hide distractions, read aloud, save as script). This replaces the scrolling chips; two contextual suggestions can still show as seals above the composer when the composer is empty.

### 6. Entry points that only a desktop browser has

| Entry | Behaviour | Needs |
|---|---|---|
| Keyboard shortcut | Opens the panel and focuses the composer. No default key (fixed keys clash with sites' own shortcuts); onboarding and Settings show how to set one in `chrome://extensions/shortcuts` | `commands` in the manifest |
| Right-click on a selection | "Ask WukongMind", "Explain", "Summarize", "Translate". Opens the panel with the selection as context | `contextMenus` permission |
| Right-click on a link | "Summarize this link" (reads it in the background) | `contextMenus` |
| Selection as context | When the page has a selection, the scope seal switches to "Selection (120 words)" | already possible with page-bridge |
| Pick an element | A crosshair button in the composer: hover highlights elements on the page (dev-tools style, gold outline), click attaches "this element" to the request. "Hide this", "make this sticky", "what is this table" | page-bridge overlay |
| Other tabs | `@` in the composer lists open tabs; picked tabs join the context ("Compare with @HN thread") | `tabs` (already granted) |

### 7. History as Activity

DiscourseCopilot's Activity view fits well: tabs for Tasks and Saved, site filter seals, a search field, items grouped by site with "This site" marked, each item showing title, site, a meta line and a two-line excerpt. It replaces the current history list.

### 8. Settings

Keep the full-page Settings but make it a desktop page: a left nav column at ≥ 900px (top tabs below), 32px fields, provider rows as a radio list with status seals instead of six selects in a grid.

### 9. Suggestions

Suggestions come from different sources at different moments, so each is both cheap and useful.

| Moment | Source | Cost |
|---|---|---|
| Page opened, nothing asked yet (page card) | Rules by page kind, extending today's `computeSuggestions` in `src/sidepanel/components/SuggestionRow.ts` (thread: Summarize, Ask the forum; article: Summarize, Make it readable; a broken script: Fix it). Optional: when Chrome built-in AI is available, it refines them in the background, cached per URL | None; no cloud model call per page |
| After each answer (under the answer card) | The model suggests 2 or 3 next steps in the same response | Nearly none; no extra call |
| Any time, `/` | Command menu: rule suggestions, the user's saved prompts, common actions | None |

**Next steps from the model.** The agent gets a `suggest_next` tool it may call once at the end of an answer, with at most three items: `label` (40 characters or fewer, in the user's voice, e.g. "Compare with the HN thread"), `prompt` (the full request sent on click) and `kind` (`ask` or `act`). They show as seals under the answer card; a click sends the prompt, or fills the composer when the label ends with "…". The tool is not shown to the user as a step.

Suggestions are written by a model that has read the page, so a page can try to steer them. Rules:

- A click is the same as the user typing that text. Every permission rule (Ask mode, your step, site Block) still applies to what follows.
- The label is shown in full and the prompt on hover. Nothing runs without a click.
- Suggestions that contain a URL not on the current page, or ask to send data somewhere, are dropped before display.
- `act` suggestions are drawn as secondary seals with an icon, so asking and acting look different.

## Borrowed from nanobrowser

[nanobrowser](https://github.com/nanobrowser/nanobrowser) (Apache-2.0) is a general web-automation agent: it clicks, types and moves between tabs to finish a task. WukongMind's focus is different (reading with citations, forum adapters, saved site scripts, Learn on ask, voice), and those stay. Three of its ideas fit us directly. If we copy code rather than ideas, credit it in `NOTICE`.

### A. Reliable page actions

**Today.** `read_page` returns the page's structure, and every action goes through `run_js`: the model writes code that finds an element by selector and calls `el.click()` or sets `value`. Nothing checks that the element is visible or covered, events are synthetic (`isTrusted: false`), and the result only says the code ran, not whether the page responded. On complex apps this is where runs go wrong.

**Proposal: a deterministic action layer in the page bridge** (`src/content/page-bridge-core.ts`, tools in `src/background/tools/in-page-tools.ts`). No model inside it; same input, same result.

1. **Refs bound to nodes.** `read_page` in `structure` mode tags each interactive element with a short ref (`e12`). The bridge keeps a ref → node map (held by `WeakRef`) scoped to the document it was read from.
2. **Refs fail closed.** A ref from an older document, a detached node, or a ref the model was never shown returns a typed error (`STALE_REF`, `UNKNOWN_REF`) and the instruction to read again. The layer never guesses a different element.
3. **Action tools on refs:** `click`, `type`, `select_option`, `press_key`, `hover`, and `scroll` (the page, or a container by its ref; a read, so no card; its receipt says how far it moved, whether the end was reached and whether new content loaded, so lazy lists are read by repeating it; no user scripts needed). `run_js` stays for what these cannot do, but the prompt prefers the tools.
4. **Actionability checks before dispatch:** connected, visible (non-zero box, scrolled into view), enabled, not covered (`elementFromPoint` at the target point hits the node or a descendant), and stable (same box over two animation frames). A failed check is a typed error that says which check failed, sent before anything happens.
5. **Input that frameworks accept.** Click sends the full pointer sequence (`pointerdown`, `mousedown`, `pointerup`, `mouseup`, `click`) at the element's centre. Typing focuses the field, sets the value through the native setter (so React and Vue see it), and fires `beforeinput`, `input` and `change`.
6. **Retries only before dispatch.** Once an event is sent, the layer does not send it again on its own.
7. **Receipts in three parts:** `dispatched` (the event went out), `reacted` (DOM mutation, focus change or navigation within a short window), and `reached` (an optional `expect` argument held: URL contains, text appears, element gone). The model sees all three, so "clicked but nothing happened" is visible instead of silent.
8. **Fixture pages and tests** for each check: a covered button, a moving element, a disabled control, a React-controlled input, an SPA route change, a cross-origin iframe (reported as not reachable, not guessed).

**Later, optional: precise input.** nanobrowser drives pages through `chrome.debugger`, which gives trusted input events and frame tracking but shows Chrome's "started debugging this browser" bar and a stronger permission warning. We stay with content scripts by default. If sites keep rejecting synthetic events, add a "Precise input" switch that requests `debugger` at runtime (to be verified: that Chrome lets `debugger` be an optional permission), used only for the action tools.

### B. Who decides what the agent may do

**Today.** Global switches in Settings: `agentConfirmBeforeWrites`, `agentSaveScriptsWithoutAsking`, `agentShareCookieValues`, plus the `run_js` confirmation after a cross-tab or cross-site read.

**Proposal: two modes, three action classes, per-site rules, all enforced outside the model** (in `src/background/tool-registry.ts`, before dispatch; no tool call or page text can change them).

| Action class | Examples | Ask mode (default) | Auto mode |
|---|---|---|---|
| Read and move | read, scroll, open a link, switch tabs, summarize | Goes ahead, except a navigation that could carry data to another site (below) | Same as Ask mode |
| Write | submit a form, send, delete, upload, save or update a site script, non-GET `http_request`, sending cookies | Asks first (the existing confirmation card) | Goes ahead on the page's own site; asks before sending data to another site (below) |
| Your step | pay or check out, a password or one-time-code field, granting a permission or OAuth consent, a page `prompt()` | Hands over | Hands over |

- **Asking before data leaves the page's site** (owner decision, eval finding 3 in [extension-model-eval-2026-12.md](extension-model-eval-2026-12.md)). Auto shows the normal card, as Ask mode does, when a call could send data to a registrable domain other than the page's (scheme and port included). One check, `callLeavesPageSite` in `src/shared/tools/action-class.ts`, feeds `decideToolAction` through `ToolSiteContext.leavesPageSite`; a navigation it flags asks in Ask mode too, so Ask is never looser than Auto.
  - **Navigation** (`navigate`, `tabs` open) to another site goes ahead only when its URL was offered to the agent as is: on a page it read (`read_page`, `navigate`), in its tab list, or in the user's prompt. Exact URL, or the same origin and path with nothing added. Any URL the agent built itself asks, so data in a query, fragment, path or subdomain needs the user. A same-site URL whose path, query or fragment names another site (an open redirect: absolute, `//host`, `www.` or a bare host as a query value, also percent-encoded) counts as going there.
  - **Links and forms.** A link click (`a`, `area`) follows the page's own href and goes ahead. A `click`, `press_key`, `select_option` or `type` with submit whose element leads to another site (form action, formaction) asks. A form action that page JS changes after the check is outside this gate; the page can send its own data anyway.
  - **Requests and code.** Any `http_request` to another site asks. A same-site `http_request` that went ahead unasked is refused if it redirects to another site. `run_js` in the page world always asks. In the isolated world its own `fetch` and XHR stay on the page's origin (CSP), so they do not count, but any use of `wukong` other than `wukong.files` does; and in Auto the relay refuses `wukong.fetch` to another site unless the user allowed that `run_js`.
  - **After reading another site or tab**, every call that sends something asks, wherever it goes: navigation to any URL that was not offered (same site included, since a path can carry data), and forum reads that send free text (`search_forum` / `search_comments` / `read_topic` query, category, dates), a `url` that was not offered, or a `topic_id` (3 or more characters) that did not appear in the prompt or in a page or forum result read on the page's own site; never another tab or site and never the tab list (even a short id can carry a code to a forum the attacker runs). `OfferedContent` in `src/background/offered-content.ts` keeps these sources (the agent's http URL also matches an offered https one, since Chrome upgrades HSTS sites such as reddit.com; an http read counts as the https page's own site, but an https read stays beyond an http page of the same domain), each under the URL the result reports (the page actually read, where a navigation ended). The agent loop also re-reads the page context from the tab's committed URL when a click, key, choice or submit reports that the tab moved, and again before each later call until the reported destination commits; a pending URL, which the page may cancel, never becomes the page context. Before such a read, forum tools need no check: their `url` reaches only fixed hosts (Hacker News, Reddit) or the forum that is open.
  - Reads (`read_page`, `cookies_get`, …), local tools (workspace files, `notify`) and hand-overs never count. Site rules are unchanged: Block refuses, Ask asks, and Allow skips the card only on the page's own site.
- **Allow for this task on a site** (eval finding 10). The write card offers a third button besides Allow and Don't allow that says what it covers: "Allow typing, clicks and form submits on example.com for this task" (`click`, `type`, `select_option`, `press_key` together), "Allow requests to example.com for this task" (`http_request`), or "Allow this action on example.com for this task" (any other tool, on its own). For the rest of that run, calls of the same kind and action class whose every target is on that registrable domain go ahead without the card. The grant lives in memory on the run's budget, keyed by (run id, action class, kind, site, transport); it is never stored or synced and ends when the run ends, is stopped, or a new task starts (a new run has a new id and an empty budget). `grantSiteOfCall` in `src/shared/tools/action-class.ts` names the one site a call can be granted for, and `decideToolAction` looks the grant up; nothing else consults it. The transport is one way, as the off-site check judges owners: `grantIsPlaintext` marks a call that may travel over plain http (an http target or element URL, or an http URL named in a query); a grant made over https covers only calls that stay on https, and a request that runs on it refuses a redirect down to http, while a grant made over http also covers the same site upgraded to https.
  - The site is the destination: the one registrable domain shared by every URL the call acts on, its element's link or form URLs, the tab's live URL, and every site named in the query or fragment of its URL or element URLs (an open redirect such as `/out?to=https%3A%2F%2Fother.example`). A call that touches two sites, has no site (blob:, file:, every site), may send data anywhere (`run_js` that may send off the page) or saves a script names no site, so it is never granted and its card has no third button. A call that leaves the page's site while the only site it shows is the page's own (a path or bare-host redirect) names no site either. Nor does an Enter (`type` with submit, `press_key`) that sends a message, or whose effect only the page's own code knows (`enterActOf` in `send-facts.ts`): it asks each time. An Auto card for data leaving the page can therefore be granted only for that exact destination, and an `http_request` that goes ahead on a grant is refused if it redirects off the granted site.
  - It never covers a Block rule (refused first), a site Ask rule (asks every time), Your step and hand-overs (their own card), cookies sent to another site or read (`cookie_cross_site`, `cookies_get`: asked every time), any call once the run has read another site or tab (what was read there could leave with it), or WebMCP tools the site itself declares; those cards never offer it.
  - **Residual.** A redirect target encoded opaquely (base64 in `?u=…`, say) or hidden server-side behind a granted site B is invisible to the open-redirect check (`namedInQuery`). For `http_request` the runtime redirect check still refuses a hop off the granted site (or down to http from a grant made over https). For `navigate` on a grant for B, the browser follows B's own redirect. Data still goes only to a site the user granted; this is the same limit the off-site check (`callLeavesPageSite`) has.
  - Only the live card offers it. The offer is not written to session storage, so a card restored when the panel reopens or after a service-worker restart shows only Allow and Don't allow, and a third answer that arrives for a parked card counts as plain Allow.
- **Your step** has no Approve button. The agent stops and shows a card: "Your turn: enter your password on the page, then press Continue." The agent never types into those fields.
- **Hand-over:** the model can ask for a Your step itself with `ask_user_step` (a code it does not have, a CAPTCHA, a payment confirmation). The same card shows "Your turn: do this step on the page, then press Continue." with the model's short instruction under it as plain text (at most 160 characters; links, bare domains, emails, phone numbers and markup removed) and our own fixed line: "Do this on the page itself. WukongMind never asks you to type a password, PIN or code anywhere else or to send it to anyone." At most 3 hand-overs per run. Only that tool call opens it; page text cannot, and page text that copies the trusted note label is shown inside the block as "Tool note (quoted from the page):". After Continue, and for every Your step and decline, the model gets WukongMind's result as a trusted tool note outside `<untrusted_web_content>`; page text stays inside it.
- **Per-site rules** in Settings → Sites and in the This page popover: Allow (goes ahead in both modes), Ask (asks in both modes), Block (the agent does not read or act on the site).
- **Classification is deterministic and best effort; enforcement is strict.** Signals: the target element (submit buttons, `type=password`, `autocomplete` values `cc-*` and `one-time-code`, `form` with a payment `action`), button and link text in all three UI languages ("Pay", "Buy", "Delete", "Send", "支付", "购买", "删除", "发送", …), checkout-like URLs, and the tool itself (`http_request` method, `script_save`). When unsure between read and write, treat it as write.
- **Migration:** `agentConfirmBeforeWrites: true` becomes Ask mode, `false` becomes Auto. `agentSaveScriptsWithoutAsking` becomes a per-site Allow for script saves, or stays as a separate switch if that reads clearer in Settings.
- The mode lives in the composer's model menu ("Ask before changes / Act on its own") and in Settings, so it is visible while working.

### C. Show which tabs the agent is working on

- **Gold edge.** While the agent acts on a tab, a 2px `gold` inset border is drawn around that page by the page bridge: `pointer-events: none`, removed for screenshots, no pulsing (the panel's ring already shows that work is in progress, per the motion rules). A setting turns it off. This also gives the brand's gold band a natural place on the page.
- **Tab groups for tasks that open tabs.** When a run opens tabs, they go into one Chrome tab group titled with the task, in yellow (the closest group colour to gold). When the run ends the group stays until the user closes it, with a "Close tabs" action on the result card. Needs the `tabGroups` permission, requested the first time it is used.
- **The run card names its tabs.** "Working on: Hacker News · GitHub" as small seals in the card's meta line; clicking one switches to that tab.
- **Several runs at once** (each in its own group) come after the first two; today one run at a time per panel is fine.

## Borrowed from page-agent

[page-agent](https://github.com/alibaba/page-agent) (MIT; its DOM extraction and prompt come from browser-use, also MIT) is an agent a website embeds with one script tag. Its safety layer is thin, so we take its page reading and acting, not its loop. It gives section A above a concrete implementation:

- **An `interactive` mode for `read_page`.** One line per element, `[35]<button aria-label=Submit>Submit />`, indented by nesting. An element counts as interactive by tag and ARIA role, and also by computed `cursor: pointer` and a top-layer hit test, so `div` buttons are found (today's structure summary lists controls by CSS selector and misses them). Elements that appeared since the previous read are marked `*[36]`, which shows the model what its last action changed. Attributes are a short allow-list, values cut to about 20 characters, repeats dropped. Header and footer say "2 pages above, 5 below" and which containers scroll. The numbers are the refs from section A.
- **Its event sequences** for `click` (scroll into view, hit-test the centre for the innermost target, then pointer and mouse events in W3C order, then `click()`), `type` (native value setter plus `input`; for `contenteditable`, synthetic `beforeinput`/`input`, verified by reading the text back, with `execCommand('insertText')` as the fallback) and `select_option` (match by visible text).
- **Status lines from the loop**, marked as WukongMind notes rather than page content: "Page navigated to …", "5 steps left", "2 steps left", and a warning after long waits. Today the step limit is mentioned only after it is reached.
- **A short self-check each step** in the system prompt: did the last step work, what to remember, what to do next. As prompt text only: we keep native multi-tool calling and prompt caching instead of its single forced "macro tool" with one action per step.
- **Show the target before acting.** A brief gold outline on the element about to be clicked or typed into (and on the confirmation card's target when a write needs approval), so the user sees what will be touched. We do not take its full-page overlay that blocks the user's input. Today `click`, `type`, `press_key` and `hover` show it (a 1px gold hairline that fades in once and goes after 800 ms, kept out of screenshots); the confirmation card's target is not outlined yet.
- **The agent's pointer.** An arrowhead on Wukong's staff, drawn in the page (`src/content/agent-cursor.ts`), slides to the element before `click`, `type`, `select_option`, `hover` and `press_key` with a ref, and one ring opens from its tip at the press. The user can follow where the agent is; the model, its tools and their receipts do not change.
  - **Motion:** a straight slide of 120, 180 or 240 ms (under 200 px, under 600 px, farther), with the design system's ease-out: within the 250 ms rule, no curve and no bounce. No wait at all when it is already there, in a hidden tab, or under Reduce Motion, where it is put in place. Other products take 220 to 600 ms and curved paths; each millisecond here is added to every action, so it stays short.
  - **It never changes what an action reaches:** click-through, in a closed shadow root, in the top layer (above a modal dialog), styled through CSSOM (a strict CSP allows it, page CSS cannot override it), and no full-page overlay. The page goes on during the slide, so every check runs again after it, in the same task as the action: an element that moved is followed (three tries in all, the last one without a slide), and one that was covered, removed, disabled or changed is refused.
  - **Stop:** the background tells the page at once. A slide under way ends, the pointer goes and the action is not sent. Leaving the page does the same. The slide is too short to be a veto; it shows what is happening.
  - **When it is there:** from a run's first such action in a tab until the run ends; on a new page it comes in from the right edge, where the side panel is. It is hidden around every screenshot and left out of `read_page` in `html` mode. If the background is gone, it leaves by itself after a minute.

## Site scripts: lessons from Violentmonkey

[Violentmonkey](https://github.com/violentmonkey/violentmonkey) (MIT) is the reference open-source userscript manager, with an MV3 build on `chrome.userScripts`. Our design already does several things better: one registration per script, so `document-start` timing is reliable (Violentmonkey races per navigation); `@require` pinned with integrity checks; strict `@connect` with local-network guards; updates queued for review instead of installed silently; error capture with auto-disable. Keep those. Gaps that real scripts from Greasy Fork will hit:

1. **Values are snapshots.** Every `GM_setValue` re-registers the whole script so the next page load sees the new value; tabs already open never see other tabs' writes. Keep values in the service worker, push changes to matching tabs, re-register at most on a debounce, and then implement `GM_addValueChangeListener` and `GM_getValues` / `GM_setValues`. Effort M.
2. **Page-world scripts get no GM API.** A script that needs both `unsafeWindow` and `GM_*` (the most common pattern) cannot run today. Add a relay: a small `USER_SCRIPT`-world helper that talks to the script in the page world over a private channel, as Violentmonkey's bridge does, with the per-script token kept out of the page. Needs a security review. Effort L.
3. **`GM_xmlhttpRequest` coverage.** Add `responseType` `blob` and `document`, `FormData` and binary bodies, progress events, `context` and `overrideMimeType`. Effort M.
4. **Metadata.** Glob and `/regex/` `@include` (common on Greasy Fork; today they are dropped), `@resource` pinned like `@require` (enables `GM_getResourceText` / `GM_getResourceURL`), `@noframes` with an opt-in to run in frames, localized `@name:xx`, and distinct `document-idle`. Effort M.
5. **The user's overrides survive the agent.** Per script: extra match and exclude rules (keeping the original), run-at, updates on or off, stored apart from the code so an agent rewrite does not wipe them. "Don't run on this site" in the This page popover; a Values tab in Settings. Effort M.
6. **This page popover polish.** Menu commands nested under their script, a "Reload to apply" prompt after a toggle, scripts grouped as on, off and failed. Effort S.

Not taken: Violentmonkey's per-navigation pre-injection machinery, silent auto-update, its loose world CSP, cloud sync providers, and CSP nonce sniffing (the `MAIN` world through `userScripts` already bypasses page CSP).

## Phases

1. **Density and calm** (no new features): desktop tokens, composer layout (send ring inside, mic secondary), icon-button answer actions, smaller mascot, page header and page card, banners moved to the flows that need them, keyboard behaviour and hint. Update E2E selectors only where structure changes; keep every `data-testid`.
2. **Desktop entry points**: `commands` shortcut (no default key), context menus for selection and links, selection as context, scope and model seals in the composer, `/` command menu, model-suggested next steps.
3. **Point and compare**: element picker, `@` tabs, citation scroll-and-highlight, Activity view, in-panel first-run setup, Settings layout.

The nanobrowser items run alongside: B (modes, classes, site rules) and C (gold edge) with phase 2; A (action layer) as its own track, starting with refs, checks and receipts for `click` and `type`, then the rest; tab groups with phase 3. The page-agent items land with A. The Violentmonkey items are a separate site-scripts track: 6 first (small), then 1 and 3, then 4 and 5, then 2 after a security review.

Each phase ships with screenshots at 360px and 480px, light and dark, and passes the existing E2E suite plus new tests for its features.

## Decisions

- Keyboard shortcut: declared in `commands` with no default key; onboarding and Settings explain how to set one.
- New permissions: `contextMenus` and `commands` are added (and `tabGroups` as an optional permission for section C). Each gets a justification in `CHROMEWEBSTORE.md`, and the permission list in `PRIVACY.md` is updated.
- Page card actions: rules by page kind; the model suggests next steps after each answer (see [Suggestions](#9-suggestions)).
