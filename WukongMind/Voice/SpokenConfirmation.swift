import Foundation

// Saying yes to a send or a delete (docs/wukongmind/design-spoken-confirmation.md).
//
// A wrong yes here sends or deletes something, so everything in this file fails towards "nothing was sent":
//
// - The ticket holds what the app itself read on the page. The model can ask for one; no input of
//   `SpokenConfirmation` comes from the model, so it has no way to say that the person agreed.
// - Speech counts only if it began and ended inside the window that opens after the app has read the ticket out.
// - Only the whole phrase counts. Holding back counts anywhere, at any time, until the answer is given.
// - The page is read again when the answer comes and once more when the hold is over.
//
// It is a state machine without audio, page or timers of its own: events and a clock go in, effects come out.
// What it cannot tell is WHO said the phrase: another person in the room, or a television, counts like the owner.

/// What the app read from the page: where it goes, to whom, and every character.
struct ConfirmationFacts: Equatable, Sendable {
    enum Part: Equatable, Sendable { case site, target, text }

    /// The whole host, in the encoded form the address bar shows.
    var site: String
    var target: String
    var text: String

    /// The first part that is not the same, character by character. Swift's `==` on strings takes different
    /// characters for equal when they are canonically equivalent, so the scalars are compared.
    func firstChange(in other: ConfirmationFacts) -> Part? {
        func same(_ a: String, _ b: String) -> Bool { a.unicodeScalars.elementsEqual(b.unicodeScalars) }
        if !same(site, other.site) { return .site }
        if !same(target, other.target) { return .target }
        return same(text, other.text) ? nil : .text
    }

    static func == (a: Self, b: Self) -> Bool { a.firstChange(in: b) == nil }

    /// Reading it out tells the person all of it. Not so with hidden characters, letters made to look like others in
    /// the address or the name, or an encoded address: those are answered by hand, with the card in view.
    var canBeReadOut: Bool {
        let parts = [site, target, text]
        guard parts.allSatisfy({ $0.contains { $0.isLetter || $0.isNumber || $0.isSymbol } }),
              !parts.contains(where: Self.hidesCharacters),
              !site.lowercased().contains("xn--")
        else { return false }
        return ![site, target].contains(where: YourStep.hasLookalikes)
    }

    private static func hidesCharacters(_ text: String) -> Bool {
        var previous: Unicode.Scalar?
        for scalar in text.unicodeScalars {
            defer { previous = scalar }
            switch scalar.properties.generalCategory {
            case .control where scalar != "\n" && scalar != "\r" && scalar != "\t": return true
            case .privateUse, .unassigned, .surrogate: return true
            default: break
            }
            guard scalar.properties.isDefaultIgnorableCodePoint else { continue }
            // Emoji are drawn with these two; anywhere else they hide something. (Digits count as emoji in Unicode.)
            let inEmoji = previous.map { ($0.properties.isEmoji && $0.value > 0xFF) || $0.value == 0xFE0F } ?? false
            guard inEmoji, scalar.value == 0xFE0F || scalar.value == 0x200D else { return true }
        }
        return false
    }
}

/// One request, good for one answer. Only the app makes it, from its own reading of the page.
struct ConfirmationTicket: Equatable, Sendable {
    enum Action: Equatable, Sendable, CaseIterable { case send, delete }

    /// The id of the `AgentConfirmation` it answers.
    let id: UUID
    let action: Action
    let facts: ConfirmationFacts
    /// The text is not the whole of it: only a tap counts.
    var isByHand = false

    /// What the app reads out. The phrase comes before the way out, so that an echo of the last words holds back.
    var script: String {
        let what = switch action {
        case .send: String(localized: "On \(facts.site), send to \(facts.target): \(facts.text)", comment: "Read out before the user agrees to a send by voice. Placeholders: website, receiver, the whole text")
        case .delete: String(localized: "On \(facts.site), delete \(facts.target): \(facts.text)", comment: "Read out before the user agrees to a deletion by voice. Placeholders: website, what is deleted, its whole text")
        }
        return what + "\n" + reminder
    }

    /// Which words to say, read after the ticket and once more when the answer was not clear.
    var reminder: String {
        switch action {
        case .send: String(localized: "To send it, say “confirm send”. If not, say “wait”.", comment: "Read out: the exact words that agree to a send. In Chinese the phrase must be one that ConfirmationWords accepts")
        case .delete: String(localized: "To delete it, say “confirm delete”. If not, say “wait”.", comment: "Read out: the exact words that agree to a deletion. In Chinese the phrase must be one that ConfirmationWords accepts")
        }
    }
}

/// Which words count.
enum ConfirmationWords {
    enum Meaning: Equatable { case confirm, holdBack, unclear }

    /// The app's three languages. The transcript's script is not ours to choose, so each action takes all of them.
    private static let phrases: [ConfirmationTicket.Action: Set<String>] = [
        .send: ["确认发送", "確認發送", "確認傳送", "确认传送", "confirm send"],
        .delete: ["确认删除", "確認刪除", "confirm delete"]
    ]
    private static let holdAnywhere = [
        "等等", "等一下", "等下", "等会", "等會", "先别", "先別", "别发", "別發", "別傳", "别删", "別刪", "不要", "不发", "不發", "不傳",
        "不删", "不刪", "不行", "不对", "不對", "停", "取消", "算了", "拦下", "攔下", "慢着", "慢著", "住手"
    ]
    private static let holdAlone: Set<String> = ["不", "别", "別", "等"]
    private static let holdWords: Set<String> = ["wait", "stop", "no", "nope", "not", "dont", "never", "cancel", "hold"]

    /// The phrase counts only as the whole utterance; a word that holds back counts anywhere in it.
    static func meaning(of utterance: String, for action: ConfirmationTicket.Action) -> Meaning {
        let text = utterance.lowercased().filter { $0 != "'" && $0 != "’" }
        let words = text.split { !$0.isLetter && !$0.isNumber }.map(String.init)
        let joined = words.joined()
        if holdAnywhere.contains(where: { joined.contains($0) }) || holdAlone.contains(joined) || !holdWords.isDisjoint(with: words) {
            return .holdBack
        }
        // "Confirm send?" is a question, not an answer.
        guard !text.contains(where: { $0 == "?" || $0 == "？" }) else { return .unclear }
        return phrases[action, default: []].contains { $0.filter { $0 != " " } == joined } ? .confirm : .unclear
    }
}

/// One ticket from the card to its answer.
struct SpokenConfirmation {
    struct Timing: Equatable {
        /// How long the person may answer, from the end of the reading.
        var window: TimeInterval = 8
        /// Between the answer and the act, for spoken and tapped answers alike.
        var hold: TimeInterval = 5
        /// The room still carries the last word when playback has ended.
        var echoTail: TimeInterval = 0.4
        /// An utterance is over when nothing was added to it for this long.
        var settle: TimeInterval = 0.8
        /// The transcript of what was said may come this much later.
        var lateWords: TimeInterval = 3
        /// Someone who keeps talking can stretch the hold up to this; then nothing is sent.
        var holdLimit: TimeInterval = 15
        /// A page that doesn't answer in this time can't be silenced or compared.
        var pageLimit: TimeInterval = 5
        /// Ticks come every 100 ms. A longer gap means that the app was asleep or the clock was changed.
        var tickGap: TimeInterval = 2
    }

    enum Phase: Equatable {
        /// The card is there; nothing counts down and nobody listens.
        case waiting
        case silencing(until: Date)
        case reading
        case echoTail(until: Date)
        case listening(until: Date)
        /// Reading the page again after an answer.
        case checking(until: Date)
        case holding(until: Date)
        /// The last look at the page, right before the act.
        case lastCheck(until: Date)
        case over(Outcome)
    }

    enum Outcome: Equatable {
        case goAhead
        case heldBack
        case changed(ConfirmationFacts.Part)
        /// The page went away, was closed, or can't be read.
        case pageGone
    }

    /// Why the card is waiting again, for the line above the bar.
    enum Note: Equatable {
        case noAnswer
        case notUnderstood
        case interrupted
        /// The page's sound can't be turned off, or the text can't be read out.
        case byHandOnly
    }

    enum Line: Equatable { case ticket, reminder }

    enum Event: Equatable {
        /// The card is in view. `voice`: a voice session is running and can listen.
        case cardShown(voice: Bool)
        /// The card was pushed down without an answer.
        case cardHidden
        case confirmTapped
        /// "Hold back" or "Don't send" on the card, or the slide to the left.
        case heldBack
        case pageSilenced(step: Int, Bool)
        /// Playback of the line is over (`complete`), or it could not be read to its end.
        case readingEnded(step: Int, complete: Bool)
        case pageRead(step: Int, ConfirmationFacts?)
        /// The microphone's own gate, not the server's word for it.
        case speechBegan, speechEnded
        case heard(String)
        /// Another document in the ticket's page, or its tab closed.
        case pageGone
        /// Lock, background, a phone call. The request stays.
        case left
        case returned
        /// The voice session ended, lost its connection or was muted, or the user corrected on screen what it heard.
        case hearingLost
        case tick
    }

    enum Effect: Equatable {
        case silencePage(step: Int)
        case restorePage
        case say(step: Int, Line)
        case stopSaying
        case readPage(step: Int)
        /// Once per ticket, to `AgentConfirmationGate.resolve`.
        case answer(AgentAnswer)
    }

    let ticket: ConfirmationTicket
    let timing: Timing
    private(set) var phase: Phase = .waiting
    private(set) var note: Note?

    /// Answers of an older step (a late page reading, a reading that was cut off) are dropped.
    private(set) var step = 0
    private var lastTick: Date?
    private var isAway = false
    private var pageIsSilent = false
    private var canAskAgain = true

    // Speech.
    private var gateIsOpen = false
    /// Speech that began inside the window: only then do transcribed words belong to it.
    private var spokeInWindow = false
    private var speechEndedAt: Date?
    private var utterance = ""
    private var lastWordsAt: Date?
    /// The answer was spoken: words that still come may belong to it.
    private var answerWasSpoken = false
    private var spokeInHold = false
    private var holdUtterance = ""
    /// Speech in the hold that has no words yet: it may be "wait".
    private var owesHoldWords = false
    private var holdBegan: Date?

    init(ticket: ConfirmationTicket, timing: Timing = Timing()) {
        self.ticket = ticket
        self.timing = timing
    }

    var isOver: Bool { if case .over = phase { true } else { false } }

    /// Microphone audio may go to the transcription now. Never while the app is reading out.
    var listens: Bool {
        switch phase {
        case .waiting, .silencing, .reading, .echoTail, .over: false
        case .listening(let until): spokeInWindow && (lastTick ?? .distantPast) < until
        case .checking, .holding, .lastCheck: true
        }
    }

    /// The voice model's replies and its tool calls wait: its voice could come back as an answer.
    var silencesModel: Bool {
        switch phase {
        case .waiting, .over: false
        default: true
        }
    }

    mutating func handle(_ event: Event, at now: Date) -> [Effect] {
        if isOver { return [] }
        switch event {
        case .cardShown(let voice):
            guard phase == .waiting, voice, !isAway else { return [] }
            guard !ticket.isByHand, ticket.facts.canBeReadOut else {
                note = .byHandOnly
                return []
            }
            note = nil
            canAskAgain = true
            lastTick = now
            phase = .silencing(until: now.addingTimeInterval(timing.pageLimit))
            step += 1
            return [.silencePage(step: step)]

        case .cardHidden:
            switch phase {
            case .silencing, .reading, .echoTail, .listening: return backToWaiting(nil)
            default: return []
            }

        case .confirmTapped:
            guard !isAway else { return [] }
            switch phase {
            case .waiting, .silencing, .reading, .echoTail, .listening:
                return check(spoken: false, at: now)
            default:
                return []
            }

        case .heldBack:
            return finish(.heldBack)

        case .pageSilenced(let answered, let silent):
            guard answered == step, case .silencing = phase else { return [] }
            // Remembered also when it failed: some of the page may be silent.
            pageIsSilent = true
            guard silent else { return backToWaiting(.byHandOnly) }
            return say(.ticket)

        case .readingEnded(let answered, let complete):
            guard answered == step, phase == .reading else { return [] }
            guard complete else { return backToWaiting(.byHandOnly) }
            phase = .echoTail(until: now.addingTimeInterval(timing.echoTail))
            return []

        case .pageRead(let answered, let facts):
            guard answered == step else { return [] }
            switch phase {
            case .checking, .lastCheck: return compared(facts, at: now)
            default: return []
            }

        case .speechBegan:
            gateIsOpen = true
            switch phase {
            case .listening(let until) where now < until: spokeInWindow = true
            case .checking, .holding, .lastCheck:
                spokeInHold = true
                owesHoldWords = true
            default: break
            }
            return []

        case .speechEnded:
            gateIsOpen = false
            speechEndedAt = now
            return []

        case .heard(let words):
            return heard(words, at: now)

        case .pageGone:
            return finish(.pageGone)

        case .left:
            isAway = true
            return phase == .waiting ? [] : backToWaiting(.interrupted)

        case .returned:
            isAway = false
            return []

        case .hearingLost:
            // Its end won't be heard; a session that hears again says if someone is speaking.
            gateIsOpen = false
            return phase == .waiting ? [] : backToWaiting(.interrupted)

        case .tick:
            return tick(at: now)
        }
    }

    // MARK: Time

    private mutating func tick(at now: Date) -> [Effect] {
        defer { lastTick = now }
        if phase == .waiting { return [] }
        // The hold must not run out while the app sleeps, nor because the clock was moved.
        if let lastTick, abs(now.timeIntervalSince(lastTick)) > timing.tickGap { return backToWaiting(.interrupted) }
        switch phase {
        case .silencing(let until) where now >= until:
            return backToWaiting(.byHandOnly)
        case .echoTail(let until) where now >= until:
            phase = .listening(until: now.addingTimeInterval(timing.window))
            // Speech that is already under way began before the window: its words don't count.
            spokeInWindow = false
            speechEndedAt = nil
            utterance = ""
            lastWordsAt = nil
        case .listening(let until):
            return listened(until: until, at: now)
        case .checking(let until) where now >= until, .lastCheck(let until) where now >= until:
            return finish(.pageGone)
        case .holding(let until) where now >= until:
            return held(at: now)
        default:
            break
        }
        return []
    }

    /// The window: judge an utterance that is complete, or close it.
    private mutating func listened(until: Date, at now: Date) -> [Effect] {
        let since = [speechEndedAt, lastWordsAt].compactMap { $0 }.max().map { now.timeIntervalSince($0) } ?? .infinity
        if spokeInWindow, !gateIsOpen, !utterance.isEmpty, since >= timing.settle {
            switch ConfirmationWords.meaning(of: utterance, for: ticket.action) {
            case .confirm: return check(spoken: true, at: now)
            case .holdBack: return finish(.heldBack)
            case .unclear: return askAgain()
            }
        }
        guard now >= until else { return [] }
        // Cut off in the middle: what was said is not known to its end.
        if spokeInWindow, gateIsOpen { return askAgain() }
        if spokeInWindow, since < timing.lateWords { return [] }
        return backToWaiting(.noAnswer)
    }

    /// The hold is over once nobody is speaking and what was said has its words. Speech without words may have been
    /// "wait", so nothing is sent then.
    private mutating func held(at now: Date) -> [Effect] {
        if speechIsPending(at: now) {
            guard let holdBegan, now.timeIntervalSince(holdBegan) < timing.holdLimit else { return backToWaiting(.notUnderstood) }
            return []
        }
        guard !owesHoldWords else { return backToWaiting(.notUnderstood) }
        step += 1
        phase = .lastCheck(until: now.addingTimeInterval(timing.pageLimit))
        return [.readPage(step: step)]
    }

    private func speechIsPending(at now: Date) -> Bool {
        gateIsOpen || (spokeInHold && speechEndedAt.map { now.timeIntervalSince($0) < timing.lateWords } ?? false)
    }

    // MARK: Words

    private mutating func heard(_ words: String, at now: Date) -> [Effect] {
        switch phase {
        case .listening:
            guard spokeInWindow else { return [] }
            utterance += words
            lastWordsAt = now
            return ConfirmationWords.meaning(of: utterance, for: ticket.action) == .holdBack ? finish(.heldBack) : []
        case .checking, .holding, .lastCheck:
            holdUtterance += words
            owesHoldWords = false
            if ConfirmationWords.meaning(of: holdUtterance, for: ticket.action) == .holdBack { return finish(.heldBack) }
            guard answerWasSpoken, !spokeInHold else { return [] }
            // The rest of the answer comes late: "confirm send" was "confirm send tomorrow".
            utterance += words
            switch ConfirmationWords.meaning(of: utterance, for: ticket.action) {
            case .confirm: return []
            case .holdBack: return finish(.heldBack)
            case .unclear: return backToWaiting(.notUnderstood)
            }
        default:
            return []
        }
    }

    // MARK: Moves

    private mutating func say(_ line: Line) -> [Effect] {
        step += 1
        phase = .reading
        return [.say(step: step, line)]
    }

    private mutating func askAgain() -> [Effect] {
        guard canAskAgain else { return backToWaiting(.notUnderstood) }
        canAskAgain = false
        return say(.reminder)
    }

    private mutating func check(spoken: Bool, at now: Date) -> [Effect] {
        var effects: [Effect] = phase == .reading ? [.stopSaying] : []
        // The answer to `silencePage` will come too late to be taken; the sound must still come back.
        if case .silencing = phase { pageIsSilent = true }
        if phase == .waiting { lastTick = now }
        answerWasSpoken = spoken
        spokeInHold = gateIsOpen
        owesHoldWords = gateIsOpen
        holdUtterance = ""
        holdBegan = nil
        note = nil
        step += 1
        phase = .checking(until: now.addingTimeInterval(timing.pageLimit))
        effects.append(.readPage(step: step))
        return effects
    }

    private mutating func compared(_ facts: ConfirmationFacts?, at now: Date) -> [Effect] {
        guard let facts else { return finish(.pageGone) }
        if let part = ticket.facts.firstChange(in: facts) { return finish(.changed(part)) }
        if case .lastCheck = phase {
            guard speechIsPending(at: now) || owesHoldWords else { return finish(.goAhead) }
            // Someone began to speak during this last look: hear them out, then look again.
            phase = .holding(until: now)
            return []
        }
        holdBegan = now
        phase = .holding(until: now.addingTimeInterval(timing.hold))
        return []
    }

    /// Nothing was answered: the card stays, and to speak again it is read out again.
    private mutating func backToWaiting(_ why: Note?) -> [Effect] {
        let effects = quieten()
        note = why
        phase = .waiting
        step += 1
        return effects
    }

    private mutating func finish(_ outcome: Outcome) -> [Effect] {
        let effects = quieten()
        note = nil
        phase = .over(outcome)
        step += 1
        return effects + [.answer(outcome == .goAhead ? .once : .deny)]
    }

    private mutating func quieten() -> [Effect] {
        var effects: [Effect] = phase == .reading ? [.stopSaying] : []
        // Also while the answer to `silencePage` is still on its way.
        if case .silencing = phase { pageIsSilent = true }
        if pageIsSilent { effects.append(.restorePage) }
        pageIsSilent = false
        return effects
    }
}
