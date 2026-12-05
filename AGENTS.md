# Instructions for AI agents

WukongMind is a fork of Forumind into an agent browser for iOS/iPadOS. Start with [docs/wukongmind/README.md](docs/wukongmind/README.md) and [the requirements](docs/wukongmind/requirements.md).

- The owner's wiki at `~/Documents/vault/wiki` holds how they want agents to work and lessons from Forumind and their other Apple projects. Read `wiki/index.md` first, then only the pages the task needs (`profile/developer-style.md`, `projects/apple/index.md`).
- English first: code, docs, commits and pull requests.
- Live browser-agent checks (DEBUG, no saved state touched): launch with `-dc-browser-agent-live-prompt` on a simulator, or run `WukongMindUITests/PhysicalDeviceSmokeTests/testLiveBrowserAgentDarkAndHideSidebar` with `TEST_RUNNER_ANTHROPIC_API_KEY` set; unit tests use recorded responses.
- Real-device checks only via `scripts/device-check.sh` (it takes the shared-phone lock): never touch the physical iPhone outside it, not even for a quick `devicectl` check. See docs/DEVELOPMENT.md.
- Run simulator builds and tests with `scripts/remote-test.sh` (they run on the Mac mini); local `xcodebuild` only when the mini is unreachable (the script says so, exit 69). Device tests stay on `scripts/device-check.sh`. See docs/DEVELOPMENT.md.
- Chrome extension work: read [docs/wukongmind/extension-agent-handoff.md](docs/wukongmind/extension-agent-handoff.md) first (workflow, cloud-container quirks, known E2E failures, code that is easy to get wrong).
- Chrome extension: after changing its prompts, tools, safety rules or side-panel cards, run the agent bench (`cd Extension && pnpm bench:replay`) and compare with the baseline (`pnpm bench:compare ../docs/wukongmind/bench/baseline-replay.json <result.json>`); see `Extension/test/bench/README.md`.
- Chrome extension performance: after changing background listeners or boot work, content scripts, `read_page` or the side panel's refresh on tab switches, run the perf bench (`cd Extension && pnpm bench:perf -- --out /tmp/perf.json`) and compare (`pnpm bench:perf:compare ../docs/wukongmind/bench/baseline-perf.json /tmp/perf.json --fail-on-regression`); see "Perf bench" in `Extension/test/bench/README.md`.
