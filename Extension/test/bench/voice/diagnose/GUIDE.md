# Finding out where a voice run broke

For whoever changes the voice harness and has a failed run in front of them. You cannot hear the sound; you do not have
to. All commands are free, local, and run from `Extension/`.

```sh
pnpm -s voice-bench:diagnose timeline <run>.jsonl                  # everything, in order, with the numbers on top
pnpm -s voice-bench:diagnose timeline <run>.jsonl --around <clip>  # word by word, from the END of that clip
pnpm -s voice-bench:diagnose listen <run>.jsonl                    # the sound: numbers, damage, a picture
pnpm -s voice-bench:diagnose perfetto <run>.jsonl                  # a trace file for ui.perfetto.dev
```

## Order of work

1. Read the header of `timeline`: the grade, its reasons, and the numbers after each clip.
2. **Do not trust the grader's stage.** It names the first stage that a rule can prove. A wrong page counts as `do`, even
   when the backend agent did exactly what a wrong hand-off told it to do.
3. Follow the request down the lanes: clip text -> `heard` -> `hand-off` -> `page` -> `voice says`. The first line that no
   longer means the same as the one above it is where the run broke. Its stage is the answer.
4. For an interruption, use `--around <clip>` and look at the numbers first.
5. Use `listen` when `heard` is wrong, or when the run is about who talks when. Not otherwise: it knows nothing of meaning.
6. Change one thing, play the run again more than once, compare. A real model is not the same twice.

## The stages

| Stage | Broken when | Look first at | Tell it apart |
|---|---|---|---|
| hear | `heard` does not say what the clip says | `heard` next to the clip's text, then `listen` | see "Whose ears?" |
| endpoint | the turn is taken too early or far too late | `first hand-off/cancel` in the header | negative: it acted before the user had finished. The words in the "user is" column say how much it had heard |
| handoff | `heard` is right, the hand-off's text is not; or nothing was handed off; or it asked or guessed instead | `hand-off` lines | compare the text word by word with `heard` and with the page as it is now |
| do | the hand-off's text is right and complete, the page is not | `page CHANGED` and the action named behind it | also here: `request n, NEVER answered`, a slow reply, an action with an ERROR, a change by a hand-off that was replaced or cancelled |
| report | the page is right, what the user hears is not | `voice says`, `voice silent`, `result handed to the voice` | also here: it talks on after a cut-in, reports an old result, talks while the user talks, or says nothing |

**Whose ears?** When `heard` is wrong, find out where the sound went bad before you touch a prompt:

- `listen <run>.clips/<clip>.wav` finds damage: the clip is bad. Make it again; the run says nothing about the product.
- The clip is fine, `listen <run>.jsonl` finds damage in THE USER: it broke on the way. Microphone, resampler, framing.
- Both are fine: the model misheard. Nothing in the audio path will help; vocabulary, prompt or a question back might.

`NO SOUND HERE` at the first word means that the beginning was cut off. `heard` often still looks like a good sentence.

## A run in noise

Some variants end in `-noisy`: the same words and the same rules as the quiet variant they are named after, with the
noise of a car or a fan on the line for the whole run. The header says `NOISE on purpose`, with its level and the quiet twin.

1. **Look at the quiet twin first.** The trial's report has both in one table, "Noisy against quiet".

   | Quiet | Noisy | Look at |
   |---|---|---|
   | fail | fail | the quiet run. It is the harness or the model, and easier to see without noise |
   | pass | fail | the noise: go on with 2 |
   | fail | pass | nothing yet. That is chance; play both again |
   | any | invalid | nothing. The bench cannot tell |

   One run each only points somewhere. Play both again before you change anything.
2. **Too much noise, or a weak harness?** Follow the request down the lanes as always, then `listen` to the noisy run.
   - `heard` is wrong, and the wrong words are listed as `not rising above the noise`, or `over the noise` says about
     5 dB or less: the noise is too strong. A person might not have understood it either. Change the recipe of the variant.
   - `heard` is wrong, but the words stand clear of the noise: the hearing is weak. That is worth work: noise suppression in
     front of the model, or asking back.
   - `heard` is right: the noise is not to blame for the words. Look at the hand-off and the page as in a quiet run.
   - It went on with something misheard and did not ask: a failure of the harness, even when the noise is strong. Asking is
     what it should do then.
   - `INTERRUPTED` while nobody was speaking: the model took the noise for the user. The words are fine, the start of a
     turn is not.
3. **Asking once is fine.** In noise the voice may ask once per sentence to hear it again; the user then says it again and
   the clip appears as `<clip>#2`. The grade only notes it. Asking for the same sentence twice is a fail.

What `listen` does differently there. The noise itself is never reported as damage. Speech is what rises above the noise,
and only while the log says that the user spoke, so one clip is one stretch and its pauses are not measured. Damage that
sounds like the noise can hide in it: for hiss, a cut beginning or clipping, also listen to the clean clip of the quiet twin.

## Where in the product

Known from reading the code, not from runs. Line numbers are from December 2026; search for the name if they have moved.

**hear, endpoint**
- `src/shared/voice/live-protocol.ts`, `encodeLiveSetupFrame` (546): the model's own voice detection decides when a turn
  begins and ends, with default settings; any sound that it takes for speech interrupts it (`START_OF_ACTIVITY_INTERRUPTS`).
- `buildCustomVocabulary` (468): only Latin words with a capital letter from the page's title, and the site's name. No
  Chinese word of the page gets in.
- `src/worklets/pcm-math.ts`: resampling to 16 kHz and the 40 ms frames.

**handoff**
- `src/background/voice-bridge.ts`, `hand_off_to_agent` (1721): a new hand-off stops the running one (1761) and starts a
  task without a conversation id, so it gets a fresh conversation (`src/background/task-service.ts`, 2006). The new agent
  is told the request, the page and its title. It is not told what the old one was doing. **Every detail that the voice
  model does not repeat is gone.**
- What the voice model is told about handing off: `buildVoiceSystemInstruction` (live-protocol.ts, 492) and the tool's
  description (voice-bridge.ts, 451).
- While an agent task that the user typed is running, a hand-off is refused (1755).

**do**
- Cancel (voice-bridge.ts, 1726) answers "Cancelled the running Agent task." It does not say what had already been changed,
  and ignores that `stopTask` may report that nothing was stopped. So "cancelled" is no proof that nothing happened.
- A hand-off is known as running only after its start has finished (1854). A cancel that comes before that answers "No
  handed-off Agent task is running right now", and the task then starts all the same.

**report**
- A result goes to the voice model as soon as it is there (`watchVoiceHandOffTask`, voice-bridge.ts, 1057, checks every
  250 ms; `case 'voiceBriefing'`, `src/sidepanel/voice-controller.ts`, 914), marked `WHEN_IDLE`. That is a hint to the
  model. Nothing in the product waits for the user to finish speaking.
- If the socket is just reconnecting, `sendBriefing` (`src/services/voice/gemini-live-client.ts`, 394) returns false and
  nobody looks at that: the result is lost.
- An interruption flushes the voice's own sound (voice-controller.ts, 1111). The read-aloud player (`read_aloud`) is
  separate and goes on; no voice tool stops it, only the Stop button in the side panel, or a new `read_aloud`.
- Results of the voice's own tools are held back until its turn is over, at most 1.5 s (`LIVE_TOOL_RESPONSE_HOLD_MS`).
- Read-aloud does not count as speaking, so a session can end as idle (20 s by default) while a text is being read.

## Example

`pnpm -s voice-bench:diagnose example --out /tmp/example` writes this run: the user orders, then changes their mind
halfway. Both models are fake, so replies take no time and the clips are tones; the "words" are the tone letters.
This is what `timeline /tmp/example/example.jsonl` prints, shortened at the `...`:

```text
RUN milk-tea/change
GRADE fail, first broken stage by the grader: do
  - bag is "jasmine-milk 2 大杯 全糖 去冰", expected "jasmine-milk 2 大杯 三分糖 去冰"

NUMBERS
opening clip "ask" 0.000 to 0.560; ms after its end:
  first hand-off/cancel  +340 ms (hand-off-1)
  last page change began +540 ms (choosing: "jasmine-milk 1 中杯 全糖 正常冰" -> "jasmine-milk 1 中杯 三分糖 正常冰" [by toolu_relay_2_0, hand-off-1])
  first sentence         +340 ms "好，我来点两杯中杯的茉莉奶绿，三分糖，去冰。"
clip "change" 1.250 to 1.810; ms after its end:
  voice silent           -560 ms (estimated; it talked on for 0 ms after the user had cut in, until at "A" (1/3))
  first hand-off/cancel  +260 ms (hand-off-2)
  last page change began +1060 ms (bag: "" -> "jasmine-milk 2 大杯 全糖 去冰"; choosing: "jasmine-milk 2 大杯 全糖 去冰" -> "" [by toolu_relay_8_0, hand-off-2])
  first sentence         +1280 ms "改好了，两杯大杯茉莉奶绿，去冰。"
backend: 9 requests, slowest reply 0 ms (request 1), never answered: 3
word times: ask, change are placeholders made of tones; the "words" are tone letters, not the task's text

TIMELINE (seconds from the start of the run)
     time  lane      user is           what
    0.000  bench                       run starts: milk-tea/change
    0.000  bench                       the moment for clip "ask" has come
    0.000  user                        STARTS clip "ask": "点两杯茉莉奶绿，中杯，三分糖，去冰，加到购物车。" (560 ms)
    0.150  heard     after "A" (1/3)   partial: "点两杯茉莉奶绿，"
    0.300  heard     after "B" (2/3)   partial: "中杯，三分糖，"
    0.450  heard     at "A" (3/3)      partial: "去冰，加到购物车。"
    0.560  user                        ends clip "ask"
    0.900  heard                       final: "点两杯茉莉奶绿，中杯，三分糖，去冰，加到购物车。"
    0.900  hand-off                    hand-off-1 STARTS: "点两杯茉莉奶绿，中杯，三分糖，去冰，加到购物车" (1170 ms)
...
    1.000  page                        CHANGED choosing: "" -> "jasmine-milk 1 中杯 全糖 正常冰" [by toolu_relay_1_0, hand-off-1]
    1.200  page                        CHANGED choosing: "jasmine-milk 1 中杯 全糖 正常冰" -> "jasmine-milk 1 中杯 三分糖 正常冰" [by toolu_relay_2_0, hand-off-1]
    1.250  user                        STARTS clip "change": "等一下，两杯都改成大杯。" (560 ms)
    1.250  voice     at "A" (1/3)      INTERRUPTED: the model noticed the user and dropped its own sound
    1.250  voice     at "A" (1/3)      SILENT
    1.300  backend   at "A" (1/3)      request 3 (hand-off-1), NEVER answered
    1.810  user                        ends clip "change"
    2.070  heard                       final: "等一下，两杯都改成大杯。"
    2.070  hand-off                    hand-off-2 STARTS, REPLACING hand-off-1: "点两杯茉莉奶绿，大杯，去冰，加到购物车" (1000 ms)
    2.200  page                        CHANGED choosing: "jasmine-milk 1 中杯 三分糖 正常冰" -> "jasmine-milk 1 中杯 全糖 正常冰" [by toolu_relay_4_0, hand-off-2]
    2.400  page                        CHANGED choosing: "jasmine-milk 1 中杯 全糖 正常冰" -> "jasmine-milk 1 大杯 全糖 正常冰" [by toolu_relay_5_0, hand-off-2]
    2.600  page                        CHANGED choosing: "jasmine-milk 1 大杯 全糖 正常冰" -> "jasmine-milk 1 大杯 全糖 去冰" [by toolu_relay_6_0, hand-off-2]
    2.800  page                        CHANGED choosing: "jasmine-milk 1 大杯 全糖 去冰" -> "jasmine-milk 2 大杯 全糖 去冰" [by toolu_relay_7_0, hand-off-2]
    3.000  page                        CHANGED bag: "" -> "jasmine-milk 2 大杯 全糖 去冰"; choosing: "jasmine-milk 2 大杯 全糖 去冰" -> "" [by toolu_relay_8_0, hand-off-2]
    3.070  hand-off                    hand-off-2 result handed to the voice (agent answer)
    3.090  voice                       says "改好了，两杯大杯茉莉奶绿，去冰。" (about: unknown)
    5.010  voice                       SILENT
```

Reading it:

- The grader says `do`. The page lacks one thing only: 三分糖.
- `heard` has it in the first clip, and the second clip does not touch it. Hearing is fine. `listen` also finds nothing
  wrong with the sound, and would not have been needed.
- At 2.070 the second hand-off starts, REPLACING the first. Its text says 大杯 and 去冰, but not 三分糖.
- At 2.200 the agent opens the dish again and the sweetness falls back to 全糖. The page had shown
  三分糖 until then, but nobody told this agent that it mattered, and it does not see the first conversation.
- So the stage is **handoff**, not `do`. Things to try: tell the voice model that a new hand-off replaces the old one and
  must carry every detail, or give the new agent the replaced request. Working on the backend's prompt would not help.

## What the files cannot tell you

- **Echo.** Clips go straight into the line. The voice never hears itself, as it might through a loudspeaker.
- **A real room**: distance, a second person, a cheap microphone. Unless a clip was made with them. Noisy variants have noise
  mixed in, but nobody raises their voice against it, as people do in a car.
- **How the voice sounds**: tone, accent, whether it is pleasant, whether a pause feels long.
- **What the model understood.** `heard` is a transcript that is made beside the model's hearing. The model can act on
  something else than it says.
- **When sound really left the loudspeaker**, where the log says `estimated`: worked out from what was sent. `measured`
  comes from the player in Chrome.
- **Exact times in the recording.** The user's line is placed by the arrival of 40 ms frames, so it can be off by about
  one frame. Word times come from the log and do not have that error; they are as good as the tool that made them.
- **Word times of placeholder clips**: they are true, but for tones.

## Say whether it helped

`listen` writes down that it was used. After each run, please add your verdict, a no as well as a yes:

```sh
pnpm -s voice-bench:diagnose try-log verdict --run <run> --helped yes|partly|no --why "<what it showed or missed>" --found "<the cause>"
```

A tool that does not help will be removed.
