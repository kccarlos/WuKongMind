# Unified interface design (whole app)

Exported boards and the design system: [docs/wukongmind/design/](design/README.md).

The One panel milestone builds against this page and the design canvas:
**https://claude.ai/artifact/Daefr4AsZcSm2EWbTLU9uK**. The canvas has the information architecture, the answers to the six directions, artboards for iPhone and iPad in light and dark (the assistant panel on a forum thread and on an ordinary page, tool results in the conversation, the suggestion row, keyboard up, "This page", Home, Settings, the three onboarding steps), motion storyboards, the migration list and the glossary.

It follows roadmap v2, "Just ask" ([next-phase.md](next-phase.md), which v2 replaces in full): the revision table in its section 2, the product rules in section 3, the end state in section 4, where each existing piece goes in section 6, the milestones in section 7 and developer mode in section 8. The roadmap wins where this page, [requirements.md](requirements.md) or [README.md](README.md) disagree. This page builds on [design-m1.md](design-m1.md) and [design-m2.md](design-m2.md) and their canvases for structure.

**Looks come from the WukongMind design system: https://claude.ai/artifact/5fGhnS4fmcmWYZbPoKTTZ2.** It replaces Forumind's `DCTheme` look (the blue-to-purple gradient, capsule pills, the purple Agent and the multicoloured tiles); its README has the table that maps each `DCTheme` token to its new token. Every board uses its tokens and components:
- **Tokens.** Surfaces are `ground` (warm paper, or lacquer black in dark) and `surface`. Text is `ink`, `ink-muted` and `ink-faint`. Edges are `hairline`, and controls take `border-strong`. Radii are `radius-sm` 6, `radius-md` 10, `radius-lg` 14 and `radius-sheet` 28. Type uses the iOS text styles.
- **Four colours, four meanings.**
  - **Gold** (`gold`, `gold-ink`, `gold-wash`) is the Agent and the one primary action. Text on a gold fill is `on-gold`.
  - **Jade** (`jade`, `jade-wash`) is content that came from a website: result card headers and citation numbers.
  - **Cinnabar** is stop, delete and error, and nothing else.
  - **Ink** is structure: text, seals and the settings icon tiles.
  There are no gradients.
- **Components.**
  - The input box is the **Composer**. Its field is a rounded rectangle, and its one round ring button is an open gold ring with a mic when the box is empty, gold filled with an arrow to send, and cinnabar with a square to stop.
  - **SuggestionRow** chips are outlined, `radius-md`, with an optional `gold-ink` icon.
  - **ToolRow** has a 28 pt disc: a check when done, a turning gold ring while running, a cinnabar triangle on error. By default it shows a plain label ("Read page", "Ran script", "Saved script", "Searched forum") and no duration; the tool's code name in monospace and its duration show only in developer mode. When a run ends its rows fold into "Steps N".
  - **ResultCard** shows the summary card, the answer with numbered sources and the listen row, each with a jade header.
  - **ScriptCard** has a gold-wash braces tile.
  - **Message** draws the user's bubble on `surface-raised`, the Agent's plain text and the gold "Saved. Faster next time." note.
  - **Seal** labels are squared, never capsules: the ink This page seal beside the title, and gold seals for Agent counts.
  - **Switch** has a gold track with a dark knob.
  - Settings rows are **ListRow**s with ink tiles. The Agent's tile is gold with a ring.
  - The **BrowserBar** is a glass capsule that carries the Agent ring and morphs on scroll into a collapsed domain pill ([design-browser-bar-tabs-models.md](design-browser-bar-tabs-models.md)).
- **The Agent's mark is the thin gold ring.** It is the Agent button in the browser bar (44 pt, a `gold` stroke of `ring-width` (2 px), a microphone in the centre when a tap talks and empty when it opens the chat, with an ink seal for the script count) and the composer's button, and it turns while a tool runs. There is no sparkle and no purple anywhere.
- **Logo.** Onboarding step 1 shows the mark (the split ink and gold square with three thin rings), with "WukongMind" beside it in semibold `ink`.
- **Mascot** (at most one per screen; the design system's Mascot README):
  - In the Agent panel he is one animated Wukong, from the empty panel to the finished run: [design-motion.md](design-motion.md) §2a. The still poses are for pages without the Agent, such as onboarding's "You're set" card (`cheer`).
  - It never appears in the bar, in buttons, in lists, beside every message or with errors.
  - With Reduce Motion he is a still for each state.
- **Motion.** Motion shows a live signal or a cause, never decoration. Continuous motion is allowed only where it displays something happening now: the turning ring (the Agent is working), Wukong in the Agent panel (same condition), the band around the bar (voice connects, or the Agent works), the composer's recording pulse (the microphone is on), and progress (the app's progress bar and the system's own activity spinner). Functional transitions (the suggestion row fading, a result rising, the browser bar morph, Home appearing over the page, system sheets) finish within 250 ms with no bounce (section 6).

**The end state in one line:** one input box and a mic on every page, no modes, no target switch, one Agent loop. Forum summary, search, read aloud and voice become the Agent's tools. The boards draw that look, which the One panel milestone already ships. What changes between milestones is only what runs behind a tap (section 1, "Phases").

**Gold and the ring mean only the Agent.** That covers the bar's ring and its count, the composer's ring, Agent conversations in Recent and History, a running tool row and the "saved" note.
- **Site type is internal state.** The This page seal shows the host and the script count ("talk.example.org · 2 scripts"), never "Forum". The forum's grey speech-bubble badge stays only on Home's site tiles; onboarding's site list no longer has it.
- **M1 and M2 screens** (script card, script manager, code editor) finish as designed. Moving them onto the design system belongs to this design's implementation.

**What the boards draw that is not to be built as copy:**
- **Placeholders.** Dashed, dimmed rows marked with a later milestone (M3, One loop, M4, Learn on ask) only show where that milestone's screen goes. The implementation ships no disabled rows: each milestone adds its own row in the place shown.
- **Captions.** Notes that explain a board sit in the canvas's sticky notes, not inside the mock UI.

**Two rules from the owner, for every screen:**
- **Menus are native menus only.** A SwiftUI `Menu` (`UIMenu`) holds only these: buttons (a title, an SF Symbol and an optional subtitle), checkmark or toggle state, submenus, inline sections and dividers, the destructive role, and the small or medium palette sizes. It never holds custom views, switches, sliders, chips, badges or text fields. Here is where each of this design's menus stands:
  - The panel's ⋯ menu holds model choice: a "Model" submenu of the Agent's models with a checkmark on the current one, plus "Models…".
  - The panel's ⋯ and the summary card's ⋯ hold buttons only. Export options… opens its sheet.
  - The iPhone browser menu and the iPad More menu hold buttons only, except the page menu's "this site" row, whose switches are native menu `Toggle`s ([design-page-menu.md](design-page-menu.md)).
  - Following and the script switches are real `Toggle`s, so they live in the This page **popover**, never in a menu. "Block ads here" is there too, and is also a `Toggle` in the page menu's "this site" row ([design-page-menu.md](design-page-menu.md)).
  - The tile actions on Home (Pin, Unpin, Remove) are a `contextMenu` of buttons.
  - Suggestions are plain buttons in a row, not a menu.
- **The UI explains itself.** Labels stay short. Layout, icons and state carry the meaning. No line of copy explains how the screen works:
  - A suggestion that doesn't apply is simply absent. Nothing is ever greyed out (roadmap section 3).
  - What the Agent can't do, it says in the conversation in a sentence or two, not through UI state.
  - Settings rows carry no explanatory footers beyond what Forumind's existing pages already have.
  - Onboarding keeps one short subtitle per step.
  Designer notes live in this file and in the canvas's sticky notes, outside the frames.

**Status: revised for roadmap v2, the design system and the owner's decisions, for the owner to confirm.** Nothing here is built until the owner confirms the information architecture, the artboards and the migration list. M2's UI tasks finish to their current design. Moving them is part of this design's implementation, and no M2 screen is redrawn here. Screens the cleanup deletes (consent, terms, report, moderation) need no migration and are only listed.

## The six directions, answered

1. **One input box plus suggestions.** One panel (`AssistantPanel`) with one input box and one mic on every page. Its title is always **Agent**; the Agent's model is chosen in the panel's ⋯ menu. There are no modes and no target switch.
   - **Suggestions.** A row of suggestions sits right above the input box. Each is a full question you could type or say yourself, and a tap sends it. A suggestion that ends in "…" only fills the box with the start of a sentence for you to finish. Typing or saying the same thing must do the same. A suggestion shows when it applies and is absent otherwise, with no grey or disabled state. At most four fit on screen, and more scroll sideways (section 1).
   - **One conversation.** Every result lands in one conversation from one Agent, and the Agent remembers what came before. "Summarize first, then look up the model from point 2, then highlight it on the page" is three messages in a row, with nothing to switch.
   - **Result kinds stay.** The summary card, the answer with numbered sources and the listen row (read aloud) stay, drawn as the design system's ResultCard. They are now how Agent tool results display. Each tool call is one row by default, and a row expands.
   - **Mic.** The trailing button is a mic while the box is empty and Send once you type. In One panel it dictates into the box. From One loop it opens the voice session (section 1, "Voice").
2. **Capabilities follow the page.** The M1 context row's chip ("N scripts on this page") and the host pill merge into one ink **This page** seal, "talk.example.org · 3 scripts". It sits in the title row, right of "Agent", which saves the panel a row, and it opens the **This page** popover (`PageCapabilitiesView`, which grows from M2's `PageScriptsPopover`). The popover is the one place that shows what is saved for this site (roadmap rule 4). Its groups:
   - **This topic**: the **Following** switch (forum threads only).
   - **Scripts on this page**: M2's rows and switches.
   - **Tools on this page**: a Learn on ask placeholder.
   - **This site**: block ads here, and a link to the site's settings.
   - **Developer**: a placeholder for the site inspector, which comes with Learn on ask and shows only in developer mode.
   The toolbar badge keeps its M1/M2 meaning (the script count) and opens the panel.
3. **Home is the browser's start page.** From top to bottom (address entry lives in the browser bar; tapping the bar's field shows Home over the page):
   - **Sites**: a grid of pinned and frequent sites, with an Add tile;
   - **Recent**: the newest History items, with a History link;
   - Continue reading;
   - Following.
   (The Today daily digest module was removed on 2026-11-19 in task 12 / WUKO-182.)
   Any address can be pinned to Home; a pinned site with no built-in reader is stored as `SiteKind.web` — a favourite and nothing more (one kind of pin, synced like any other site record). Sites with a built-in reader keep their reader silently and show the grey speech-bubble badge on Home's grid. There is no "Suggested" forums list in Settings.
4. **Settings grouped by object.** The root has five groups:
   - **Assistant**: Models, Agent, Scripts & tools.
   - **Sites & browsing**: Sites, Browser (which gains a search engine setting).
   - **Voice**: Voice (Daily digest & podcast was removed on 2026-11-19 in task 12 / WUKO-182).
   - **Your data**: iCloud Sync, Data & privacy.
   - **Help & about**.
   Models has two roles, Agent and Summaries. Every setting appears exactly once (the per-setting table below).
5. **One vocabulary.** Only the Agent is called **Agent**, and only it is gold or carries the ring. No mode names are left in the UI: forum search is the suggestion "Search this forum…", and Topic chat has no entry. Script, tool, site, suggestion, conversation and History mean one thing each in the UI and the docs (glossary below).
6. **Onboarding in three steps.** 1 Pick a model, 2 Open a site, 3 Try the Agent. After that you're done. Welcome, Forums, Daily, Privacy and Done fold into these steps or move to Settings.

**Decided** (the owner agreed to all of these on 2026-11-12):
- **Keyboard up** (artboard KeyboardUp): while the keyboard is up during a run, the status line folds into the title row, where "Step N" takes the This page seal's place. The suggestion row stays while the box is empty and hides once you type.
- **Settings that survive the two deleted engines:**
  - The forum-search limits (search steps, topics to read, read size) move to Agent › Forum search.
  - Summary batching and summary instructions move to Models › Summaries.
  - Chat context goes with Topic chat.
- **History is one paged timeline** with an All / Pages / AI filter ([design-history-page.md](design-history-page.md)), and Home's Recent rows show conversations.
- **The old Research loop's model in One panel** has no row of its own. It follows the Agent model, and with no Agent model it falls back to the Summaries model (section 4).
- **"Browser" stays a settings group of its own.** The bar position and what opens at launch fit no other group.
- **The iPhone bar's forum menu (`ForumMenuButton`) becomes the browser menu.** It shows the same ⋯ button on every page (no forum icon), and its site row is the page's host. "Home" (the house, [design-page-menu.md](design-page-menu.md)) opens the start page, and the forum-only items move (migration list).
- **The ad shield moves from the title capsule into This page.**
- **"Watch" is renamed "Follow".** The suggestion reads "Notify me of new replies". The Agent's confirmation after it and the switch in This page both say **Following** ("Following. I'll tell you when new replies come in.").
- **On iPad, onboarding steps 1 and 2 are a form sheet** instead of today's full-screen cover.

## Information architecture

```mermaid
flowchart TD
  Launch([Launch]) -->|first run| OB1[Onboarding 1 · Pick a model]
  OB1 --> OB2[Onboarding 2 · Open a site] --> OB3[Onboarding 3 · Try the Agent] --> Browser
  Launch -->|later runs| Browser

  subgraph Browser[Browser · ContentView]
    Bar[Browser bar · address, back/forward, Home, ⋯, forum voice entry]
    Page[Web page · WKWebView]
    Dock[Bottom layer · Dock: hint, answer ready, voice]
    Home[Home · start page]
  end

  Bar -->|Home button| Home
  Bar -->|Agent ring / badge| Panel
  Bar -->|forum voice entry, unchanged| VoiceSession[Voice session · band around the bar, words above it]
  Home -->|address field / site tile / continue reading| Page
  Home -->|Recent item| Panel
  Home -->|History| History[History]
  Home -->|Settings| Settings
  Home -->|Add tile| AddSite[Add site sheet · suggestions]

  subgraph Panel[Assistant panel · iPhone drawer / iPad side panel]
    Header[Header · Agent · This page seal · ⋯ with model choice]
    Conv[One conversation · messages, one row per tool call, replies, summary card, numbered sources, read aloud row]
    Sugg[Suggestion row · per page, up to 4 on screen]
    Composer[Input box · mic dictates / Send / Stop]
  end

  Panel -->|This page seal| ThisPage[This page popover]
  Panel -->|summary card ⤢| Expanded[Expanded summary / post & responses]
  Panel -->|⋯ History| History
  Panel -->|⋯ Settings| Settings
  Panel -->|script card · view code| CodeSheet[Script code sheet]
  ThisPage -->|Manage scripts / script name| Scripts
  ThisPage -->|Site settings| Sites

  subgraph Settings[Settings sheet]
    Models[Models · Agent, Summaries · batching, instructions · providers & keys]
    Agent[Agent · runs, forum search limits]
    Scripts[Scripts & tools · M2 manager]
    Sites[Sites · forums, following, pace, ads]
    BrowserSet[Browser · search engine, bar, open at launch]
    VoiceSet[Voice]
    Sync[iCloud Sync]
    Data[Data & privacy]
    Help[Help & about · share from Safari, licences]
  end
  Scripts --> Detail[Script detail → code editor, history]

  Bar -.->|M3| Tabs[[Tab overview]]
  Agent -.->|M3| Audit[[Audit log · Workspace]]
  Agent -.->|M3| DevMode[[Developer mode switch · raw requests, tokens, task export]]
  Panel -.->|M3 ⋯ / tool row| Audit
  Composer -.->|One loop| VoiceSession
  Sugg -.->|One loop| ToolsOnly[[Suggestions only send their text]]
  Models -.->|M4| GMai[[Scripts model · GM_ai]]
  ThisPage -.->|Learn on ask| PageTools[[Tools on this page]]
  ThisPage -.->|Learn on ask| Inspector[[Site inspector · developer mode]]
  Scripts -.->|Learn on ask| PageTools
  Sugg -.->|Learn on ask| Learned[[Suggestions from learned and site tools]]
```

Dashed links with double borders are **placeholders**: their place is reserved, and their content comes in the milestone named (roadmap section 7).

| Milestone | Placeholder | Where it sits | What is reserved now |
|---|---|---|---|
| One panel (this design) | Transitional routing; mic dictation | The suggestion row and the mic | Nothing hidden: these ship with the panel (section 1, "Phases") |
| M3 | Multiple tabs | A tab button in the browser bar, beside Home, opening a tab overview | The bar's slot. The panel works on the active tab |
| M3 | Audit log, Workspace | Settings › Agent › Records; the panel's ⋯ › Audit log; "View in audit log" in an expanded tool row | The Records section on the Agent page, drawn dashed |
| M3 | Confirm before writes | Settings › Agent › Safety | The Safety section, drawn dashed |
| M3 | Developer mode, part 1 | Settings › Agent › Developer (the switch, default off). When it's on: the token count in the status line, tool code names and durations in tool rows, raw request and reply, tokens and model per step in an expanded tool row, ⋯ › Export task | The Developer section on the Agent page, drawn dashed |
| One loop | Forum, summary, read aloud and follow tools | The suggestion row (taps only send their text) and the conversation (tool rows and results look the same) | Nothing new on screen: the boards already draw it |
| One loop | Voice session from the mic | The mic in the input box; voice turns join the conversation | The mic's place |
| M4 | `GM_ai` model | Settings › Models, a third role row "Scripts" ("Same as Summaries") | A dashed row on Models |
| Learn on ask | Page tool list | This page › Tools on this page; Settings › Scripts & tools › Tools; script detail "Registers N tools" | The group's place in This page |
| Learn on ask | Suggestions from learned and site tools | The suggestion row, on any site with a saved or WebMCP tool | Nothing new: the row already shows suggestions by what the site can do |
| Learn on ask | Developer mode, part 2: site inspector, tool trial run | This page › Developer (only in developer mode) | A dashed group at the bottom of This page |

## Areas and their SwiftUI structure

### 1. Assistant panel

One view for both hosts. On iPhone it lives in the existing drawer (`AIDrawer.swift`, `.medium/.large` detents, background interaction up to medium; one more height for a waiting card, see "The card over the page"). On iPad it lives in the existing split panel (`WorkspaceView` in `SplitWorkspace.swift`, 360 to 560 pt). Neither container changes (roadmap section 6).

```
AssistantPanel                         // replaces the four modes and their views (SummaryPanel, AskBox, AgentPanel, BrowserAgentPanelView)
├─ AssistantHeader                     // "Agent" · ink This page seal → PageCapabilitiesView (.popover) · ⋯ menu; keyboard up during a run: "Step N" replaces the seal
│    ⋯: Model › (the Agent's models, checkmark, Models…), New conversation, History, Audit log (M3), Export task (M3, developer mode), Settings
├─ AssistantTranscript (ScrollView)    // one list, newest at the bottom (scrollToBottomEdge)
│    ├─ Message: user bubble (surface-raised) · agent text · "Saved" note
│    ├─ ToolRow (one per call, plain label, expands; folds into "Steps N" when a run ends)   (M1 rows on the design system)
│    ├─ ScriptCard                                              (the design system's ScriptCard; M1/M2 behaviour unchanged)
│    ├─ ResultCard.summary  jade header · numbered points · chevron opens ExpandedPanel
│    ├─ ResultCard.answer   jade header · citation seals → sources (Research's citation view, restyled)
│    └─ ResultCard.listen   ink play button · gold progress (PodcastNowPlayingRow restyled)
└─ AssistantFooter (dcStickyFooter)
     ├─ StatusLine                     // while a run is going, then until the next send: mascot pose inline · "Done · 3 steps · 9 s"
     │                                   // token count only in developer mode; hidden when idle
     ├─ SuggestionRow                  // ScrollView(.horizontal); absent when there is nothing to suggest
     └─ Composer                       // field (radius-md, border-strong) + ring button [gold ring + mic | gold fill + arrow | cinnabar + square]
```

**The card over the page** (iPhone and narrow windows; `ApprovalCard.swift`). With the drawer closed, a [cross-site card](design-cross-site-ask.md) or a [Your step](design-your-step.md) brings the drawer up as high as the card, with only the card in it. With the conversation open the card is in the conversation, as before; so is the ordinary Allow card, always.

- The page stays visible and usable, and does not move. While the card is up the page can be scrolled further by the card's height. For a Your step only a covered private field is moved, just into view.
- A send takes at most 80 % of the window and a Your step 50 %. A higher card scrolls. Its height comes from its width alone, so it cannot chase the drawer's.
- It waits while a finger is on the page and for 1 s after it lifts, and while the person types.
- Its buttons are off for the first 0.5 s. One request has one answer: every answer ends in `AgentConfirmationGate.finish`.
- Pushing it down answers nothing. The request waits in the conversation; the bar's ring says so, and the "Needs your answer" row above the bar opens it. That card does not come up by itself again. It cannot be dragged higher: scrolling a high card must not cover the page.
- Several requests come one by one, oldest first, with "1 more" in the corner.
- A send is void when the tab goes to another page (a `#` place, or a post of the same topic that the forum writes into the address while scrolling, is no other page) or closes; a toast says that nothing was sent. A Your step stays on another page: signing in or paying often moves it.
- Turning the screen or resizing the window answers nothing and fits the card again. When the window becomes wide enough for the panel, the card is there; back in a narrow one it comes up again, unless the person had pushed it down.

- **State.** `AssistantMode` (`summary`, `chat`, `agent`, `browserAgent`) goes. There is nothing to replace it with: the box always sends to the Agent. The panel's only new state is the list of suggestions for the current page, computed from the page and the site.
- **The transcript** is a list of entries that point into each engine's own state: `BrowserAgentSession` for the Agent's turns, and in One panel the summary store, the podcast player and the `AgentEngine` run for a tapped suggestion. A summary for a thread is the same record History shows, so reopening the panel on that thread shows it again.
- **What one conversation covers.** The conversation belongs to the browser (one now, one per tab from M3) and stays as you move between pages, as `BrowserAgentSession` does today. ⋯ › New conversation starts a fresh one; the old one stays in History.
- **One summary on screen (WUKO-134).** Opening a thread that has a saved summary, with an empty conversation, shows it at the top of the panel. While a `summarize_topic` call runs, the Agent writes its summary in a collapsed card in the run below the question and nothing streams above the bubble (SU1, [design-summary-card.md](design-summary-card.md): the card opens once when done; only the newest summary card is open, older ones collapsed, and the header toggles it); a summary started from the summary controls still streams at the top (never the older saved one); once the conversation has a summary card for the open thread, the top shows no summary: the newest card carries the meta row, Retry, the ⋯ menu, the stale banner, progress and "Check for new replies" under it. New conversation (header button or ⋯) also hides the top summary for the open thread; the saved summary stays cached and shows again the next time the person asks for it (summary controls, the summary tool, voice, Read it when it has to summarize first, or opening it from History). New conversation is enabled whenever the drawer shows a top summary, its progress or its error, even with an empty conversation; the empty-state mascot shows only when the conversation is empty. Read it and voice add a listen row or a spoken reply, never a second summary card, so the top summary is their one summary.
- **Phases (roadmap section 7).** The panel looks the same in every phase. What runs behind it changes:

  | | One panel | One loop and after |
  |---|---|---|
  | Typed or spoken text | Goes to the Agent | Goes to the Agent |
  | Summarize this thread and replies (built-in forums) | Calls today's summary engine; the result shows as the summary card | Sends the text; the Agent calls the summary tool and shows the same card |
  | Read it to me (built-in forums) | Calls today's read aloud; the listen row appears | Sends the text; the Agent calls the read-aloud tool |
  | Search this forum… (built-in forums) | Once you finish the sentence, it runs today's Research loop; the answer shows with numbered sources | Sends the text; the Agent calls the forum's search and read tools |
  | Notify me of new replies (built-in forums) | Calls today's follow (`WatchSupport`) | Sends the text; the Agent calls the follow tool |
  | Suggestions on other sites | Send their text to the Agent | Same |
  | Questions about the thread you type | The Agent reads the page with `read_page` (Topic chat has no entry) | The Agent uses the forum's read tool |

  **One panel's known gap and its requirement:**
  - **Tap versus type (accepted by the roadmap).** Tapping "Search this forum…" gives a good answer, while typing the same question goes to an Agent that has no forum tools yet and answers worse.
  - **Memory (closed by an implementation requirement).** A result from a tapped suggestion on a built-in forum comes from today's engine, so the Agent hasn't seen it, and a typed follow-up such as "which boxes from point 2…" would fail. **Requirement for One panel:** after a tapped suggestion's engine returns, its result text is attached as context to the Agent's next message. That covers the summary's numbered points, the forum answer with its numbered source titles and URLs, and the podcast's title. The text goes in requirements section 8's untrusted-content delimiters, and the attached text is capped at the Agent's result size. It is attached once, then stays in the Agent's history like any tool result. In One loop the tools return these results to the Agent directly, and the attachment goes. The PhoneResearch board draws One loop.
- **Unfamiliar forums.** How the app decides that a site without a built-in adapter is a forum:
  - **Until Learn on ask (1.5.0) it can't.** Today's `.maybe` state (`MaybeForumState`) only means a URL looks like a topic of one of the three built-in platforms before the page check confirms it. That page shows the ordinary-page suggestions until the check reports, then switches to the forum ones or stays.
  - **So until Learn on ask**, an unfamiliar forum gets the ordinary-page row (Summarize this page · Make it dark · Remove distractions), and those go to the Agent as text.
  - **From Learn on ask (a proposal, not yet agreed)**, a page check that needs no model decides. Today's probe facts (`PageFacts`: meta tags, links, declared elements, selector matches, classes) cover the generator meta. The probe would need two new fact keys: the page's JSON-LD types, and a count of repeated blocks that carry an author and a time. Any one of these signals makes the page a thread:
    - schema.org `DiscussionForumPosting` or `Comment` data;
    - a known forum generator in the meta tags (phpBB, vBulletin, XenForo, Flarum, NodeBB, MyBB, Invision, Discuz);
    - three or more repeated post blocks, each with an author and a time.
    A list of thread links gives the forum-list row. The site's recorded shape state (roadmap section 5) then overrides the check: "learned" keeps the row, and "tried, failed" drops it. The first tap on "Summarize this thread and replies" makes the Agent learn the site, then answer.
- **Page states.** Today's panel has page states besides the modes (`AssistantPanel.BodyKind` in `SummaryPanel.swift`):
  - `forumHome` (`ForumHomeState`) becomes the forum-list suggestions.
  - `notForum` (`NotForumState`) goes: an ordinary page shows its own suggestions.
  - `maybe` (`MaybeForumState`, with its "add this forum" button) shows the ordinary-page suggestions until the page check reports (see Unfamiliar forums). "Add as a forum" moves to This page › This site.
  - `loading` (`AssistantLoadingState`) stays as the transcript's loading row.
- **Suggestions per page** (drawn on the panel boards and the SuggestionRow board):

  One row for every http(s) page (2026-12-10, replacing the per-kind rows): Summarize this page · Read it to me · Follow this discussion · Search this site… · Make it dark · Remove distractions. These six are the defaults: in Settings › Agent › Suggestions the person adds, edits, reorders and deletes them (one list, synced through iCloud; 2026-12-11).

  - **Sources.** Four sources feed the row: built-in ones per page kind, ones for tools saved for this site, questions you asked on this site, and ones for the site's own WebMCP tools (Learn on ask).
  - **Order.** Built-in suggestions come first, then saved-tool ones, then your past questions, newest first.
  - **When one drops out.** A suggestion leaves the row when it no longer applies:
    - On a followed thread, "Follow this discussion" is gone.
    - With a summary already in the conversation, "Summarize this thread and replies" becomes "Summarize the N new replies", and it is gone when there are none.
    - While its podcast is playing, "Read it to me" is gone.
    - With a dark script on, "Make it dark" is gone.
  - **No model.** Choosing a suggestion or sending with no model for the role it needs shows `ProviderSetupCard` for that role, as today.
- **Suggestion look (the design system's SuggestionRow).** A suggestion is a `surface` rounded rectangle (`radius-md`) with a `border-strong` edge and `ink` text in `.subheadline`, 36 pt tall with a 44 pt hit area. The built-in ones carry a 16 pt `gold-ink` symbol (summary lines, headphones, magnifier, bell); a past question or a saved tool's question has none. Suggestions are outlined, never filled, so they stay quieter than the composer's ring. One that ends in "…" looks the same; the ellipsis is the cue.
- **Tap.** A full question sends at once: it becomes your bubble at once, the tool row starts, and the row fades out (section 6). A "…" suggestion puts its text into the field with the caret at the end and raises the keyboard. Nothing is sent until you finish.
- **Overflow (owner point 4, still applies).** The row is a `ScrollView(.horizontal)` with `.scrollIndicators(.hidden)`, 16 pt content margins and a short fade at the trailing edge when it scrolls. Labels never truncate. A chip is at most the row's width minus 44 pt, so the next one always peeks. A longer label wraps inside the chip, which then becomes a rounded rectangle; this only happens at accessibility sizes. Widths were measured with the system font. A chip is the label plus 26 pt of padding and border, plus 22 pt when it has a symbol. The row is 358 pt wide on a 390 pt iPhone and 438 pt in the iPad panel:
  - **Default size (`.subheadline`, 15 pt).**
    - Forum thread: "Summarize this thread and replies" is a 281 pt chip, and "Read it to me" (138 pt) peeks under the fade.
    - Forum list: "What's worth reading today" (215 pt) fits, and "Search this forum…" (181 pt) peeks.
    - Ordinary page: "Summarize this page" (192 pt) and "Make it dark" (110 pt) fit, and "Remove distractions" peeks.
    - iPad panel: the first two forum-thread chips fit (427 of 438 pt).
  - **Chinese at the default size.** "总结这个帖子和回复" (182 pt) and "念给我听" (108 pt) fit, and "搜索这个论坛…" peeks.
  - **Accessibility Medium (25 pt).** "Summarize this thread and replies" would be about 425 pt, wider than the row, so it wraps to two lines inside a 314 pt chip.
  - **Accessibility XXL (42 pt).** The same label wraps to three lines in a 314 pt chip, and "Read it to me" (263 pt) peeks.
  At most four show on one screen; more scroll sideways.
- **Status line and fixed height (owner feedback).**
  - **When it shows.** The status line shows while a run is going and, once it finishes, stays as "Done · 3 steps · 9 s" until the next send, with no timer. A chat restored from disk shows none, and it is hidden while the keyboard is up. Wukong stands before the text and goes with it when the keyboard comes up.
  - **This page seal.** It moved to the title row, right of "Agent". Model choice moved into the ⋯ menu.
  - **Developer mode.** The token count joins the status line ("Done · 3 steps · 9 s · 6.4k tokens").
  - **Height.** Idle, the fixed part of a 500 pt iPhone panel is about 190 pt (38%): grabber 15, header 44, suggestions 36, composer 44, gaps 24 and the bottom inset 30. While a run is going, or after one finished (until the next send), the 40 pt status line adds to that. The first draft's fixed part was about 265 pt (53%).
- **Tool rows (roadmap section 4, the design system's ToolRow).** Each tool call is one row: its disc, a plain label in `.subheadline` semibold and a short result ("Read page · 84 posts", "Searched forum · 14 topics"), with no duration. Tapping a row expands it into M1's detail with arguments and result. When a run ends, its rows fold into "Steps N"; results stay outside the fold, which gives the conversation about 80 pt back on the forum panel. In developer mode (M3) a row shows the tool's code name in monospace (`read_page`, `run_js`) and its duration, and the expanded row also shows the raw request and reply, and the tokens and model used.
- **Keyboard up** (artboard KeyboardUp, decided):
  - **Status line.** When the field is focused and the keyboard is up during a run, the status line folds into the title row and Wukong goes: a small still gold ring and "Step N" take the This page seal's place. This page can't be opened until the keyboard goes down; that is deliberate, since the box has focus. When idle nothing changes, because the status line is hidden anyway.
  - **Suggestion row.** It stays while the field is empty, so a suggestion is still one tap away. It hides as soon as you type a character and comes back when the field is empty again.
  - **Trailing button.** It stays the mic, Send or Stop as usual.
  - **Space.** The conversation keeps the rest of the height and scrolls to the bottom. When a run completes with an answer taller than 60% of the view, it stops at the answer's first line instead; a shorter answer is shown whole at the bottom.
- **The panel's old tabs:**
  - Post & responses (`ExpandedPanelRoute.post`) is reached from a summary card's citations and ⤢, unchanged.
  - History (`.history`) is ⋯ › History.
  - Settings (`.settings`) is ⋯ › Settings, opening Settings at the root.
- **Today's ⋯ menu, item by item** (`SummaryPanel.swift`):

  | Today | Where it lands |
  |---|---|
  | Summary, Chat, Ask the forum, Agent (mode switches) | Gone: there are no modes. Summary and forum search are suggestions |
  | History, Settings | The panel's ⋯ |
  | Clear chat | ⋯ › New conversation |
  | Copy, Share, Export .txt, Export options…, Instructions & context, Pull post + replies only, Post & responses | The summary card's ⋯ menu |
  | Watch topic / Unwatch topic | The suggestion "Notify me of new replies", and This page › Following |
  | Report this answer / summary | Deleted by the cleanup |
- **Voice (roadmap section 7).**
  - **One panel.** The mic (`mic.fill`) shows while the field is empty and only dictates. System speech recognition (`SFSpeechRecognizer` with `AVAudioEngine`) fills the box as you speak, and you send as usual. Dictation is new: the app has no code for it today, and it needs the speech-recognition and microphone usage descriptions. Today's forum voice-session entry (`VoiceBarButton` in the bar) stays where it is, and the session's controls stay in the Dock.
  - **One loop.** The mic opens the voice session. The voice model shares the Agent's tool definitions and can hand multi-step requests to the Agent. Each voice turn joins the same conversation, so speaking can make the Agent act on any page.
- **Accessibility.**
  - **Labels.** The This page seal reads "This page, talk.example.org, 2 scripts". The suggestion row is a group, "Suggestions", where each suggestion is a button labelled with its text; one ending in "…" adds the hint "Fills the message field". The mic reads "Dictate" in One panel and "Talk" from One loop. Tool rows read "Read page, 84 posts, collapsed"; the fold reads "Steps 3, collapsed".
  - **Identifiers.** `agentPanel` and `aiButton` stay. New ones: `suggestionRow`, `suggestion-summarize` (one per built-in suggestion), `composerMic`, `toolCallRow`, `pageCapabilitiesSeal`.

### 2. This page (`PageCapabilitiesView`)

This is a `.popover` with `.presentationCompactAdaptation(.popover)`, 320 to 340 pt, as M2's popover. It opens from the This page seal in the title row.

```
PageCapabilitiesView
├─ header: site icon · "This page" · page URL (mono, middle-truncated). No site type: it is internal state
├─ Section "This topic"              // forum threads only: Following (Switch)
├─ Section "Scripts on this page"     // M2 PageScriptsPopover rows, Turn on box, Manage scripts — unchanged
├─ Section "Tools on this page"       // Learn on ask: the place only; not shipped before then
├─ Section "This site"                // Block ads here (Toggle; was AdShieldMenu) · Add as a forum (was MaybeForumState) · Site settings ›
└─ Section "Developer"                // Learn on ask, developer mode only: site inspector (tools and their source, shape status and failure reasons, learning log, last check) · tool trial run
```

The seal reads "talk.example.org · 3 scripts", or just the host on a page with no scripts. Long hosts truncate in the middle. It stays a button, because the site group always has something. Errors keep M2's form in `danger` ("3 scripts · 1 error").

### 3. Home (start page)

```
HomeView (List, .insetGrouped, listSectionSpacing(.compact))
├─ header: "Home" · History · Settings      (unchanged buttons; no address field: the browser bar's field is the one entry)
├─ Section "Sites": SiteGrid                 // LazyVGrid, 4 columns on iPhone, adaptive 88 pt on iPad
│    SiteTile: tile in the site's own colour (forumPalette, unchanged), name; forum → grey speech-bubble badge (the only place it shows)
│    pinned first, then most visited; last tile "Add" → AddSiteSheet; context menu Pin/Unpin, Remove
├─ Section "Recent" + History link: RecentRow   // the newest 3 History items (first words, host, time) → page + panel
├─ Section "Continue reading": ContinueReadingRow   // unchanged, any site, keeps NewRepliesBadge
└─ Section "Following"                        // watched topics with new replies (was Watching)
```

- **One concept: History (owner point 9).**
  - **What it holds.** History holds all conversations and their results (roadmap section 4). Summaries, forum answers and topic chats saved before this design stay in History as they are.
  - **Recent.** Home's **Recent** is not a separate list: it is the newest History items, with a link to all of History. `HistoryView` lists page visits and AI items in one timeline filtered All / Pages / AI, with Following one row above it ([design-history-page.md](design-history-page.md)).
  - **Conversations.** They live in memory today (`BrowserAgentSession`). They join History once they are saved, which comes with M3's workspace (`tasks/`). Until then, Recent also shows this launch's current conversation, and the summaries in it are saved as today.
- **The empty state** (no sites yet) is a card of three suggested ordinary web pages (no forums, no explanatory text and no forum badge); address entry lives in the browser bar. This replaces the forum-centred empty state and the suggested-forums list.
- **Home in two places, one view** ([design-motion.md](design-motion.md) section 3; built for iPhone in Motion tasks 4 and 5).
  - **The empty tab.** A new tab has no page, so Home is its content. The bar shows its address field ("Search or enter address"), never collapses, and has the Agent ring only when a tap on it talks or something was asked in the tab. While voice runs, the band is around this bar too. Boards `PhoneHome`, `IPadHome`.
  - **Over a page.** Tapping the bar's address field (or ⌘L) shows the same `HomeList` over the current page on opaque `ground`, fading in within 200 ms, while the bar becomes the field and Cancel on the keyboard. The page underneath is untouched; Cancel returns to it. Typing replaces Home's sections with at most six local suggestion rows, the first being what Return does: open an address, "Ask the Agent" (a question or instruction, only with a page underneath), or search the web. Board `PhoneAddress`.
  - **iPad.** In regular width Home covers the page column only, under the top bar, and the Agent side panel stays visible and usable; compact width behaves as iPhone. Board `IPadAddress`, drawn per design: the iPad build is pending (Motion task 6).
- **No daily digest.** The Today module, the podcast card and the digest strip were removed on 2026-11-19 (WUKO-182); Home has nothing above Sites. Sites are pinned sites, not forums (WUKO-181): any address can be pinned.

### 4. Settings

The settings sheet keeps its host (`RootPresentation.settings(page)`, its own `NavigationStack`, Done only on the root).

```
SettingsRootView (Form .grouped)
├─ Section "Assistant"
│    Models            cpu            value: "2 roles" or "Agent: none"
│    Agent             ring           gold tile, on-gold ring (the one non-ink tile)
│    Scripts & tools   curlybraces    ink tile, value: N / Off      (M2's row moves here)
├─ Section "Sites & browsing"
│    Sites             globe          value: "N sites"
│    Browser           safari.fill    value: the search engine, e.g. "Google"
├─ Section "Voice"
│    Voice             waveform       value: On / Off               (the top-of-root Voice row goes; Daily digest & podcast was removed on 2026-11-19, WUKO-182)
├─ Section "Your data"
│    iCloud Sync · Data & privacy
└─ Section
     Help & about      (Share from Safari or Chrome and Licences move inside)
```

| Page | Contents |
|---|---|
| **Models** (`SettingsPage.provider`, retitled; case name unchanged) | Section "Default models", with two roles: **Agent** (`ModelRole.browserAgent` today, tool-calling models only) and **Summaries** (`ModelRole.assistant`; Apple Intelligence stays available here, because it can't call tools), then a dashed **Scripts** row (M4 `GM_ai`, "Same as Summaries"). Section "Summaries": Context per batch, Instructions › (both from today's Summaries page). Section "Answer language": `ReadingLanguagePicker` (moved from the root). Section "Providers & keys": the existing provider list and forms. **Until One loop**, the old Research loop behind "Search this forum…" still needs a model. `ModelRole.agent` stays in code, has no row, and follows the Agent model; with no Agent model, it falls back to the Summaries model. The role is removed in One loop |
| **Agent** (`.agent`, now the Agent only) | Header line: the model name with a Change link to Models. Section "Runs": Step limit, Result size (from today's "Browser agent" section). Section "Forum search": Search steps, Topics to read, Read size (today's research sections). Until One loop they limit the old Research loop. In One loop they become the limits of the forum tools and the rules text, and the owner decides which survive. Section "Safety": Confirm before writes. Requirements section 7 lists it, it isn't built yet, and the tools it guards (`http_request`, `cookies_get`) arrive in M3, so it lands then. Section "Records": Audit log ›, Workspace › (M3). Section "Developer": the **Developer mode** switch (M3, default off; roadmap section 8). When it is off, none of its entries show |
| **Scripts & tools** (`.scripts`) | M2's `ScriptManagerView`, unchanged. Learn on ask adds a "Tools" section |
| **Sites** (a new page) | Section "Saved": Pinned sites › (any address can be pinned to Home; a pinned site with no built-in reader is a `.web` favourite and nothing more; no Suggested forums list), Following › (the existing Watched topics page). Section "Reading pace": the rate-limit switch (cleanup task 1) and the existing pace picker. Section "Ads & trackers": `ContentBlockingSettingsSections` (moved from Browser). There are no separate Research or Summaries & chat pages |
| **Browser** (`.browser`) | **Search engine** (new, owner point 7): a `Picker` with Google, DuckDuckGo, Bing and Ecosia, default Google. It is used by the address field on Home, in the bar and in onboarding step 2, wherever text isn't an address. Then Browser bar position and Open at launch |
| **Voice**, **iCloud Sync** | Unchanged pages (the Daily digest & podcast page was removed on 2026-11-19, WUKO-182) |
| **Data & privacy** | Section "Browsing data": **Website data** › and **Clear browsing data…**, above "Saved data by site". "Clear All Saved Data…" is gone; "Reset Settings to Defaults…" stays ([design-website-data.md](design-website-data.md)) |
| **Help & about** (`.help`) | The existing page, which already links Licences (`.acknowledgements`), plus a row to Share from Safari or Chrome (`.sharing`, today on the root) |

### 5. Onboarding (`OnboardingFlow`, three steps)

Today onboarding is a full-screen cover on both devices (`RootPresentation.isFullScreen`). Steps 1 and 2 keep it on iPhone. On iPad they become a form sheet over the browser (decided). Step 3 runs in the real browser after the cover or sheet closes: the page opens with the panel at medium in a first-run state. `OnboardingProgressDots` shows 3.

```
OnboardingFlow
├─ 1 OnboardingModelPage     // the Logo mark (replaces BrandMark) with "WukongMind" beside it, "An agent for any web page"; OnboardingProviderPage's list for the Agent role
│                            // (tool-calling models only), key field with Get a key, model field; after a key test passes the row shows the ring's done once
│                            // ("Connected — you're ready to go.", VoiceOver value "Saved"); footnotes "Keys stay in the Keychain", Privacy Policy and the Agent notice; Continue / Later
├─ 2 OnboardingSitePage      // AddressField + short mixed list of ordinary public web pages (no forums, no forum badge; subtitles say what the site is about); Open
└─ 3 OnboardingTryPage       // the chosen page behind a medium drawer: the real AssistantPanel with two suggestions
                             // ("Make this page easier to read", "Hide everything but the article"); after a run or Skip:
                             // a card with the cheer mascot, "You're set" and Done, and the row "iCloud sync: On" (or Off)
```

"Later" on step 1 still goes on. Step 3 then shows the panel's no-model card instead of the prompts.

**Terms of Use and AI data consent** (App Store tasks, WUKO-175 and WUKO-179; board `PhoneTerms`). After step 2 and before step 3 a full-screen Terms of Use page shows once: three plain points, a link to the full text, one switch, and a Continue button that stays disabled until the switch is on. The first time a summary or the Agent would send page content to a provider, a full-screen consent page names the provider, says what is sent and that nothing passes through a WukongMind server, and offers Allow and Don't Allow; asking the Agent from the address bar meets the same page first. Both pages are on `ground` (M6; the gap in [design-motion.md](design-motion.md) section 8 is closed).


### 6. Motion

**The motion rule (2026-11-19, [design-motion.md](design-motion.md)):** **Motion shows a live signal or a cause, never decoration.** Continuous motion is allowed only where it displays something happening now: the turning ring (the Agent is working), Wukong in the Agent panel (same condition), the band around the bar (voice connects, or the Agent works), the composer's recording pulse (the microphone is on), and progress (the app's progress bar and the system's own activity spinner). The ring also has one one-shot motion: its gap closes into the check when work is done or saved. The functional transitions stay as they are (the suggestion row fading, a result rising, the browser bar morph, Home appearing over the page, system sheets): each within 250 ms, no bounce. Every state is also a still picture and a word. With Reduce Motion, transitions fade and continuous motion stands still, with one exception: a progress bar with no known value keeps a slow opacity pulse, so a long job never looks frozen. Haptics are not motion and stay (`DCHaptics`). In code (`DesignSystem.swift`) there are four tokens: `press` (0.08 s), `quick` (0.18 s, every fade), `standard` (`.smooth`, 0.24 s, every move or resize) and `reduced` (0.15 s, the fade that replaces them with Reduce Motion), applied through `withDCAnimation` or `DCMotion.respecting`; `MotionTests` fails on a bare curve anywhere else.

| Moment | What happens | How (SwiftUI) |
|---|---|---|
| Tap a suggestion | It acts at once, with no wait for an animation. A full question sends and becomes your bubble; a "…" suggestion fills the box with the caret at the end. The row fades out | `DCMotion.quick` on the row; Reduce Motion: `DCMotion.reduced` |
| The Agent waits on the model | One ToolRow with the turning ring ends the running turn, where the next tool row will appear: "Thinking about the next step…", or "Reconnecting, 2 of 3". It shows after 300 ms, never beside a running tool or a question, and the status line doesn't repeat its words | `AgentWaitingRow`, fading in with `DCMotion.quick`; Reduce Motion: still ring and the sentence |
| A run completes | The rows fold into "Steps N" with a fade (`DCMotion.quick`, no height animation of its own). "Done · N steps · time" stays until the next send, with no timer. An answer taller than 60% of the view is shown from its first line (`TranscriptFollow.runFinished`); a shorter one is shown whole at the bottom | `.transition(.opacity)`; Reduce Motion: `DCMotion.reduced` |
| Try again or Continue | The new run adds no second bubble and shows no internal sentence; the old failure or step-limit card becomes one line, "Retried" or "Continued". Saved chats without the mark load as before | `BrowserAgentRun.resumption`; the line fades in with `DCMotion.quick`; Reduce Motion: `DCMotion.reduced` |
| A result arrives | The result card (summary, sourced answer, listen row) or the ScriptCard rises into view at the bottom of the conversation, which scrolls to it. Only a card that arrives while the thread is on screen rises, once: opening the drawer or scrolling back moves nothing | `dcRiseIn` (8 pt and opacity, `DCMotion.standard`) with `CardArrivals`; Reduce Motion: `.opacity` |
| A page loads | The thin gold line starts at nothing, grows and never falls, and fades when the load ends. A new page starts a new line | `LoadingLine`: `scaleEffect(x:)`, `DCMotion.standard` for growth, `DCMotion.quick` for the fade; appears at once; Reduce Motion: steps without animation |
| A site opens from Home or a new tab | Home stays on screen until the new page commits, then fades in `DCMotion.quick`; the loading line shows meanwhile. A failed load keeps Home and says so. The web view's own base and the host behind it are paper (`ground`), never system white | `ForumBrowserModel.holdsHomeUntilCommit` (ends at commit, failure or cancel; not `holdsHomeOverLoad`, which ends at finish); Reduce Motion: `DCMotion.reduced` fade |
| The Agent takes a full-page screenshot | The page does not scroll in front of the person: a still picture of what they see covers the web view while it is captured, then fades in `DCMotion.quick` (Reduce Motion: removed at once). Taps are blocked meanwhile. Not for a tab that is off screen | `PageCaptureCover` (a sibling view; `takeSnapshot` reads the web content only, confirmed on the iPhone 13), removed on every exit |
| Scroll the page / expand the bar | The glass browser bar morphs between its expanded bar and collapsed domain pill (`p = clamp(p_prev + δy ÷ 64 pt, 0, 1)` on user scroll while tracking or coasting; buttons fade and shrink over `p = 0…0.5`). Settles when scrolling stops, and springs open on a pill tap, reaching the page end, a page load, address editing, or the Agent finishing or asking while collapsed ([design-browser-bar-tabs-models.md](design-browser-bar-tabs-models.md)) | `@Animatable` progress `p`; settle and discrete triggers use `.spring(response: 0.24, dampingFraction: 1.0)` (no bounce, under 250 ms); Reduce Motion: `0.2 s` cross-fade at `p > 0.6` / `p < 0.4` |
| A tool runs | Its ToolRow disc is an open gold ring that turns. It, or the waiting row's ring between tools, is the only ring that turns while the panel is open, and no ring under the tab overview turns | `TimelineView(.animation(minimumInterval: 1.0 / 60))` `rotationEffect`; Reduce Motion: still |
| The Agent works with the panel closed | The bar's Agent ring turns (or a 16 pt turning ring replaces the lock inside the collapsed pill). It replaces `ResearchRing` | Same animation |
| Voice session active | The Agent's ring grows out of its button into a gold band around the whole bar or the pill (0.46 s, owner's decision), turning until the connection is up (not at all within 0.3 s), then lights up once; it turns while the Agent works, is grey when muted, and goes back into the ring at the end (0.3 s). The bar's background glows gold (listening), blue (working), red (waiting for you) or grey (muted), and a word above the bar always says the same | `VoiceBandLayer`, `VoiceBarLight` over and under the bar, numbers in `VoiceBandMotion`; Reduce Motion: swaps at once, nothing turns |
| Dictating in the composer | The mic becomes a Stop button when you tap it; the cinnabar halo pulses only once the microphone is open, not while the system asks for permission | `repeatForever(autoreverses: false)` on `isListening` (the button follows `isBusy`); Reduce Motion: still |
| The launch logo | Plays once per launch on paper and takes no touches: a tap ends it and also reaches the bar or site under it. Not on first run, with the setting off, Reduce Motion or VoiceOver | `LaunchLogoOverlay` with `ColdStartLatch` (a static flag), values not the model |
| First launch: Terms, then onboarding | On iPhone one full-screen cover on paper: accepting Terms cross-fades the content to step 1 (no slide away and back); iPad onboarding stays a form sheet. Terms and AI consent are on `ground`, not system white. A key this tap tested shows "Connected — you're ready to go." for 400 ms before step 2; a model that already works moves on at once; a failed test is announced to VoiceOver. A chosen provider's key and model fields fade in while the rows below make room | one `RootPresentation` id; `DCMotion.quick` cross-fade; `OnboardingModelStep`; `withDCAnimation(DCMotion.standard)`; Reduce Motion: `DCMotion.reduced` fade |
| Job in progress | `AssistantProgressBar` sweeps (or fills determinately), and system `ProgressView()` spinners turn | `TimelineView(.animation(minimumInterval: 1 / 60))`; Reduce Motion: indeterminate bar keeps a slow opacity pulse |
| A list or a status loads | The spinner and its words appear after 300 ms and, once there, stay at least 500 ms; before that the place is empty and nothing claims a result ("No tools on this page.") early. A cached model list stays up while it is fetched again, with a small spinner in Refresh; a sync shows the last status until it has run 300 ms | `DelayedProgressView` |
| A delete | The History row leaves at once and comes back, with a warning haptic and an alert, if the store could not delete it; a website data row leaves when WebKit is done | `withDCAnimation` |
| A run ends | The ring stops and becomes the check. Success haptic and the VoiceOver words "Answer ready", panel open or closed; no haptic for a run under 2 s. Wukong jumps once, stands, and hides 4.8 s after the end (design-motion.md §2a). With the panel closed, a collapsed bar springs open once no finger is on the page, and the Dock shows "Answer ready" | `DCHaptics.success()` |
| A run fails or hits the step limit | Warning haptic (not under 2 s). The explanation appears in the conversation and is announced, panel open or closed | `DCHaptics.warning()` |
| The Agent needs you | A light tap, once per run. The card on screen reads its question; with no card showing, VoiceOver says "Needs your answer" | `DCHaptics.tap()` |
| Open This page, Settings, the code sheet | The system popover and sheet transitions; Settings push and pop | `.popover`, `.sheet`, `NavigationStack` |
| The drawer moves between detents; the keyboard rises | System behaviour | `presentationDetents`, the keyboard |
| Everything else | Changes in place without animation: the suggestion row changes with the page, the mic becomes Send, counts change | no `withAnimation` |

**Still removed:** rolling counts on the seal and badge, and the Home tile zoom (both by the owner's decision); also suggestion crossfades, Home pin reordering, the Dock's `glassEffectID` morph, the button bounce, and the onboarding dot stretch and staggered prompts.

**Reduce Motion.** Transitions fade (a `0.2 s` cross-fade at `p > 0.6` / `p < 0.4` for the browser bar), continuous motion stands still (except an indeterminate progress bar keeps a slow opacity pulse so a long job never looks frozen), Wukong is a still for each state, and haptics stay.

## Migration list

Kinds: **keep** (same place, maybe new words), **move** (same view, new place), **merge** (folded into another screen), **delete** (gone: in One loop when the roadmap says so, otherwise own proposals flagged *owner*), **cleanup** (deleted by the cleanup milestone, no migration).

### Browser shell, bar and Dock

| Existing | Kind | Where it lands |
|---|---|---|
| `ContentView`, `BrowserContent`, `PhoneBrowser` | keep | Unchanged hosts |
| `PhoneTitleCapsule` | keep | Shows the host. The `.notForum` warning is already gone (M1) |
| `PhoneAIButton`, `SplitPanelToggle` | keep (restyled) | The Agent ring: opens the one panel, with the M1/M2 script count as an ink seal |
| `ResearchRing` | merge | Replaced by the turning gold Agent ring (section 6) |
| `VoiceBarButton`, `VoiceBandLayer`, `VoiceBarLight`, `VoiceWords`, `VoiceBarCloseButton`, `VoiceDisclosure` | keep | One panel: the forum voice entry stays where it is, and the composer's mic only dictates. One loop: the mic opens the session, which shares the Agent's tools. Voice stands around the bar and never in its layout: slide right on the site's name to mute, left to end, and the ring's place opens the chat |
| `AdShieldMenu` | move | This page › This site › Block ads here; the same setting is "Block Ads on This Site" in the page menu's "this site" row ([design-page-menu.md](design-page-menu.md)) |
| `ForumMenuButton` (iPhone bar menu) | keep | Renamed browser menu, the same ⋯ button on every page. One **Home**, the house in the icon row, opens the start page; a forum's own home is in the "this site" row ([design-page-menu.md](design-page-menu.md)). Back, Forward, Stop/Reload, Share page, Copy link, Downloads (above History), History and Settings stay; Report or block goes with the cleanup. *owner* |
| `ForumSwitcherPanel` | delete | Not used by any view today. Home's Sites grid covers pinned and recent sites |
| `SplitNavigationButtons` | keep | Unchanged |
| `SplitMoreMenu` (iPad ⋯) | keep | Items: All forums → **Home**; Add forum… → **Add site…**; History, Settings, Translate posts on screen stay; Report or block goes with the cleanup. No longer in the code: iPad shows the same page menu as iPhone ([design-page-menu.md](design-page-menu.md)) |
| `DockLayer`, `HomeRouteDockModifier` (`Dock.swift`) | keep | The bottom layer's views, unchanged |
| `BottomLayer` `.bar`, `.barWithVoice`, `.barWithAnswerReady`, `.barWithHint`, `.drawer` | keep | One row above the bar at most; voice no longer replaces the bar |
| `BottomLayer.barWithAnswerReady` | keep | Says "Answer ready" for any panel result |
| `BottomLayer.barWithHint` + `DrawerHint` `.summarize` | keep | New words: "Summarize this thread? · Open assistant" |
| `DrawerHint` `.checkNew`, `.setUpAI` | keep | `.setUpAI` reads "Choose a model" |
| `DrawerHint` `.allowAI` | cleanup | Goes with AI data consent |
| `WebContentCrashBanner` | keep | Unchanged |
| `LoadingLine` | keep | Restarts for each page (section 6) |

### Assistant panel

Per roadmap section 6: the four modes and their views become one conversation view and one suggestion row; the drawer and the side panel stay; the Research loop and Topic chat are deleted later, in One loop; model roles go from three to two.

| Existing | Kind | Where it lands |
|---|---|---|
| `AssistantMode` (`summary`, `chat`, `agent`, `browserAgent`), the mode menu, and the per-mode views in `SummaryPanel`, `AskBox`, `AgentPanel`, `BrowserAgentPanelView` | merge | One conversation view plus one suggestion row (One panel). `AskBox`'s field shape becomes the composer |
| `AIDrawer` (iPhone drawer), `WorkspaceView` (iPad side panel) | keep | The same two containers |
| `AssistantPanel` (`SummaryPanel.swift`) | keep | The one panel. Its per-mode branches go |
| Summary mode view | merge | The suggestion "Summarize this thread and replies" (or "Summarize this page") → the summary ResultCard in the conversation; ⤢ → `ExpandedPanel`. One panel: today's summary engine. One loop: the summary tool, same card |
| Read aloud from the panel (was Podcast) | merge | The suggestion "Read it to me" → listen row. One loop: the read-aloud tool |
| Ask the forum (`AgentPanel.swift`, `AssistantMode.agent`, `AgentEngine` with `AgentPlanner`, `AgentActionParser`, `AgentPrompt`, `AgentToolName`) | delete | One panel: runs behind "Search this forum…", with its answer shown with numbered sources. One loop: deleted; its rules become text added to the Agent's prompt, and the citation view stays |
| Chat mode (`sendChat` in `AppModel`) | delete | No entry in One panel: questions about a thread go to the Agent, which reads the page. Engine deleted in One loop |
| `BrowserAgentPanelView` | merge | The conversation itself: ToolRows (one per call, folding into "Steps N"), cards, status line, composer |
| `ModelRole` (three roles) | merge | Two roles in the UI from One panel: Agent, Summaries. `ModelRole.agent` leaves the code in One loop |
| Panel tabs `ExpandedPanelRoute` `.post` / `.history` / `.settings` | move | `.post`: from summary cards. `.history`: ⋯ › History. `.settings`: ⋯ › Settings |
| `ExpandedPanel` (`RootPresentation.expanded`) | keep | Opened from ⤢ |
| `ResultCardsOverlay` (`.research`, `.sources`, `.focus`, `.search`) | keep | Same overlay over the page, for sourced answers |
| `ProviderSetupCard`, `ProviderSetupSheet` (`.providerSetup(role)`) | keep | Shown for the Agent or Summaries role |
| `InstructionsSheet` (`.instructions`), `ExportOptionsSheet` (`.exportOptions`) | keep | Under the summary card's ⋯ |
| `PostsTranslationSheet` (`.translatePosts`), `TranslationSheet` (`.translateText`) | keep | Unchanged triggers |
| `ReadAloudButton` | keep | On summary cards |
| M1 script card, View code sheet | keep (restyled) | The design system's ScriptCard; the View code sheet unchanged |
| M1 context row chip "N scripts on this page" and the host pill | merge | One This page seal in the title row |
| M2 `PageScriptsPopover` | merge | The "Scripts on this page" group inside `PageCapabilitiesView`, unchanged rows |

### Home and its sheets

| Existing | Kind | Where it lands |
|---|---|---|
| `HomeView` header (History, Settings) | keep | Unchanged |
| `TodayModule`, `PodcastHomeCard`, `DigestStrip` | delete | Removed with the daily digest (2026-11-19, WUKO-182) |
| Continue reading (`ContinueReadingRow`, `NewRepliesBadge`) | keep | Any site |
| Pinned forums section | merge | The Sites grid (pinned first) |
| Recent forums section | merge | The Sites grid (frequent) |
| Watching section | keep | Renamed "Following" |
| Suggested forums section | move | `AddSiteSheet` (was `AddForumSheet`, `.addForum`), and the empty state |
| Share card | move | Help & about › Share from Safari or Chrome |
| `.pinnedForums` (all forums sheet), `ForumDirectory` | move | Settings › Sites › Forums |
| `.shareHowTo` (`ShareHowToSheet`) | keep | Opened from Help & about |
| `HistoryView` | keep | One paged timeline of page visits, summaries, answers and failed work: **All / Pages / AI**, a site filter and search; **Following** is a row above it ([design-history-page.md](design-history-page.md)). Home's Recent shows its newest items |
| `TodayPage`, `DigestHistoryPage`, `DigestCardView` | delete | Removed with the daily digest (2026-11-19, WUKO-182) |
| `NowPlayingView` (`.nowPlaying`) | delete | Removed with the daily digest (2026-11-19, WUKO-182) |

### Settings, page by page

| Existing `SettingsPage` / section | Kind | Where it lands |
|---|---|---|
| Root: the Voice row at the top | delete | It duplicated Voice › Voice |
| Root: `ReadingLanguagePicker` | move | Models › Answer language |
| `.provider` "AI models" | keep | Retitled **Models**, with two roles, Agent and Summaries (case name unchanged) |
| `.summaries` summary batching, custom instructions | move | Models › Summaries |
| `.summaries` chat context | delete | Goes with Topic chat (no entry in One panel) |
| `.summaries` `ForumRequestPaceSection` | move | Sites › Reading pace (plus the cleanup's on/off switch) |
| `.agent` research steps, topics to read, read size | move | **Agent** › Forum search |
| `.agent` "Browser agent" section (steps, truncation) | move | **Agent** (`.agent`) › Runs |
| `.watched` Watched topics | move | Sites › Forums › **Following** |
| `.forums` | move | Sites › Forums |
| `.digest` (incl. `SettingsPodcastSections`) | delete | Removed with the daily digest (2026-11-19, WUKO-182) |
| `.voice` | keep | Voice |
| `.browser` bar position, start page | keep | Browser, after the new Search engine setting |
| `.browser` `ContentBlockingSettingsSections` (ads, trackers, allowed sites) | move | Sites › Ads & trackers |
| `.sync`, `.data` | keep | Your data |
| `.help` | keep | Help & about |
| `.sharing` (a row on the root today) | move | A row inside Help & about |
| `.acknowledgements` | keep | Already linked from Help & about |
| `.scripts` (M2 `ScriptManagerView`, `ScriptDetailView`, `ScriptCodeEditor`, `ScriptHistoryView`) | move | Assistant › **Scripts & tools**. Only the root row moves; the pages are unchanged |
| `.debugSettings` | keep | Unchanged (DEBUG) |
| `ModelListSheet` (`.openAIModels`) | keep | From Models |

### Onboarding

| Existing | Kind | Where it lands |
|---|---|---|
| `OnboardingFlow` (`RootPresentation.onboarding`), `OnboardingPage`, `OnboardingHeader`, `OnboardingProgressDots`, `OnboardingBackdrop` | keep | Three steps |
| `OnboardingWelcomePage` | merge | Step 1's header |
| `OnboardingProviderPage` | keep | Step 1, for the Agent role |
| `OnboardingForumsPage`, `OnboardingForumIcon` | merge | Step 2 (any site; no forum badge) |
| `OnboardingDailyPage` | delete | Removed with the daily digest (2026-11-19, WUKO-182) |
| `OnboardingSyncCard`, `OnboardingDoneSyncRow` | merge | Step 3's "You're set" card |
| `OnboardingDonePage`, `ChecklistMark` | merge | Step 3's "You're set" card |
| `OnboardingPrivacyPage`, `PrivacyPoints` | cleanup | Goes with consent. Step 1 keeps the one line about keys |
| `ShareHowToGuide` | move | Help & about |

### Deleted by the cleanup (no migration)

`.termsGate`, `.aiConsent` (`AIDataConsentViews`), `.voiceConsent` (`VoiceConsentSheet`), `.podcastConsent` (`PodcastConsentSheet`), `.report` (`ReportSheet`), `.reportAIOutput` (`AIOutputReportSheet`), and the rest of `ModerationViews` / moderation UI. "Content blocking" in kind 1 of the old-code plan (roadmap section 9) means moderation's content filtering. The ad and tracker blocker (`ContentBlocker`) stays and moves to Sites › Ads & trackers.

## Glossary

One word per thing, the same in the UI and the docs. The code column shows today's names. Code renames for Research are no longer needed, because those types are deleted in One loop (roadmap section 1). The new view this design adds, `PageCapabilitiesView`, is named here. The VoiceOver label "Agent" on today's Ask-the-forum mode (`AssistantStates.swift`) goes with the mode.

| Word (UI) | Means | Not called | Code today |
|---|---|---|---|
| **Agent** | The one loop with tools behind the input box. It reads and changes pages, and from One loop it also summarizes, searches forums, reads aloud and follows threads through tools. The only thing called Agent, and the only thing in gold or with the ring | browser agent (in the UI), assistant, Research | `BrowserAgent`, `ToolRegistry`, `ModelRole.browserAgent` |
| **Assistant** (the panel) | The one panel beside the page: the conversation, the suggestion row and the input box. Its title is always "Agent" | AI drawer, mode | `AssistantPanel` |
| **Suggestion** | A question above the input box that you could type or say yourself. A tap sends it; one ending in "…" fills the box for you to finish. Shown only where it applies, never greyed out | quick action, mode, shortcut | new |
| **Conversation** | Everything in the panel: your messages, one row per tool call, the Agent's replies and the tool results. It holds one or more tasks. One Agent remembers it. In One panel, a tapped forum result reaches it as attached context | chat, mode, session | `BrowserAgentSession` |
| **Task** | One request and the Agent's run for it, from your message to the final result. The unit of task export (M3, developer mode) | job, run | one run inside `BrowserAgentSession` |
| **Summary** | A structured summary of a thread or page, shown as the summary card | | unchanged |
| **Read aloud** | A spoken version of a thread or an answer. Asked for with "Read it to me"; it shows as the listen row. (Was "Podcast"; the two-host podcast and the daily digest were removed on 2026-11-19, WUKO-182) | podcast, Listen (as a button) | `Podcast/` (`PodcastPlayer`) |
| **Voice** | Talking to the Agent. In One panel the mic dictates into the box. From One loop the mic opens the voice session, which shares the Agent's tools, and its turns join the conversation | Listen | `Voice*` views |
| **Follow** | Get told when a thread has new replies. Asked for with "Notify me of new replies". The state, the switch and the confirmation say **Following** | Watch | `watchedTopics` |
| **Site** | Any website | | — |
| **Forum** | A site with a built-in adapter (Discourse, WordPress, Hacker News), or, from Learn on ask, one the page check recognises (it then gets the forum suggestions). Its grey speech-bubble badge shows only on Home's site tiles | | `SiteAdapter`, `Forum` |
| **This page** | What is saved for the current page and site: Following, scripts, tools, site switches. Its seal shows the host and script count | page info | new `PageCapabilitiesView` |
| **Script** | Saved JavaScript/CSS in ScriptStore that runs on matching pages. It changes the page (M2) or registers tools (Learn on ask) | userscript (only in export/import), extension | `ScriptStore` |
| **Tool** | A function the Agent can call. It comes from the app (built-in), a built-in adapter, a capability (summary, read aloud, notify, follow), a script, or the site (WebMCP) | action, command | `ToolRegistry`; source prefixes per roadmap section 5 |
| **History** | Pages visited, conversations and results. Home's **Recent** shows its newest items | recent tasks | `HistoryView` |
| **Home** | The browser's start page | | `HomeView` |
| **Workspace** (M3) | The Agent's file folder, visible in Files | | — |
| **Audit log** (M3) | The record of every tool call | history | — |
| **Developer mode** (M3) | A switch in Settings › Agent that shows raw requests and replies, tokens per step and task export; later the site inspector and tool trial run | debug mode | — |

## Checks before implementing

- **Every setting appears once.** Every current settings page has one destination. Pages that move whole keep all their sections, and the pages that split (`.agent`, `.summaries`, `.browser`, the root) are listed section by section.
- **The same panel everywhere.** Opening the panel on a forum thread and on an ordinary page shows the same title row ("Agent" and the This page seal) and input box with its mic. Only the suggestions differ (artboards 1 and 2). No mode or target switch appears anywhere.
- **A tap equals typing.** Every suggestion's text, typed or said, asks for the same thing. In One panel the forum search gap above is the one accepted exception.
- **No grey states.** No suggestion, row or button is drawn disabled outside the dashed placeholders.
- **Gold means Agent.** No gold fill or ring on anything that isn't the Agent or the one primary action. No purple, sparkle or gradient anywhere, and no capsule anywhere except the glass browser bar and its collapsed pill ([design-browser-bar-tabs-models.md](design-browser-bar-tabs-models.md)).
- **Order.** Implementation goes assistant panel, then settings, then home and onboarding. Each part ships alone within One panel (roadmap section 7).

The review rounds that shaped this page (the owner's ten points, roadmap v2, the third-draft feedback and the motion decision) are recorded in [design-unified-history.md](design-unified-history.md).

## Appendix: every other view in the code

Every public `struct …: View` / `ViewModifier` under `WukongMind/` is named on this page. The ones the tables above don't name:

| Views | Kind | Where they land |
|---|---|---|
| `SettingsProviderPage`, `ProviderSettingsPage`, `ModelRolePage`, `ModelRoleRow`, `ProviderSetupForm`, `ProviderMenu`, `ProviderBadge`, `ProviderTestStatusView`, `APIKeyField`, `ModelField`, `AppleIntelligenceStatusView` | move | Settings › Models |
| `SettingsAgentPage` | keep | Becomes Agent: its research sections become the Forum search section |
| `SettingsSummariesPage` | merge | Batching and instructions → Models › Summaries; pacing → Sites › Reading pace; chat context goes |
| `SettingsWatchedPage` | move | Sites › Following |
| `SettingsForumsPage`, `PinnedForumsEditor`, `ForumRow`, `ForumTile`, `ForumTileLabel`, `ForumSwitcherLabel` | move | Sites › Forums (tiles reused by Home's Sites grid) |
| `SettingsBrowserPage` | keep | Browser, minus ads & trackers |
| `SettingsDigestPage`, `PodcastTodaySection`, `PodcastDisclosure`, `DigestIcon` | delete | Removed with the daily digest (2026-11-19, WUKO-182) |
| `SettingsVoicePage` | keep | Voice › Voice |
| `SettingsSyncPage`, `SettingsSyncRow`, `SyncStatusRow`, `SettingsDataPage` | keep | Your data |
| `SettingsHelpPage`, `SettingsAcknowledgementsPage`, `SettingsSharingPage`, `ShareStepRow`, `ShareSheetIllustration`, `ShareActionsIllustration` | keep | Help & about |
| `SettingsDestination`, `SettingsIconRow`, `SettingsRowLabel`, `SettingsStatusPill` | keep | Settings building blocks |
| `AgentView` (`AgentPanel.swift`) | delete | One panel: shows the run behind "Search this forum…" as tool rows and a sourced answer. Deleted with the Research loop in One loop |
| `ForumHomeState`, `NotForumState`, `MaybeForumState`, `AssistantLoadingState` | merge | Page states, section 1 |
| `AssistantForumIcon`, `AssistantForumPill`, `AssistantForumRow`, `AssistantProgressBar`, `WorkProgressBar`, `WorkProgressCard`, `TypingIndicator`, `DrawerStatusRow`, `DrawerSummarySections`, `ChatBubble`, `PostPreviewView` | keep | Travel with the summary card and the sourced answer. `ChatBubble` stays for the conversation's bubbles |
| `AIDrawerModifier`, `AIDrawerCoordinator`, `PanelResizeHandle`, `DebugWindowWidth`, `RouterHost`, `HomeDestinations` | keep | Hosts and routing, unchanged |
| `OnboardingFeatureRow`, `OnboardingIconTile` | keep | Onboarding building blocks |
| `MarkdownView`, `MarkdownBlockView`, `CitationChip`, `TranslateButton`, `NewRepliesDot`, `BrandAppIcon`, `BrandGlyphLayout`, `BrandGlyphShape`, `DCCardModifier`, `DCSectionHeader`, `DCStatusChip` | keep (restyled) | Shared components. The `DC*` modifiers take the design system's tokens, and the `Brand*` views give way to its Logo |
| `DCPill`, `SettingsIcon`, `ForumIcon` | keep (restyled) | `DCPill` becomes the design system's Seal, `SettingsIcon` its ListRow tile (ink; gold for the Agent), `ForumIcon` the site tile in its own colour |
| `AIDataConsentPage`, `AIDataFlowSection`, `TermsGateView`, `TermsAgreementCard`, `TermsPoints`, `ReportForm`, `ReportEmailFallback`, `ModerationSettingsSections`, `BlockedUsersPage`, `FilteredWordsPage` | cleanup | Deleted with consent, terms and moderation |

Private and file-private helper views travel with the screen that defines them.
