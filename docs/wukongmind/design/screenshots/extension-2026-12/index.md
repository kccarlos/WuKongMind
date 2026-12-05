# Chrome extension side panel screenshots, 2026-12

Captured by `Extension/scripts/screenshots.mjs` from the built extension (`pnpm build`) with the e2e harness and mock servers. Mock data only: mock provider, mock pages on 127.0.0.1, no real accounts or keys. Chromium headless, panel widths 360 and 480 px, height 780, deviceScaleFactor 2. Names: `<state>-<width>-<light|dark>.png`.

| State | Shows |
|---|---|
| `empty` | Welcome: page header, mascot, "Ask anything about this page", page card (Summarize / Hide distractions), composer with scope and model seals and the Enter hint |
| `page-popover` | The "This page" popover opened from the header: title, host, scripts on this page, site access, Agent on this site |
| `answer` | One run: a Read page step row, the answer with a linked source, a `[1]` marker, a list, a "Sources · 1" list, and the answer action icons (copy, read aloud, keep, report), plus the suggestion row |
| `agent-your-step` | An agent run on a sign-in page: step row, then the "Your turn" card with Continue; ring shows needs-you, composer shows stop |
| `settings` | Embedded Settings (Models tab) at panel width |

Every image is captured in its own fresh browser profile, so no earlier conversation shows. The answer's source comes from a markdown link to the mock page in the mock provider's reply, which the panel turns into the Sources list (the same way the e2e test for cited answers does it).
