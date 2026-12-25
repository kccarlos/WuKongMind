# Voice bench (test-only, never shipped)

The foundation for measuring WukongMind's voice: what happens when the user stops, adds, asks or changes their mind
while the backend agent works. This folder has the instruments. **The bench's real tasks are not written yet**; the
self tests use one toy page (a switch and a text field).

The idea in four lines:

1. **Real sound in.** A clip goes into the side panel's microphone, not a transcript into the model.
2. **State, not seconds.** A clip is played when the page reaches a state, so a slow model is interrupted at the same point.
3. **One event log.** Everything is written to one list with times; graders and triggers read only that and the page.
4. **Three outcomes.** Pass, fail, and invalid (the bench cannot tell). Invalid is never a pass and is counted apart.

## Files

| File | What it does |
|---|---|
| `clock.ts` | The only source of time: a real clock, and a fake one for tests. |
| `events.ts` | The event log: types, JSONL in and out, removal of keys and audio, and `validateLog` (is there enough evidence?). |
| `audio.ts` | WAV in and out, test clips made of tones (`toneClip('q1', 'ACE')`), and the detector that reads them back. |
| `mic.ts` | The scripted microphone: one for the real side panel (replaces `getUserMedia`), one for Node. Same interface. |
| `live-server.ts` | Remote control for the mock Gemini Live server: the bench decides what the voice hears, says and calls. |
| `backend.ts` | A gate around any reply source: holds reply N until released. Also reads the agent's actions off the traffic. |
| `triggers.ts` | Plays a clip when the page is in a state; fires once, or is logged as missed. |
| `grade.ts` | The rules (stop, append, result while talking, half changed, stale result) and the grade. |
| `toy.ts` | The toy page. |
| `audio-path.voice.ts`, `playwright.voice.config.ts` | The proof in the real extension. |

## Run

```sh
cd Extension
pnpm exec vitest run test/unit/voice-bench   # Node only, about a second, no browser
pnpm voice-bench:audio                       # builds, then the real extension in Chromium; free, no key
```

`voice-bench:audio` needs a Chromium; set `CHROMIUM_PATH` as for the other suites. It prints PASS or FAIL per step and
writes the log to `test-results/voice-bench/audio-path.jsonl`. Neither command is part of `pnpm test:e2e`; the unit
tests run with `pnpm test:unit`.

## What proves what

| Claim | Node tests | Real Chromium |
|---|---|---|
| The product's resampler, 40 ms framing, `VoiceController` and Live client carry a clip to a WebSocket | yes | yes |
| A clip is played after a state change, once | yes | yes |
| The grading rules, the gate and the log checks | yes | not needed |
| The page override works in the extension's side panel, and Chrome's audio engine and worklet deliver the clip | **no** (stand-ins) | yes |
| Hand-off, held result and briefing through the service worker | **no** | yes |
| Echo, noise, a real microphone, a real voice model | no | **no** |

## Rules worth knowing before reading a grade

- **When a change starts.** A page change counts from the start of the action behind it, so a click made just before the
  grace period ends is allowed even if the page moves a moment later. With no known action, it counts when it was seen.
- **Who changed the page** is an inference: the action open at that moment. **What a sentence was about** (`about` on
  `voice_said`) must be set by whoever drives the run. With `unknown`, the rules that need it give invalid, not pass.
- **Wording is for people.** After a stop, `reportNeedsReview` lists what really changed next to what was said.
- **Quiet sessions end.** Silence is not activity: the product closes a voice session after 20 s by default. Runs set
  `idleTimeoutSeconds` higher.
