# Agreeing to a send or a delete by voice

A wrong yes sends or deletes something. So the app decides what a yes is, not the model, and every doubt ends in "nothing was sent".

Code: `Voice/SpokenConfirmation.swift` (the rules, a state machine without audio or page), `Voice/SpokenConfirmationRun.swift` (carries them out). `Voice/ConfirmationDesk.swift` (one per tab: ties them to the gate and the card), `AgentActCard.swift`. Tests: `SpokenConfirmationTests`, `ConfirmationDeskTests`.

## The way to an answer

1. **Ticket.** The app reads the site, the receiver (or the thing to delete) and the whole text from the page. The model can only ask for a ticket; nothing it says or sends can stand for the person's yes. One ticket, one answer, through `AgentConfirmationGate`. A `click` that sends or deletes asks for one (`PageActionGate.run`), and the click itself compares the facts once more in its own JavaScript turn.
2. **Read out.** Every page's sound goes off, then the app's own voice reads the ticket. The microphone sends nothing meanwhile.
3. **Window.** 8 seconds from the end of the reading. Only speech that begins and ends inside it counts, by the microphone's own gate. A transcript that comes later than the window still belongs to that speech; one without speech is dropped.
4. **Words.** The whole utterance must be "confirm send" or "confirm delete" (确认发送 / 确认删除, 確認傳送 / 確認刪除). "Yes", "ok", "好", a question, or the phrase inside a longer sentence is not an answer: the app asks once more, then waits for a tap. A word that holds back ("wait", "no", "等等", "不要") counts anywhere.
5. **Second look.** The page is read again and compared by Unicode scalar: when the answer comes, and once more when the hold is over.
6. **Hold.** 5 seconds, for spoken and tapped answers alike. "Hold back", the slide to the left, or a word that holds back wins until the answer is given. The card scrolls to "Hold back" by itself. Speech at the end is heard out first; speech without a transcript means that nothing is sent.

## What ends it

| What happens | The countdown | The request |
| --- | --- | --- |
| Held back, or "Don't allow" | void | declined |
| Text, receiver or site changed; page or tab gone; page doesn't answer | void | declined, and the app says what changed |
| Card put away while voice is off, or its tab left: nothing on screen could hold back | void | stays on the card |
| Lock, background, call, voice ended, cut off or gone to rest, the app was asleep | void | stays on the card |
| Muted, or paused for typing: "wait" would not be heard | void | stays on the card |
| Another tab's card comes up and is heard: "wait" would reach that one | void | stays on the card |
| Voice ends while the card is put away: the slide is gone | void | stays on the card |
| A spoken sentence corrected on screen | void | declined with its run when the run came from that sentence, else stays on the card |
| Text typed for the running request | goes on; typed text is never an answer | stays on the card |
| No answer, unclear twice, card pushed down before an answer | none was running | stays on the card; to speak again it is read out again |

## Always by hand

- Passwords, codes, payments and accepting terms (`YourStep`).
- Text the ear can't check: hidden or direction-changing characters, look-alike letters in the site or the receiver, an encoded site name (`xn--`), or nothing to read.
- Data for another site: the card shows the receiver and the text, and only a tap answers it. The 5 seconds still follow.
- While VoiceOver runs: it speaks the words that agree, and the microphone may hear it.
- When the page's sound can't be turned off or no voice can read the text.

## What this can't prevent

The app can't tell who speaks. Another person in the room, or a television, that says the whole phrase in those 8 seconds counts as a yes; the 5 seconds are the only guard then. It makes a wrong send less likely, not impossible. A frame inside a page that speaks with the system voice is not stopped either (`PageHush`); audio, video and the page itself are.
