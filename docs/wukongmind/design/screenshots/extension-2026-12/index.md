# Chrome extension side panel screenshots, 2026-12

Captured by `Extension/scripts/screenshots.mjs` from the built extension (`pnpm build`) with the e2e harness and mock servers. Mock data only: mock provider, mock pages on 127.0.0.1, no real accounts or keys. Chromium headless, panel widths 360 and 480 px, height 780, deviceScaleFactor 2. Names: `<state>-<width>-<light|dark>.png`.

| State | Shows |
|---|---|
| `empty` | Welcome: page header, mascot, "Ask anything about this page", page card (Summarize / Hide distractions), composer with scope and model seals and the Enter hint |
| `page-popover` | The "This page" popover opened from the header: title, host, scripts on this page, site access, Agent on this site |
| `answer` | One run: a Read page step row, the answer with a `[1]` citation, a list, and the answer action icons (copy, read aloud, report), plus the suggestion row |
| `agent-your-step` | An agent run on a sign-in page: step row, then the "Your turn" card with Continue; ring shows needs-you, composer shows stop |
| `settings` | Embedded Settings (Models tab) at panel width |

Notes on the captures: in the 480 px `answer` and `agent-your-step` images the earlier run of the same tab is still above the new one, because the capture reuses one browser profile per colour scheme. That is a harness artefact, not a panel bug.
