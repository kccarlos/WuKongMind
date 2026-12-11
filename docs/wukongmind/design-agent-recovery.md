# Agent: recovering a model turn

One table for a model turn that fails. AG2, AG6 and AG3 build it in that order.

| | The turn | What the app does | Built by |
|---|---|---|---|
| (a) | Refused as too long (HTTP 413, or 400 naming the context length) | Prunes harder (half the history budget, kept for the rest of the run) and resends once | AG2 |
| (b) | Reply cut at the token limit | Text continues at most twice. A cut tool call is not run and gets "your reply was cut off, send it in smaller parts" | AG6 |
| (c) | 429, 500, 502, 503, 504, 529, connection lost, no network | At most 3 tries. `Retry-After` is respected up to 20 s, else 2 s and 6 s | AG6 / AG3 |
| (d) | Timeout (300 s) | One retry only | AG6 / AG3 |
| (e) | Failed while the app was in the background | Waits until active, resends once | AG6 / AG3 |
| (g) | Refused over images (4xx naming them) | Sends no images for the rest of the run and resends once. A provider without image input is never sent any | AL1 |
| (f) | All of the above together | At most 5 requests for one turn, then the run fails with Retry | AG6 / AG3 |

Stop cancels the wait and the request at once, and the run is stopped. While it waits, the person sees one short status line ("Reconnecting, 2 of 3") in the running step.

## Retrying and waiting

- Rows (c) to (f) are one loop in `AIService`; its count is shared with row (a)'s resend, so one turn makes at most 5 requests.
- A `Retry-After` over 20 s ends the turn at once.
- Row (e): the request got no answer and the app is in the background, or went there during the request. A run going when the app leaves holds the same background grace as queued work.
- The status line shows during the wait and the repeated request; a timeout's one retry reads "Reconnecting, 2 of 2".
- Streams (summaries, thread chat, `complete`) retry only an overload (529, or 503 saying so), with the same tries and waits, and only before any text arrived.
- Voice reconnects after 0.5, 2 and 5 s; the first attempt of any other reconnect (GoAway, stall, hourly refresh, dead handle) does not wait. Stop ends the wait.

## Cut and empty replies

A reply is cut when its stop reason is `max_tokens` (Anthropic), `MAX_TOKENS` (Gemini) or `length` (OpenAI, Ollama). The per-turn limit is unchanged.

- Cut text is asked for the rest with one more user turn. The stored history and the screen get one joined reply, without that turn.
- Still cut after two continuations, or a continuation that brings nothing or fails: the text so far is shown with "The reply was cut off at the length limit." The history keeps the text without the notice. A failed continuation still fails the run.
- In a cut reply with calls, only the last call is incomplete: the earlier ones run. The cut call still uses a step.
- Each continuation is its own model turn, so rows (a) and (c) to (f) apply to its request.
- An empty reply with no call fails the run with Retry.
- Summaries and thread chat are not continued; they end with the same notice, also when only a section summary was cut. `complete` (GM_ai, scripts) returns the text as it came.

Not covered: Stop during a continuation drops the partial text, as it drops any unfinished reply; Apple Intelligence reports no stop reason.

## The history budget

`AgentHistoryPruner` trims what a request carries, never the stored history. Besides the `file_read` and screenshot rules (design-m3.md, "History trimming"):

- Sizes are UTF-8 bytes. Above 300,000 the oldest tool results become a one-line marker (the tool, its saved path if it has one) until 200,000, a batch at a time so the cached prefix holds. Every tool call keeps its result, and the newest results turn is never replaced.
- A prompt, new or stored, or a single result over the low mark keeps its head and tail.
- No remote model's context window is known to the app, so these are constants; row (a) covers a smaller model.
- A marker's path is the one the app recorded when it saved the result, never read from the result's text, so page text cannot get into it. A history stored before this field has markers without a path.

Edge cases the budget does not cover:

- Prompts, reply text and tool-call arguments are never replaced by markers (a prompt is only cut if it alone is over the low mark). Together they can exceed the budget.
- One halving (150,000 / 100,000 bytes) may not be enough for a model with a small window, and each new run starts at the full budget again.
- The newest results turn is never replaced, so many large results in one turn can exceed the budget until the next turn.
- Screenshots are not counted (the screenshot rule already limits them to a few).
- A head and tail is measured in characters from the average width, so mixed Latin and Chinese text can be somewhat over the mark.
- Context-length errors are recognised by status and message; this has not been checked against live providers.
