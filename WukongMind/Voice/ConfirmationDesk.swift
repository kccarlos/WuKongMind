import Foundation
import Observation

/// One tab's side of a send or a delete that waits for the person: it makes the ticket, holds every yes for five
/// seconds, tapped or spoken, and carries what the rules (`SpokenConfirmation`) ask of the app.
@MainActor
@Observable
final class ConfirmationDesk: ConfirmationRoom {
    /// What the desk needs from the app around it.
    struct House {
        /// Lets the voice session hear for this run. False when none can: no session, muted, or VoiceOver is speaking.
        var hear: @MainActor (SpokenConfirmationRun) -> Bool = { _ in false }
        /// Voice is on, so the slide on the address bar can hold back while the card is down.
        var canSlide: @MainActor () -> Bool = { false }
        var silencePages: @MainActor () async -> Bool = { false }
        var restorePages: @MainActor () -> Void = {}
        var read: @MainActor (String) async -> Bool = { _ in false }
        var stopReading: @MainActor () -> Void = {}
        /// Says once how a request ended without being sent.
        var tell: @MainActor (String) -> Void = { _ in }
        /// VoiceOver only.
        var announce: @MainActor (String) -> Void = { _ in }
    }

    private(set) var run: SpokenConfirmationRun?

    @ObservationIgnored private weak var gate: AgentConfirmationGate?
    @ObservationIgnored private let house: House
    @ObservationIgnored private let clock: VoiceClock
    @ObservationIgnored private let runsLoop: Bool
    @ObservationIgnored private let timing: SpokenConfirmation.Timing
    @ObservationIgnored private var isAway = false
    /// The request whose card, with its button to hold back, is on screen.
    @ObservationIgnored private var shownCard: UUID?
    /// What a yes stands for: "for this task" can only be tapped.
    @ObservationIgnored private var yes = AgentAnswer.once

    init(gate: AgentConfirmationGate, house: House, timing: SpokenConfirmation.Timing = .init(), clock: VoiceClock = SystemVoiceClock(), runsLoop: Bool = true) {
        self.gate = gate
        self.house = house
        self.clock = clock
        self.runsLoop = runsLoop
        self.timing = timing
        gate.desk = self
        gate.onCardShown = { [weak self] in self?.cardShown($0) }
        gate.onCardPushedDown = { [weak self] in self?.cardGone($0) }
        gate.onConfirmTapped = { [weak self] in self?.yesTapped($0, $1) ?? false }
        gate.onEnded = { [weak self] in self?.requestEnded($0) }
    }

    /// The run of this request, for its card.
    func run(for id: UUID) -> SpokenConfirmationRun? {
        run.flatMap { $0.ticket.id == id ? $0 : nil }
    }

    /// A yes was given and nothing is sent yet.
    var isHolding: Bool { run?.phase.isAnswered ?? false }

    func holdBack() { run?.handle(.heldBack) }

    // MARK: What happens to the card

    private func cardShown(_ id: UUID) {
        shownCard = id
        guard !isAway, let run = open(id), run.phase == .waiting else { return }
        run.handle(.cardShown(voice: house.hear(run)))
    }

    /// Put away, scrolled off, or under another tab.
    func cardGone(_ id: UUID) {
        if shownCard == id { shownCard = nil }
        guard let run = run(for: id) else { return }
        // With voice the slide still holds back. Without it nothing on screen could: nothing is sent then.
        run.handle(run.phase.isAnswered && !house.canSlide() ? .hearingLost : .cardHidden)
    }

    /// True: answered later, or not at all.
    private func yesTapped(_ id: UUID, _ answer: AgentAnswer) -> Bool {
        guard let run = open(id) else { return false }
        guard !isAway, !run.phase.isAnswered else { return true }
        yes = answer
        // "Wait" counts after a tap too.
        if run.phase == .waiting { _ = house.hear(run) }
        run.handle(.confirmTapped)
        house.announce(Self.holding(run.ticket.action))
        return true
    }

    /// Any answer, Stop, a closed tab, or another page: the ticket is used up.
    private func requestEnded(_ id: UUID) {
        run(for: id)?.handle(.pageGone)
    }

    /// Another tab came to the front: its card is not on screen any more.
    func tabHidden() {
        if let id = run?.ticket.id { cardGone(id) }
    }

    /// The slide went with the voice session, whether it heard for this ticket or not. (`canSlide` may still say yes here.)
    func voiceEnded() {
        if isHolding, shownCard != run?.ticket.id { run?.handle(.hearingLost) }
    }

    // MARK: What happens to the app

    /// Lock, background, or anything over the app. The request stays.
    func left() {
        isAway = true
        run?.handle(.left)
    }

    func returned() {
        isAway = false
        run?.handle(.returned)
    }

    /// A phone call took the audio.
    func interrupted() { run?.handle(.hearingLost) }

    private func open(_ id: UUID) -> SpokenConfirmationRun? {
        guard let item = gate?.current, item.id == id, let ticket = item.ticket else { return nil }
        if let run = run(for: id) { return run }
        yes = .once
        // Nothing would drive the one before any more, nor turn the sound back on for it.
        self.run?.handle(.hearingLost)
        let run = SpokenConfirmationRun(ticket: ticket, room: self, timing: timing, clock: clock, runsLoop: runsLoop)
        self.run = run
        return run
    }

    // MARK: ConfirmationRoom

    func silencePages() async -> Bool { await house.silencePages() }
    func restorePages() { house.restorePages() }
    func readOut(_ text: String) async -> Bool { await house.read(text) }
    func stopReadingOut() { house.stopReading() }

    func readFacts(for ticket: ConfirmationTicket) async -> ConfirmationFacts? {
        guard let gate, gate.pending.contains(where: { $0.id == ticket.id }) else { return nil }
        // Data for another site is in the call, not on the page, and can't change; another page ends the request itself.
        guard let reread = gate.rereads[ticket.id] else { return ticket.isByHand ? ticket.facts : nil }
        return await reread()
    }

    func answer(_ answer: AgentAnswer, to ticket: ConfirmationTicket) {
        guard let gate, gate.pending.contains(where: { $0.id == ticket.id }) else { return }
        if case .over(let outcome) = run(for: ticket.id)?.phase, let words = Self.words(for: outcome, ticket.action) { house.tell(words) }
        gate.resolve(ticket.id, answer: answer == .deny ? .deny : yes)
    }

    // MARK: Words

    static func holding(_ action: ConfirmationTicket.Action) -> String {
        switch action {
        case .send: String(localized: "Sends in five seconds", comment: "Card, after the user agreed to a send: it can still be held back")
        case .delete: String(localized: "Deletes in five seconds", comment: "Card, after the user agreed to a deletion: it can still be held back")
        }
    }

    private static func words(for outcome: SpokenConfirmation.Outcome, _ action: ConfirmationTicket.Action) -> String? {
        switch outcome {
        case .goAhead: nil
        case .heldBack: String(localized: "Held back. Nothing was done.", comment: "Toast after the user held back a send or a delete in the last seconds")
        case .changed(.text): String(localized: "The text on the page changed. Nothing was done.", comment: "Toast: the page no longer shows the text that the user agreed to send or delete")
        case .changed(.target) where action == .send: String(localized: "The receiver on the page changed. Nothing was done.", comment: "Toast: the page no longer shows the receiver that the user agreed to")
        case .changed, .pageGone: String(localized: "The page changed. Nothing was done.", comment: "Toast: the page the user agreed to send or delete something on is not the same any more")
        }
    }

    /// Why the card waits again, or what to say now.
    static func hint(for run: SpokenConfirmationRun) -> String? {
        switch run.phase {
        case .listening: return run.ticket.reminder
        case .waiting: break
        default: return nil
        }
        return switch run.note {
        case .noAnswer: String(localized: "No answer was heard. Nothing was done.", comment: "On the card of a send or a delete: the time to answer by voice is over")
        case .notUnderstood: String(localized: "That was not clear. Nothing was done.", comment: "On the card of a send or a delete: the spoken answer did not count")
        case .interrupted: String(localized: "Interrupted. Nothing was done.", comment: "On the card of a send or a delete: a call, the lock or another app cut it off")
        case .byHandOnly: String(localized: "This one can only be answered by a tap.", comment: "On the card of a send or a delete while voice is on: a spoken answer does not count")
        case nil: nil
        }
    }
}

extension SpokenConfirmation.Phase {
    /// From the yes to the act: holding back wins all through.
    var isAnswered: Bool {
        switch self {
        case .checking, .holding, .lastCheck: true
        default: false
        }
    }
}

extension AgentConfirmation {
    /// Only a send and a delete have one. What another site would get is a summary of the call, so it is answered by hand.
    var ticket: ConfirmationTicket? {
        if let act { return ConfirmationTicket(id: id, action: act.action, facts: act.facts) }
        guard kind == nil, let sendsTo else { return nil }
        return ConfirmationTicket(id: id, action: .send, facts: ConfirmationFacts(site: pageHost ?? "", target: sendsTo, text: detail ?? ""), isByHand: true)
    }
}

extension ConfirmationFacts {
    /// Nil when the page script did not find one of them: nobody can agree to what the app can't show.
    init?(_ facts: PageSendFacts) {
        guard case .found(let target) = facts.target, case .found(let text) = facts.text else { return nil }
        self.init(site: facts.host, target: target, text: text)
    }
}
