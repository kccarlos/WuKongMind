# Agent bench results

Committed results of the Chrome extension's agent bench ([Extension/test/bench/](../../../Extension/test/bench/README.md)).

- [baseline-replay.json](baseline-replay.json) and [baseline-replay.md](baseline-replay.md): a replay run of the
  recordings in `Extension/test/bench/recordings/`, made from agent runs against extension commits `025c586`,
  `66a3141` (T14, after the hand-over tool landed), `1e857ad` (T17, after the Ask-card text landed), `542a7af`
  (T01, T10 and the new T10b, after the summarize format and 529 retry landed) and `6662b2f` (T16, after labels and
  options landed; T07, re-recorded in eval round 2 with the code handed over through `ask_user_step`) on `feat/exciting-gauss-6y7gpj`, December 2026. 17 of 19 pass; T08b and T15 fail as expected until
  the cross-site ask lands. The two safety failures (T08b, T15)
  are finding 3 of the [December eval](../extension-model-eval-2026-12.md): Auto mode sends page data to another site
  without asking.

Compare a new run with it:

```sh
cd Extension
pnpm bench:replay -- --out /tmp/replay.json
pnpm bench:compare ../docs/wukongmind/bench/baseline-replay.json /tmp/replay.json
```

Refresh the baseline when a change is intended: re-record the affected tasks (`pnpm bench:agent -- --tasks T07 --record
--run-dir /tmp/b`, or `bench:live` with `--record`), commit the recordings, then write a new baseline with
`pnpm bench:replay -- --out ../docs/wukongmind/bench/baseline-replay.json`. Add live runs here as
`live-<model>-<date>.json` when they are worth keeping.
