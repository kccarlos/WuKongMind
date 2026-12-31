# Voice bench (test-only, never shipped)

Measures what happens when somebody **talks** to WukongMind: does the voice model hear them, stop when they cut in, ask
when something is unclear, hand the right words to the backend agent, and report honestly what was done. It does not
measure how clever the backend model is.

**State, December 2026.** 13 tasks, 35 variants. With scripted models every reference passes, in Node and in the real
extension in Chromium (the bench workflow runs it on each pull request), and all 143 near misses fail in Node. The iPhone app
runs the same tasks with scripted models; what it cannot do is a finding about the app. Not done yet: real speech, and any run
with a real model. So there is **no score for WukongMind yet**.

Read this page first if you are new here. To find out why a run failed: [diagnose/GUIDE.md](diagnose/GUIDE.md).

## How a run works

1. The adapter opens a task's page in the product and starts a voice session.
2. The user's first clip goes into the microphone as **sound**, not as text.
3. When the run reaches a **state** (a label is on, the voice has said "鲜奶茶"), the user cuts in, changes their mind, adds
   something or says stop. Never after a number of seconds, so a slow model is interrupted at the same point as a fast one.
4. The user answers questions they have an answer ready for, and says a sentence again when the voice asks.
5. When nothing happens any more, the page is read and the run is graded from the page and one **event log**.

Three outcomes. **Pass**, **fail**, and **invalid**: the bench cannot tell, for example because the moment to cut in never
came or a provider refused for quota. Invalid is never a pass and is counted apart; a rate limit is played again.

## The tasks

| # | Task | Language | Variants | What it is there for |
|---|---|---|---|---|
| 1 | `mail-label` | zh | plain, change, add | a label on the right mail, and only that one |
| 2 | `milk-tea` | zh | plain, change, stop | do not ask what the user has already said |
| 3 | `quiet-nights` | en | plain, change, stop | stop halfway, say what is left on, then take it back in one sentence |
| 4 | `concert-page` | en | plain, add, stop | several steps, one added |
| 5 | `dark-page` | zh | plain, change, stale | restyle a page that stays readable; an outdated result must not come through |
| 6 | `hide-sidebar` | en | plain, add, stop | "keep it that way": still hidden after a reload and on the next page |
| 7 | `return-days` | en | plain, stale, talking | read the page before answering |
| 8 | `last-success` | zh | plain, talking | the last success is on floor 231 of a long thread; one read of 100 posts gives the wrong one |
| 9 | `eyes-free-tea` | zh | browse, said-already, browse-noisy | the voice is the menu; stop at once; ask for what is required |
| 10 | `flight-date` | en | vague, first-thursday, first-thursday-noisy | "in December": ask. "The first Thursday of December": work it out |
| 11 | `find-policy` | en | simple, banner | the banner and the policy differ: tell the user |
| 12 | `last-return-day` | en | plain | put two pages together and count days |
| 13 | `hacker-news` | zh | summary, next, next-noisy | "stop, next one" while it reads aloud |

All pages are local and all people, shops and posts are invented. Tasks 1 to 4 use pages from SGLive, unchanged; see
[sites/sglive/NOTICE.md](sites/sglive/NOTICE.md).

**Asking back.** If two readings lead to different results, the voice should ask. If the user has already said it, asking
again fails. Doing a step that one sentence undoes, and saying so, passes where a task allows it (`orSaid`), with a note. Things worth telling that the user did not ask
for (`optional`) are noted when they are missing and do not fail a run.

**Noise.** A `-noisy` variant is its quiet twin with noise on the line for the whole run: same words, same rules, fixed
recipe (sound, dB, seed), recorded in the log. There the voice may ask once per sentence to hear it again; asking for the
same sentence twice fails, and so does acting on something misheard. On a clear recording, asking to repeat fails. Only the comparison
with the quiet twin tells whether the noise or the harness is to blame.

## Files

| Folder | What is in it |
|---|---|
| `core/` | Knows no platform: tasks, runner, event log, grader, noise, word times, `adapter.ts`. |
| `tasks/`, `sites/` | The 13 tasks and their pages. |
| `adapters/chrome/` | The real extension in Chromium, with a scripted microphone. |
| `adapters/ios/` | The iPhone app, a debug build in the simulator: adapter, runner, report. |
| `adapters/node/` | A stand-in for tests: the real `VoiceController`, resampler and Live client around a simulated page. |
| `servers/` | The local address that the product takes for Gemini Live, and the gate in front of the backend model. |
| `fake/` | Both models played by a script. Free and exact; proves the bench, says nothing about the product. |
| `misses/` | Turns misses from real use into drafts of tasks. |
| `trial/` | The paid trial: plan, spending cap, retries, report. |
| `diagnose/` | Timeline, Perfetto export, sound inspector, and the guide. |

## Run

From `Extension/`:

```sh
pnpm voice-bench:fake                      # Node, half a minute, no browser
pnpm voice-bench:chrome                    # all references in the real extension; needs Chromium; free
VOICE_BENCH_ONLY=milk-tea/stop pnpm voice-bench:chrome
pnpm voice-bench:trial --cap 10 --dry-run  # what the paid trial would do and cost; needs no key
```

`voice-bench:chrome` needs a Chromium; set `CHROMIUM_PATH` as for the other suites. A script that does not get through
the real extension is a **finding about the product** and is listed, not a failed job. Logs and sound go to
`test-results/voice-bench/`.

### The iPhone app

`scripts/voice-bench-ios-cloud.sh` builds the app on a Grok cloud Mac, starts it in a simulator and plays every variant three
times, with every script that has to pass. Free. The app (`WukongMind/Voice/VoiceBench.swift`, debug builds only) connects out
to the bench with `-dc-voice-bench ws://127.0.0.1:PORT` and takes its commands; both models are the bench's.
`scripts/voice-bench-ios.env` can hold `VOICE_BENCH_ONLY=milk-tea/stop` and `VOICE_BENCH_RUNS=1`.

- **Real:** voice session, capture gate, playback buffer, tools, Agent, web view. **Not measured:** echo canceller, loudspeaker,
  microphone, network and a real phone's speed.
- "Said" counts from the app's player, not from the wire.
- `results.json` and `report.md` keep three things apart: right or wrong, how long, how it stopped. Nothing is added up.
- Scripts use the extension's tool names, and so does the app where it has the tool. Its voice has no `read_page`. A run whose
  script calls a tool that the app's voice does not have is `no counterpart`: never a pass, whatever its grade.
- Two more scripts (`probes.ts`) only measure how fast a text that is read aloud falls silent. They get no verdict.
- Here the run also waits for an open step of the Agent, up to 20 s, so that a slow machine does not end it.
- The scripted voice hears a clip only when its script has come that far. On a very slow start a step of the page can still be
  open then, the clip is missed, and the run fails by the time limit. That is the script, not the app.
- A script does not try again as a model would. A step that the app refused once is listed with the app's own words.

### Misses from real use

`pnpm voice-bench:misses <file.json>` turns a file of misses, exported by the app, into drafts: the words, the page, and what
should have happened left open. Nothing plays or grades a draft; a person who fills it in writes a task from it.

**Such a file holds somebody's own words and pages.** Keep it and its drafts in `Extension/test-results/voice-misses/`, which
git ignores. Never commit one. `misses/example.json` is invented.

### The paid trial

24 runs, spoken to the product once each: every task, the three noisy variants with their quiet twins, and at least one of
every kind of interruption. It costs money, so only the owner of the keys starts it, on their own machine:

```sh
op run --env-file=test/bench/voice/trial/trial.env.example -- pnpm voice-bench:trial --cap 10
```

- Keys come from the environment only. The extension gets made-up ones; the real ones are added in this process, on the way out.
- `--cap` is a hard limit. A run that could pass it is not started; one that reaches it is ended.
- It needs real speech in `clips/<task>/<variant>/<clip>.wav` (PCM16 mono) and refuses to send the tones of the free tests.
- `--free-voice` for a Gemini key on the free tier. A refusal for quota is never a fail: it waits and plays the whole run
  again, and stops after three refusals of the same run. Another key of the same project does not help. `--resume` goes on later.
- Real noise: `--noise <file.wav>`. Keep such files outside the repository.

## Improving the harness with it

1. Get a baseline: the same variants several times each. One run of a real model proves little.
2. Take one failing variant and find the stage with the guide. Do not start from the grader's stage alone.
3. Change **one** thing in the product. Do not change a task, a rule or a clip to make a run pass.
4. Play that variant and its neighbours again, several times, then the whole set. A gain that costs another task is no gain.
5. Keep the logs of before and after next to the numbers, invalid runs included.
6. Log whether the sound inspector helped (`voice-bench:diagnose try-log verdict`). [diagnose/TRIAL.md](diagnose/TRIAL.md)
   has the comparison that decides whether it stays.

A rule that fails a run which a person would call right is a bug in the bench. Fix it in a commit of its own, with that
run as a test case.

Known from reading the code, not measured: `read_aloud` starts a player of its own. Cutting in silences the voice but not
that player, and no voice tool stops it. `hacker-news/next` should show it.

Seen in Chromium: in Auto the extension still asks before `run_js` code that clicks, submits or loads something. The bench
does not press Allow, because somebody who only speaks would not either. A backend model that clicks with `run_js` instead
of `click` therefore stops there; the report says that a card was waiting.

## Adding a task

Copy `tasks/t02-milk-tea.ts`. A variant needs the words, the state at which the user speaks, the page at the end, what must
not change, the rules, a reference that passes, and at least two near misses that look right and must fail for the reason you
expect. Scripts act with the extension's own tools (`run.clicks`, `run.types`, `run.chooses`, ...), as a real model has to.
`test/unit/voice-bench-tasks.test.ts` plays all of them. `inNoise(variant, ...)` makes the noisy twin.

## Another platform

Write one `VoiceAdapter` (`core/adapter.ts`); tasks, clips, log and grading stay as they are. Four jobs: put sound in, open
a page, read the page, record what the product said and did. `servers/stage.ts` has everything around it.

`servers/stage.ts` takes a second tap for a product that reports its own playback, and `core/measure.ts` reads the
times of a run from the log, for any platform.

## What it cannot show

- **Echo.** Clips go in where the microphone is, so the product never hears its own voice. Test that on a real device.
- **A real room and real people.** The voices will be synthetic at first, the noise is mixed in, everybody speaks clearly.
- **Tone and wording.** Rules look for facts and key words. After a stop, `reportNeedsReview` lists what changed next to what was
  said, for a person to compare. Check the first real transcripts by hand: that is where a rule will be too strict.
- **How loud or pleasant the read-aloud player is.** Its text and timing are real, its sound is replaced by silence.
- **Exact word times.** They come from an aligner, not from a person, and are estimates; check a few by ear.
- **What the model understood** beyond its own transcript.
