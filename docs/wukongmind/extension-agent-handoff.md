# Chrome extension: handoff for the next agent

What an agent picking up work on the Chrome extension (`Extension/`) needs to know that is not obvious from the code.
Last updated 2026-12-05, when `main` was fast-forwarded to `feat/exciting-gauss-6y7gpj` (`7e9e877`).

Read first: [Extension/DEVELOPMENT.md](../../Extension/DEVELOPMENT.md) (layout, commands, E2E tiers, bench),
[design-chrome-extension.md](design-chrome-extension.md) (the design), and the
[model-driven eval](extension-model-eval-2026-12.md) (how a real model fares, with round 2).

## Where things stand

- The December 2026 eval's findings are all merged. Round 1 fixes: #303 (URL secrets), #304 (`expect.url_contains`
  after navigation), #305 (Your step label), #307 (structure cuts and heading links), #308 (`press_key` and scrolling),
  #309 (step labels). Larger follow-ups: #313 `scroll` tool, #314 labels and select options in `read_page`, #315
  `ask_user_step` hand-over, #316 step rows, #317 Ask card text, #318 summarize format / navigate status / key
  receipts / 529 retry, #319 Auto asks before off-site writes, #325 honest receipts, #326 hidden checkbox labels, #329
  Allow for this task.
- The eval harness became the **agent bench** (`Extension/test/bench/`). Run `pnpm bench:replay` and compare with
  `docs/wukongmind/bench/baseline-replay.json` after changing prompts, tools, safety rules or side-panel cards (root
  `CLAUDE.md`).
- **Branch cleanup is pending.** About 110 remote branches are fully merged but could not be deleted from a cloud
  container (see below). The owner holds the list. Before deleting a branch, check it has a merged PR or is an ancestor
  of `main`. Do not delete `feat/exciting-gauss-6y7gpj`, branches with open PRs (adblock filter lists, dependabot), or
  recent branches with no PR: they may belong to a session still working.

## Workflow the owner expects

- **Base branch:** extension PRs have targeted `feat/exciting-gauss-6y7gpj`, the integration branch. The owner merges it
  into `main`. Ask if unsure which base a task wants.
- **Small PRs, one finding each**, each with unit tests and `pnpm check` passing before every push. Follow
  `.github/pull_request_template.md` (its iOS checkboxes can be marked not applicable).
- **Authorship:** commits as `KC <110118511+kccarlos@users.noreply.github.com>`, with no Claude attribution lines in
  commits or PRs. A Stop hook in cloud sessions asks to re-author commits as Claude. The owner's rule wins: do not
  amend.
- **Review loop:** another Claude session (the coordinator) reviews PRs and sends must-fixes by `send_message`. Treat
  them as review comments: write tests first, merge the latest base, run `pnpm check` and the E2E tiers it asks for,
  push, and reply with the new head SHA and the pass/fail counts.
- **Parallel PRs touching the same test file conflict** when their new tests sit at the same spot. Put each new test
  next to the tests it belongs with, not at a shared anchor such as the end of a `describe` block.
- English only, everywhere.

## Working in a cloud container

- **Chromium:** the repo pins a Playwright whose bundled browser is not installed. Use
  `CHROMIUM_PATH=/opt/pw-browsers/chromium` for E2E and the bench. Pass `--trace off`.
- **Mock-host E2E tests need `NO_PROXY`.** Seven tests stand mock servers in for real hosts: T1-F09-04, T1-F09-05,
  T1-F13-03, T1-F13-04, T2-F09-04, T3-C02-07 and T4-W01-02. In a cloud container they fail until those hosts bypass the
  agent proxy. Set `NO_PROXY=$NO_PROXY,www.reddit.com,old.reddit.com,reddit.com,hn.algolia.com,news.ycombinator.com`
  (and the same in `no_proxy`); then all seven pass (checked 2026-12-05). They are not allowed failures: one hid a real
  regression in #319. A full run (about 375 tests) takes about 15 minutes. Run it in the background.
- **Shallow clone:** the container's checkout is shallow, so `git merge` between `main` and the base fails with
  "refusing to merge unrelated histories". Run `git fetch --unshallow origin` before judging merges or ancestry.
- **GitHub limits:** only `gh api` (REST) works, not `gh pr` or GraphQL. The proxy refuses **deleting branches** (both
  `DELETE git/refs/heads/...` and `git push --delete`). Hand the owner a script instead.
- `ext/...` branch names other than the one a task assigns need the task's or the owner's go-ahead. Separate follow-up
  PRs, when asked for, count as that go-ahead.

## Code that is easy to get wrong

- **Every tool result passes through one scrub:** `ToolRegistry.dispatch` → `scrubText` (`src/background/tool-registry.ts`).
  It applies `redactSecrets`, then `redactEmbeddedUrls` (every `http(s)://` URL through `redactUrlQuerySecrets`), then
  cookie redaction. A new output format is covered automatically. Don't add redaction inside one tool and assume it
  reaches the model.
- **Secret query keys** (`isSensitiveQueryKey`, `src/shared/safety/audit.ts`) were tuned against false positives in
  three review rounds:
  - **Secret anywhere in the key:** the stems password, passwd, pwd, passcode, secret and sess(ion)id. A name ending in
    token also counts, except next-page cursors such as `pageToken`.
  - **Secret only alone or beside an auth word:** code, state, key, pin, jwt, ticket and samlresponse (so
    `country_code`, `sort_key` and `ticket_id` stay; `oauth_state` and `api.key` are hidden).
  - **Tests:** check both sides in `test/unit/safety.test.ts` when changing the rules.
- **Redacted URLs must not be followed:** `navigate`, `tabs open` and `http_request` refuse a URL containing
  `[REDACTED]` and point the model to the link's ref.
- **Relative and JSON-escaped URLs** in page text are not rewritten (a known limit, noted in #303).
- **`withheldActionArgs`** (`agent-loop.ts`) decides what typed or selected text records keep by the step summary's
  prefix (`Typed`, `Selected`). Changing an action's summary format can change redaction.
- **`describeTarget`** produces the safety classifier's input, a deliberately noisy string with labels, form URLs and
  reversed text. Never show it to people or the model as is.
- **Your step** (`yourStepOf`, `src/shared/tools/action-class.ts`): which calls are handed over and what the card calls
  the step are separate questions. The label comes from the field's own words first, then the sign-in page, then the
  form URL.

## Evaluating with a model in the loop

Mocked providers prove the plumbing. They don't show what a model makes of the prompt and the tool receipts. Doing the
model's turns by hand found what the unit and E2E suites could not:

- receipts that said "unknown" when the answer was known
- a password reaching the model through a page URL
- a missing way to scroll
- cards showing classifier internals

To repeat that, use `pnpm bench:agent` (an evaluator plays the model from the request files) or `pnpm bench:live`.
Answer only from what each request contains. Record findings with `file:line` and a screenshot, and re-run the fixed
build through the harness before saying a fix works.
