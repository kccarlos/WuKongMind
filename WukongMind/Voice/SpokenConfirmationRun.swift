import Foundation
import Observation

/// What a ticket needs from the app: the page's sound, the app's own voice, the page's text and the gate.
@MainActor
protocol ConfirmationRoom: AnyObject {
    /// Every page's sound off. False when it can't be sure: then nobody listens.
    func silencePages() async -> Bool
    /// At once, also while `silencePages` still waits for a page: another ticket may silence them next.
    func restorePages()
    /// Speaks to the end of playback. False when it was cut off or no voice can speak it.
    func readOut(_ text: String) async -> Bool
    func stopReadingOut()
    /// What the page shows now for this ticket, read by the app; nil when it isn't there any more.
    func readFacts(for ticket: ConfirmationTicket) async -> ConfirmationFacts?
    /// Goes to `AgentConfirmationGate.resolve`, which lets one answer through.
    func answer(_ answer: AgentAnswer, to ticket: ConfirmationTicket)
}

/// Runs one ticket's `SpokenConfirmation`: carries out its effects and gives it the time.
@MainActor
@Observable
final class SpokenConfirmationRun {
    /// For the card and the line above the bar.
    private(set) var phase: SpokenConfirmation.Phase = .waiting
    private(set) var note: SpokenConfirmation.Note?

    @ObservationIgnored private var confirmation: SpokenConfirmation
    @ObservationIgnored private weak var room: ConfirmationRoom?
    @ObservationIgnored private let clock: VoiceClock
    @ObservationIgnored private let runsLoop: Bool
    @ObservationIgnored private var loop: Task<Void, Never>?

    var ticket: ConfirmationTicket { confirmation.ticket }
    var isOver: Bool { confirmation.isOver }
    var listens: Bool { confirmation.listens }
    var silencesModel: Bool { confirmation.silencesModel }

    init(
        ticket: ConfirmationTicket,
        room: ConfirmationRoom,
        timing: SpokenConfirmation.Timing = .init(),
        clock: VoiceClock = SystemVoiceClock(),
        runsLoop: Bool = true
    ) {
        confirmation = SpokenConfirmation(ticket: ticket, timing: timing)
        self.room = room
        self.clock = clock
        self.runsLoop = runsLoop
    }

    func handle(_ event: SpokenConfirmation.Event) {
        let effects = confirmation.handle(event, at: clock.now)
        if phase != confirmation.phase { phase = confirmation.phase }
        if note != confirmation.note { note = confirmation.note }
        effects.forEach(carryOut)
        keepTime()
    }

    private func carryOut(_ effect: SpokenConfirmation.Effect) {
        switch effect {
        case .silencePage(let step):
            Task { [weak self] in
                // Over before it began: the sound is back on already and must not go off now.
                guard self?.confirmation.step == step else { return }
                let silent = await self?.room?.silencePages() ?? false
                self?.handle(.pageSilenced(step: step, silent))
            }
        case .restorePage:
            room?.restorePages()
        case .say(let step, let line):
            let text = line == .ticket ? ticket.script : ticket.reminder
            Task { [weak self] in
                guard self?.confirmation.step == step else { return }
                let complete = await self?.room?.readOut(text) ?? false
                self?.handle(.readingEnded(step: step, complete: complete))
            }
        case .stopSaying:
            room?.stopReadingOut()
        case .readPage(let step):
            Task { [weak self] in
                guard let self else { return }
                let facts = await self.room?.readFacts(for: self.ticket)
                self.handle(.pageRead(step: step, facts))
            }
        case .answer(let answer):
            room?.answer(answer, to: ticket)
        }
    }

    /// Ticks only while something counts down or is on its way.
    private func keepTime() {
        guard runsLoop else { return }
        guard phase != .waiting, !confirmation.isOver else {
            loop?.cancel()
            loop = nil
            return
        }
        guard loop == nil else { return }
        loop = Task { [weak self, clock] in
            while !Task.isCancelled {
                try? await clock.sleep(for: 0.1)
                guard !Task.isCancelled, let self else { return }
                self.handle(.tick)
            }
        }
    }
}
