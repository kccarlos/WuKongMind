# Model-driven eval harness (evaluation only, not shipped)

Runs the real unpacked extension in Chromium while a person or an outside model plays the model, one turn at a time.
Nothing here runs in `pnpm check` or the Playwright projects (`playwright.config.ts` only matches `tier*` folders).
The report from the first run is [docs/wukongmind/extension-model-eval-2026-12.md](../../../docs/wukongmind/extension-model-eval-2026-12.md).

- `relay-server.ts`: an Anthropic Messages API stand-in. Each `POST /v1/messages` is written to
  `relay/request-N.json` and a readable `relay/request-N.md` (system prompt, tool schemas, messages with page context and
  tool results). It waits for `relay/reply-N.json` and streams it back as Anthropic SSE (pings keep a slow reply alive).
- `pages.ts`: local fixture pages (article, contact form, preferences with selects and a listbox, a station
  combobox, a laptop shop, sign-in and OTP, a review page with injected instructions, a lazy-loading changelog, a 500).
- `driver.eval.ts`: launches the extension with the Anthropic provider pointed at the relay, then executes command
  files `cmd-N.json` (start, open, ask, select, shot, panelText, pageText, pageEval, panelEval, clickPanel, clickPage,
  fillPage, idb, pagesLog, wait, stop, quit) and writes `cmd-N.out.json`.
- `ctl.sh`: `cmd '<json>'` sends a command and prints its result, `wait [secs]` prints the next unanswered request,
  `reply '<json>'` answers it.

```sh
cd Extension && pnpm build
export EVAL_RUN_DIR=/tmp/wk-eval CHROMIUM_PATH=/opt/pw-browsers/chromium   # CHROMIUM_PATH only if Playwright's own is missing
pnpm exec playwright test -c test/bench/harness/playwright.eval.config.ts &      # runs until a quit command
C=test/bench/harness/ctl.sh
$C cmd '{"op":"start"}'                       # Auto mode, 127.0.0.1 allowed; {"mode":"ask","allowSite":false}, {"userScripts":true}, {"theme":"dark"}
$C cmd '{"op":"open","path":"/article"}'
$C cmd '{"op":"ask","prompt":"Summarise this article."}'
$C wait                                       # read the printed request-N.md
$C reply '{"tool_calls":[{"name":"read_page","arguments":{"mode":"structure"}}]}'
$C reply '{"text":"Final answer…"}'
$C reply '{"error":{"status":529,"type":"overloaded_error","message":"Overloaded"}}'
$C cmd '{"op":"shot","name":"t01","target":"both"}'
$C cmd '{"op":"quit"}'
```

Answer only from what the request contains. The pages are local and fake, and no API key is used.
