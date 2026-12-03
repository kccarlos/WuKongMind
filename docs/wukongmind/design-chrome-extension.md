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

Below the header, a compact page card: kind of page ("Topic on Discourse Meta", "Article", "Hacker News story"), the page title, and at most two actions that fit this page (for a thread: Summarize, Ask the forum; for an article: Summarize, Make it readable). The primary one is gold, the other secondary. One line under them: "Runs in the background. You can keep browsing." This replaces the horizontally scrolling suggestion row as the main entry.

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
- A follow-up field scoped to the answer is optional; the main composer stays the default.

### 5. A keyboard-first composer

- Enter sends and Shift+Enter adds a line (both exist today, IME-safe). Add: Esc stops a run (or closes a popover), ↑ in an empty composer edits the last question. A one-line hint under the composer the first few times: "Enter to send · Shift+Enter for a new line".
- Context and model live in the composer, as in DiscourseCopilot: a scope seal ("This page ▾" / "Selection" / "This page + 2 tabs"), and a model seal ("Anthropic · claude-sonnet-5 ▾"). Token budget is shown only in Developer Mode.
- `/` opens a command menu with the page's suggestions and common actions (summarize, make dark, hide distractions, read aloud, save as script). This replaces the scrolling chips; two contextual suggestions can still show as seals above the composer when the composer is empty.

### 6. Entry points that only a desktop browser has

| Entry | Behaviour | Needs |
|---|---|---|
| Keyboard shortcut | Opens the panel and focuses the composer (suggested Alt+J / ⌥J; user can change it in `chrome://extensions/shortcuts`) | `commands` in the manifest |
| Right-click on a selection | "Ask WukongMind", "Explain", "Summarize", "Translate". Opens the panel with the selection as context | `contextMenus` permission |
| Right-click on a link | "Summarize this link" (reads it in the background) | `contextMenus` |
| Selection as context | When the page has a selection, the scope seal switches to "Selection (120 words)" | already possible with page-bridge |
| Pick an element | A crosshair button in the composer: hover highlights elements on the page (dev-tools style, gold outline), click attaches "this element" to the request. "Hide this", "make this sticky", "what is this table" | page-bridge overlay |
| Other tabs | `@` in the composer lists open tabs; picked tabs join the context ("Compare with @HN thread") | `tabs` (already granted) |

### 7. History as Activity

DiscourseCopilot's Activity view fits well: tabs for Tasks and Saved, site filter seals, a search field, items grouped by site with "This site" marked, each item showing title, site, a meta line and a two-line excerpt. It replaces the current history list.

### 8. Settings

Keep the full-page Settings but make it a desktop page: a left nav column at ≥ 900px (top tabs below), 32px fields, provider rows as a radio list with status seals instead of six selects in a grid.

## Phases

1. **Density and calm** (no new features): desktop tokens, composer layout (send ring inside, mic secondary), icon-button answer actions, smaller mascot, page header and page card, banners moved to the flows that need them, keyboard behaviour and hint. Update E2E selectors only where structure changes; keep every `data-testid`.
2. **Desktop entry points**: `commands` shortcut, context menus for selection and links, selection as context, scope and model seals in the composer, `/` command menu.
3. **Point and compare**: element picker, `@` tabs, citation scroll-and-highlight, Activity view, in-panel first-run setup, Settings layout.

Each phase ships with screenshots at 360px and 480px, light and dark, and passes the existing E2E suite plus new tests for its features.

## Open questions

- Shortcut default: Alt+J conflicts with some sites' shortcuts. Leave it unassigned and suggest it in onboarding?
- Adding `contextMenus` and `commands` changes the Chrome Web Store permission list. Both are low-risk and need a justification line in `CHROMEWEBSTORE.md`.
- Should the page card's two actions be fixed per page kind (predictable) or picked by the suggestion engine (smarter)? Proposal: fixed per page kind, with the engine feeding the `/` menu.
