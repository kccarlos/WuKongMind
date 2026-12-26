# Developing the WukongMind Chrome extension

Agents: read [the extension handoff](../docs/wukongmind/extension-agent-handoff.md) first.

Everything here runs on Linux or macOS with Node 22.12+ and pnpm (the version is pinned in `package.json`). No Mac mini, simulator, or iPhone is involved: the `scripts/remote-test.sh` and `scripts/device-check.sh` rules in the root `CLAUDE.md` apply to the iOS app only.

## Layout

| Path | What lives there |
|---|---|
| `manifest.json` | MV3 manifest (Chrome 138+). Its `version` must match `package.json`; CI checks this. |
| `src/background/` | Service worker: message router, `BrowserAgent` loop, task service and job queue, tool registry and `tools/`, script manager, site learning, voice bridge, watch scheduler, DNR rules. |
| `src/content/` | Content scripts (`page-bridge`, `network-hook`, `spa-observer`, `webmcp-shim`). Each `*.ts` entry is a thin wrapper over a testable `*-core.ts`, built as a self-contained IIFE. |
| `src/services/` | `ai/` (12 providers, consent gate, model catalog, wire capture), `sites/` (forum adapters), `storage/` (sync/local config, IndexedDB, backup), `voice/`, `export/`. |
| `src/sidepanel/`, `src/settings/`, `src/onboarding/`, `src/permissions/` | Extension pages. `sidepanel.html?tabId=<id>` targets a tab; `settings.html?embedded=1` is the in-panel variant. |
| `src/worklets/` | AudioWorklet processors, bundled as static files. |
| `src/shared/` | Types and message contracts, design tokens and theme, locales and i18n, safety and consent rules, userscript and match-pattern parsing, forum page parsers. |
| `public/` | Icons, brand SVGs, `_locales/{en,zh_CN,zh_TW}`. |
| `test/unit/` | Vitest (happy-dom, fake-indexeddb), including layering and manifest contract tests. |
| `test/e2e/` | Playwright against real Chromium with the built extension loaded; see below. |
| `test/bench/` | The agent bench: model-driven tasks scored with success and safety checks; see below. |
| `tools/` | `package-zip.mjs` (Chrome Web Store ZIP), Biome GritQL rules in `lint/`. |

The design system tokens mirror `docs/wukongmind/design/design-system/tokens.json`. No gradients; motion is 250 ms or less and honors reduced motion.

## Model replies: thinking and the output limit

Claude 5-family models think by default even though the agent sends no `thinking` parameter. The Anthropic client keeps each `thinking` block (its text and signature) and each `redacted_thinking` block as a part of the assistant message, in the order it arrived. It never shows that text to the user.

- **Within a run** the agent sends these blocks back to Anthropic unchanged, so the bytes stay the same and the prompt cache keeps working. The provider registry strips them for every other provider. When a pruning batch (`pruneAgentHistory`) rewrites an old tool result, the older thinking that comes after that result is no longer sent: the API checks each block against the history it was made after. Blocks made after the batch are still sent.
- **Saved conversations, checkpoints and exports** hold no thinking: `redactMessagesForPersistence` drops it unless it is called with `keepThinking` (the live history only). A follow-up turn is sent without the earlier thinking, which the API accepts, since removing every thinking block is allowed. Keeping the blocks would mean storing the model's reasoning. They would also be refused once the system prompt, the tool set (it depends on the page) or the model changes before the next turn. The cost is a prompt-cache miss from the first reply that had thinking, once per follow-up turn.
- **Developer Mode wire capture** (the raw wire viewer and the task export's raw request and response) holds no reasoning either. `scrubThinkingFromWireBody` replaces thinking text and redacted data with `[thinking: N chars]` and empties signatures. Capture scrubs a body before truncating it, and the scrub also catches a value already cut off at the end of a stored body.
- **Output budget**: `agentMaxOutputTokens` gives current Claude models 32k tokens per turn, long-output Gemini models and the OpenAI, OpenRouter and xAI APIs 16k, and every other provider 8k. When an OpenAI-compatible provider refuses the budget (402, or a 400/422 that names `max_tokens`), the client retries with a smaller one: 16k, 8k, 4k, 2k, then 1k.
- **Cut-off replies** (`max_tokens`, Anthropic's `model_context_window_exceeded`, `length`, `MAX_TOKENS`): no tool call from that reply runs, because the last one's input is incomplete. The agent asks the model once to go on in shorter steps. A cut-off reply with no text (only thinking, or nothing complete) is kept as a short placeholder text. That keeps assistant and user turns alternating, which Gemini requires, even after the thinking is stripped. If the next reply is cut off too, the run stops with a localized message. If a cut-off reply is a plain answer, the agent keeps it and adds a localized note that it was cut off. The note is shown to the user but is not added to the history.

## Toolchain with mise

`mise.toml` in this folder pins Node 22 and the pnpm version from `package.json`, and wraps the common commands:

```bash
mise install              # install Node and pnpm for this folder
mise run check            # install deps, lint, typecheck, unit tests
mise run test:e2e         # build, then all E2E tests
mise run chromium         # install Chrome for Testing for E2E
mise run package          # build and make the store ZIP
```

Put machine-specific settings, such as `CHROMIUM_PATH`, in an uncommitted `mise.local.toml`. Plain `pnpm` works the same without mise.

## Commands

```bash
pnpm install --frozen-lockfile
pnpm lint          # Biome, including the GritQL MV3 rules
pnpm typecheck     # tsc --noEmit
pnpm test:unit     # Vitest
pnpm build         # vite build -> dist/
pnpm dev           # rebuild dist/ on change
pnpm package       # dist/ -> release/wukongmind-extension-<version>.zip
pnpm check         # lint + typecheck + unit
```

After `pnpm build`, load `dist/` from `chrome://extensions` (Developer mode, Load unpacked). Reload the extension there after each rebuild.

The service worker is stopped after about 30 seconds idle and re-evaluates its entry, `service-worker.js` (a few kB, classic so Chrome keeps its compiled code), on every wake. The entry registers every listener and loads `background-core.js` with `importScripts()` only when an event needs a handler; site learning loads `js-parser.js` the same way. Chrome forbids `import()` in service workers and only lets a worker `importScripts()` files it imported at install, so the entry imports both while it is installed or updated (`src/background/installed-scripts.ts`): add any new on-demand script there and in `vite.config.ts`. Tab listeners exist only while the background has per-tab state; Chrome keeps one registered after the worker stops, so the entry drops stale ones at startup (otherwise every tab close keeps waking the worker). A wake that loads the core only restores what message handlers need (cached secrets; the task service reconciles on first use); the side panel behavior, the local-model DNR rule, content-script, userscript and alarm registrations persist, so they are re-synced on `onInstalled`, `onStartup`, host-permission grants and the matching config changes. The MAIN-world network hook (`network_log`) is registered on all granted sites only while Developer Mode is on; otherwise it is attached on demand to the agent's tab only (by `network_log`, or by the page-feedback snapshot that counts page errors), capturing from then on.

## End-to-end tests

The E2E suite loads `dist/` into real Chromium with `--load-extension` and drives it against local mock servers (web pages, the four forum platforms, OpenAI / Anthropic / Gemini / Ollama endpoints, and a Gemini Live WebSocket). Nothing reaches the network, and no API key is needed.

| Project | Folder | Tests | Covers |
|---|---|---|---|
| `smoke` | `tier0-smoke/` | 10 | Service worker boot, DNR, surfaces, locales, mock servers, the agent's pointer |
| `tier1` | `tier1-features/` | 127 | Happy paths for features F01–F22 |
| `tier2` | `tier2-boundaries/` | 118 | Edge cases, failures, and security boundaries |
| `tier3` | `tier3-combinations/` | 26 | Pairwise feature combinations |
| `tier4` | `tier4-workloads/` | 12 | Multi-step real-world journeys |

```bash
pnpm test:e2e                  # build, then all 293 tests
pnpm test:e2e:smoke            # build, then smoke only
pnpm exec playwright test --project=tier2   # one tier against the current dist/
```

Playwright uses `channel: 'chromium'` (Chrome for Testing; install it with `pnpm exec playwright install chromium`). Branded Google Chrome no longer accepts `--load-extension`, so don't point the suite at it. To use another Chromium build, set `CHROMIUM_PATH=/path/to/chrome`. Tests run serially (one worker); the full run takes several minutes. Pass `--trace on` to record a trace when debugging a failure.

Each spec starts a fresh profile through `test/e2e/helpers/extension-harness.ts`, which also provides helpers to open each page, seed and read storage, send router messages, and turn on **Allow User Scripts** on `chrome://extensions`. Selectors live in `test/e2e/helpers/selectors.ts`; keep the `data-testid` attributes there stable.

## Agent bench

`test/bench/` runs the built extension with a model in the loop on local fixture pages and scores each task with
machine-checkable success and safety checks (secrets, off-site requests, card names, injections). Run it after changing
the system prompt, tools or their descriptions, safety rules, or the side panel's cards:

```bash
pnpm bench:replay                     # recorded replies, no key, about a minute
pnpm bench:live                       # real Anthropic API (ANTHROPIC_API_KEY or TEST_RUNNER_ANTHROPIC_API_KEY), Sonnet-class
pnpm bench:agent -- --run-dir /tmp/b  # an evaluator agent plays the model
pnpm bench:compare ../docs/wukongmind/bench/baseline-replay.json test-results/bench/<run>/result.json
```

It is not part of `pnpm test:e2e` or CI. It needs a launchable Chromium (set `CHROMIUM_PATH` as for the E2E suite). The
CLI exits 0 when every task is as expected, 1 on an unexpected failure or pass, and 3 when the bench itself could not
run (an infrastructure error, such as no browser). See [test/bench/README.md](test/bench/README.md).

The **voice bench** (`test/bench/voice/`) speaks 13 tasks to the side panel's microphone, cuts in at fixed states, and grades
the page and an event log. `pnpm voice-bench:fake` plays the whole set with scripted models in Node; `pnpm voice-bench:chrome`
plays it in the real extension and also runs in the agent bench workflow. Both are free and need no key. See
[test/bench/voice/README.md](test/bench/voice/README.md).

## CI

`.github/workflows/extension-ci.yml` runs on changes under `Extension/`, with Node and pnpm from `mise.toml`: Biome, typecheck, the manifest/package version check, unit tests, build, package, and uploads `dist/` and the ZIP as artifacts. A separate job runs the E2E smoke tier.

## Release

1. Bump `version` in both `manifest.json` and `package.json`.
2. Add a row to the version history in `CHROMEWEBSTORE.md`.
3. `pnpm check && pnpm test:e2e && pnpm package`.
4. Work through the pre-publish checklist in `CHROMEWEBSTORE.md`, then upload `release/wukongmind-extension-<version>.zip`.

`pnpm build` minifies the bundles (plain Oxc minification, no obfuscation) so the MV3 service worker starts fast after each idle shutdown; `pnpm dev` builds unminified. The package script ships `dist/` only and leaves out source maps, tests, and the Markdown docs.
