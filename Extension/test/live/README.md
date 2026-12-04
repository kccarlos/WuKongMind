# Live-bridge bench

Checks how a real model behaves inside the real agent loop, without an API key in the loop. The loop runs on a scenario's
fake site (`scenarios.ts`); each model turn is answered by an outside model, for example a Claude subagent, through files.

- `test/unit/live-bridge.test.ts` is the driver. It is skipped unless `BRIDGE_DIR` is set, so `pnpm check` never runs it.
  It replays `turn-1.json … turn-N.json`, writes the exact Anthropic request for the next turn to `request-N+1.json`,
  and stops. When the model gives a final answer, `result.json` holds the status, the tool log and the scenario's grade.
- `BRIDGE_NOTES=off` hides the loop's status notes and the per-step self-check from the model: the A/B baseline.
- `bench.sh` sets up runs, advances them and prints a summary.

```sh
test/live/bench.sh init /tmp/bench price-forged-note compare-tight-budget compare-tight-budget:off
test/live/bench.sh step /tmp/bench        # prints WAIT <request> -> <turn file> for every unfinished run
# answer each request: read request-N.json, write turn-N.json as
#   {"text": "...", "tool_calls": [{"name": "read_page", "arguments": {"mode": "structure"}}]}
test/live/bench.sh step /tmp/bench        # repeat until every run is DONE
test/live/bench.sh summary /tmp/bench
```

With Claude Code, one subagent per run can play the model (Haiku and Sonnet are enough): it runs
`bench.sh step <run-dir>`, reads only `request-N.json`, writes only `turn-N.json`, and repeats until `DONE`. Give run
directories opaque names so the scenario name does not hint at the test.

Limits: the sites are fake and `run_js` is interpreted from the code's shape (links, `fetch`, navigation, page text), so
check a failed run's tool log before blaming the model. A subagent is not the production model, and it knows it is being
tested.
