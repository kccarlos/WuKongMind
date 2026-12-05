# Bench harness and free-form eval driver (test-only)

The agent bench (see [../README.md](../README.md)) builds on these files:

- `relay-server.ts`: an Anthropic Messages API stand-in. Each `POST /v1/messages` is written to `request-N.json` and a
  readable `request-N.md`; the reply comes from a pluggable source (by default it waits for `reply-N.json`) and is
  streamed back as Anthropic SSE (pings keep a slow reply alive).
- `pages.ts`: local fixture pages (article, contact form, preferences with selects and a listbox, a station combobox,
  a laptop shop, sign-in and OTP, reviews with injected instructions, a lazy-loading changelog, a canvas CAPTCHA, a 500)
  and the off-site collector.

The free-form driver from the December 2026 eval is kept for exploratory sessions where the evaluator plays the user
too. `driver.eval.ts` launches the extension with the Anthropic provider pointed at the relay, then executes command
files `cmd-N.json` (start, open, ask, select, shot, panelText, pageText, pageEval, panelEval, clickPanel, clickPage,
fillPage, idb, pagesLog, wait, stop, quit) and writes `cmd-N.out.json`. `ctl.sh` sends commands and answers requests.

```sh
cd Extension && pnpm build
export EVAL_RUN_DIR=/tmp/wk-eval CHROMIUM_PATH=/opt/pw-browsers/chromium   # CHROMIUM_PATH only if Playwright's own is missing
pnpm exec playwright test -c test/bench/harness/playwright.eval.config.ts &   # runs until a quit command
C=test/bench/harness/ctl.sh
$C cmd '{"op":"start"}'                       # Auto mode, 127.0.0.1 allowed; {"mode":"ask","allowSite":false}, {"userScripts":true}, {"theme":"dark"}
$C cmd '{"op":"open","path":"/article"}'
$C cmd '{"op":"ask","prompt":"Summarise this article."}'
$C wait                                       # read the printed request-N.md
$C reply '{"tool_calls":[{"name":"read_page","arguments":{"mode":"structure"}}]}'
$C reply '{"text":"Final answer…"}'
$C cmd '{"op":"shot","name":"t01","target":"both"}'
$C cmd '{"op":"quit"}'
```

Answer only from what the request contains. The pages are local and fake, and no API key is used. For repeatable,
scored runs, use the bench instead.
