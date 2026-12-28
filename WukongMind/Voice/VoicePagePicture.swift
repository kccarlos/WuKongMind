import Foundation

// Trial: a picture of the page for the voice model, when the person starts to speak.
//
// `VoiceSession` asks `VoicePageEyes` for one picture per spoken turn and sends it beside the speech. Nothing private
// may leave: the page is checked before the picture is taken and again after, and whatever can't be checked counts
// as private. Off by default (`AppSettings.voiceShowsPage`), and with it off the frames sent are the same as without.

/// One picture of the page as the user sees it.
struct VoicePicture: Equatable, Sendable {
    /// The longer side in pixels: page text can still be read, and the picture stays small.
    static let longerSide = 1_024
    /// The least time between two pictures, in seconds.
    static let pause: TimeInterval = 5

    /// What tells two pictures apart: the page and the place on it, then a tiny grey copy.
    struct Look: Equatable, Sendable {
        static let side = 48
        var mark = VoicePageMark()
        var grey: [UInt8] = []

        /// A blinking cursor or a counter does not make a new picture; a line of text does.
        func isLike(_ other: Look) -> Bool {
            mark == other.mark && !grey.isEmpty && grey.count == other.grey.count
                && zip(grey, other.grey).allSatisfy { abs(Int($0) - Int($1)) <= 6 }
        }
    }

    var jpeg: Data
    var width: Int
    var height: Int
    var look: Look
}

/// The document on screen and the place in it.
struct VoicePageMark: Equatable, Sendable {
    /// Its address and when it was opened: a reload is another document.
    var document = ""
    /// Scroll place and zoom.
    var place = ""
}

/// Why no picture was sent.
enum VoicePictureHeldBack: String, Error, CaseIterable, Sendable {
    // The page.
    case secretField, savedKey, payment, signIn, notAWebPage, hiddenPart, unreadable, pageChanged
    // What is on screen.
    case home, appScreen
    // The conversation.
    case typing, muted, confirming, connecting, notPrepared, switchedOff, tooSoon, unchanged, turnOver
}

/// Sees the page for `VoiceSession`.
@MainActor
protocol VoicePageEyes: AnyObject {
    /// The person switched it on and agreed.
    var isOn: Bool { get }
    /// The page, when it may be shown now.
    func check() async -> Result<VoicePageMark, VoicePictureHeldBack>
    /// The visible part of the page, whatever is on it: only `picture()` calls it. Nil when there is none.
    func take() async -> VoicePicture?
}

extension VoicePageEyes {
    /// A picture that may be sent: the page is checked, taken, and checked again.
    func picture() async -> Result<VoicePicture, VoicePictureHeldBack> {
        let before: VoicePageMark
        switch await check() {
        case .success(let mark): before = mark
        case .failure(let reason): return .failure(reason)
        }
        guard var picture = await take() else { return .failure(.unreadable) }
        switch await check() {
        case .success(let after):
            // Scrolled on meanwhile is still the same page.
            guard after.document == before.document else { return .failure(.pageChanged) }
            picture.look.mark = after
            return .success(picture)
        case .failure(let reason):
            return .failure(reason)
        }
    }
}

/// Decides for one voice session when a picture goes. `VoiceSession` tells it of turns and connections.
@MainActor
final class VoicePictures {
    var eyes: VoicePageEyes?
    /// This connection's setup prepared the model for pictures.
    private(set) var isPrepared = false

    private let now: () -> Date
    /// The conversation's own reason against a picture, right now.
    private let rule: () -> VoicePictureHeldBack?
    private let send: (VoicePicture) -> Void
    private let log: () -> VoiceDeveloperLog?

    /// The spoken turn that had its chance of a picture; nil between turns.
    private var turn: Int?
    private var turnCount = 0
    /// The picture being taken for `turn`.
    private var task: Task<Void, Never>?
    private var sentAt: Date?
    /// The last picture the model has, and the one the last resumption handle covers.
    private var lastLook: VoicePicture.Look?
    private var lookKept: VoicePicture.Look?
    /// The model finished a turn since the last picture: a handle from now on covers it.
    private var isAnswered = false

    init(
        now: @escaping () -> Date, rule: @escaping () -> VoicePictureHeldBack?,
        send: @escaping (VoicePicture) -> Void, log: @escaping () -> VoiceDeveloperLog?
    ) {
        (self.now, self.rule, self.send, self.log) = (now, rule, send, log)
    }

    /// What was sent after the handle is lost, and a fresh model has seen nothing.
    func connects(resuming: Bool) {
        if !resuming { lookKept = nil }
        lastLook = lookKept
        isPrepared = eyes?.isOn ?? false
    }

    func answered() { isAnswered = true }
    func handleArrived() { if isAnswered { lookKept = lastLook } }

    /// The user starts to speak: one picture of what they see, unless a rule is against it. It is made beside the
    /// speech, which never waits for it, and goes when it is ready while the turn lasts.
    func speechBegan() {
        // While it connects nothing goes out: `setupCompleted` calls again.
        guard turn == nil, let eyes, eyes.isOn, rule() != .connecting else { return }
        turnCount += 1
        let turn = turnCount
        self.turn = turn
        if let reason = reasonNow { return holdBack(reason) }
        if let sentAt, now().timeIntervalSince(sentAt) < VoicePicture.pause { return holdBack(.tooSoon) }
        task = Task { @MainActor [weak self] in
            let result = await eyes.picture()
            // The turn is over: that is in the log already.
            guard let self, self.turn == turn, self.task != nil else { return }
            self.task = nil
            if let reason = self.reasonNow { return self.holdBack(reason) }
            switch result {
            case .failure(let reason):
                self.holdBack(reason)
            case .success(let picture) where self.lastLook?.isLike(picture.look) == true:
                self.holdBack(.unchanged)
            case .success(let picture):
                (self.sentAt, self.lastLook, self.isAnswered) = (self.now(), picture.look, false)
                self.send(picture)
            }
        }
    }

    /// The turn is over, or something came between: a picture not ready yet is dropped.
    func endTurn(_ reason: VoicePictureHeldBack = .turnOver) {
        turn = nil
        guard let task else { return }
        self.task = nil
        task.cancel()
        holdBack(reason)
    }

    func holdBack(_ reason: VoicePictureHeldBack) {
        guard eyes?.isOn == true || reason == .switchedOff else { return }
        log()?.heldPictureBack(reason)
    }

    /// Asked before a picture is taken and again before it goes.
    private var reasonNow: VoicePictureHeldBack? {
        rule() ?? (eyes?.isOn != true ? .switchedOff : isPrepared ? nil : .notPrepared)
    }
}
