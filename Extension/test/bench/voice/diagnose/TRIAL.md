# Does the audio tool help? A comparison

Not run yet: it costs money (one coding agent, 48 short sessions). **An agent that takes part must not see this file,
`planted.ts` or the answers.** Give it a copy of the repository without them.

**Question.** Does a coding agent that cannot hear find the cause of a broken voice run more often, or with less work,
when it has `listen`?

**Material.** Eight runs with one planted fault each (`planted.ts`), made with fake models:

| Fault | Stage | Place | Can `listen` show it? |
|---|---|---|---|
| voice-talks-on | report | the voice model | yes, and the timeline too |
| clip-fades-into-noise | hear | the clip file | yes, only `listen` |
| sound-clipped-on-the-way | hear | the sound on its way | yes, only `listen` |
| first-word-cut-off | hear | the sound on its way | yes, only `listen` |
| misheard-clean-sound | hear | the voice model | yes, by finding nothing |
| turn-taken-too-early | endpoint | the voice model | no |
| hand-off-lost-a-detail | handoff | the hand-off | no |
| backend-late | do | the backend | no |

In four of them the grader and the timeline say `hear` and look alike. Only the sound tells whose fault it is. The last
three are there to see whether the tool wastes time or misleads.

```sh
pnpm -s voice-bench:diagnose planted --out /tmp/runs --truth /tmp/truth.json --seed 1
```

**Two arms**, same agent, same model, same prompt, same files except these:
- *with*: `timeline`, `perfetto`, `listen`, GUIDE.md.
- *without*: the same, but the command `listen` and every mention of it removed. The WAV files stay, so the agent may
  write its own analysis. That is the honest alternative.

**Order.** Each run is a new session, so nothing is learned from the last one. Three seeds give three orders and three
answers per fault and arm: 8 x 2 x 3 = 48 sessions. The runs are called run-1 to run-8; their names say nothing.

**The answer** that the prompt asks for, and nothing more: `{ "stage": "...", "place": "...", "why": "..." }`, with the five
stages and the five places of `planted.ts` listed in the prompt.

**Measured**, per session: stage right; place right; steps (tool calls); tokens; whether `listen` was used. Stage and place
are compared with the truth file by a script, not by a person.

**Rule, fixed before the first session.** Keep `listen` if both hold:
1. On the five sound faults (15 sessions per arm), stage *and* place are right at least 4 more times with it than without.
2. On the other three (9 per arm), it is not wrong more often by 2 or more, and does not use over 25 % more tokens.

Otherwise remove it, and keep the timeline and the recorder. With numbers this small, a difference of 1 to 3 is noise
and counts as "does not help". If only the first rule fails because both arms are nearly always right, the faults are too
easy: say so and make harder ones, instead of calling it a draw in the tool's favour.

**What it cannot show.** The faults are clear-cut and the clips are tones. In real runs, with speech, the verdicts in the
tool log (`try-log report`) are the second source.
