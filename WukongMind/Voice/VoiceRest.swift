import Foundation
import UIKit

/// A conversation that went quiet and rests: the connection and the microphone
/// are closed, nothing is sent or billed, and one tap goes on with it while the
/// handle is good (`VoiceSession.Resumption`). With little of today's allowance
/// left, the tap asks first.
///
///   live → (quiet) → resting → (tap) → live
///                       ↘ (tap, few minutes left) asking → (tap) → live
///   asking → (`VoiceBandMotion.restLineStay` without an answer) → resting
///   resting, asking → (`Resumption.window` over) → gone
struct VoiceRest: Equatable {
    /// At or under this many seconds left today, the first tap asks.
    static let asksAtOrUnder: TimeInterval = 2 * 60
    /// A second tap this soon after the question came up is part of a double tap, not an answer.
    static let questionSettles: TimeInterval = 0.5

    let resumption: VoiceSession.Resumption
    /// Seconds connected today when it went quiet; nothing adds to them while it rests.
    let usedToday: TimeInterval
    private(set) var question: Question?

    struct Question: Equatable {
        var minutesLeft: Int
        var askedAt: Date
    }

    /// On the ring and the microphone button for as long as it rests: the line above the bar goes after a moment.
    static var accessibilityValue: String {
        String(localized: "A conversation rests", comment: "Accessibility value of the gold ring and of the microphone button: the voice conversation went quiet, and a tap goes on with it")
    }

    init(_ resumption: VoiceSession.Resumption, usedToday: TimeInterval) {
        self.resumption = resumption
        self.usedToday = usedToday
    }

    /// The line above the bar; all of it is a button.
    var line: VoiceLine {
        if let question {
            return VoiceLine(
                text: String(localized: "Voice minutes left today: \(question.minutesLeft)", comment: "Above the bar, beside the button Go on: asked before a resting conversation goes on; the placeholder is 1 or 2"),
                symbol: "clock", action: .goOn
            )
        }
        return VoiceLine(
            text: String(localized: "Resting", comment: "Above the bar, beside the button Go on: the conversation went quiet; the microphone and the connection are off"),
            symbol: "mic.slash", action: .goOn
        )
    }

    mutating func dropQuestion() { question = nil }

    func isOver(at now: Date) -> Bool {
        now.timeIntervalSince(resumption.endedAt) >= VoiceSession.Resumption.window
    }

    /// Whether this tap goes on with the conversation; if not, `question` holds what to ask.
    /// `dailyLimit` is today's allowance in seconds, nil without one. With nothing left there is
    /// nothing to ask: the session itself says that the minutes are used up.
    mutating func tap(at now: Date, dailyLimit: TimeInterval?) -> Bool {
        if let question {
            return now.timeIntervalSince(question.askedAt) >= Self.questionSettles
        }
        guard let secondsLeft = dailyLimit.map({ $0 - usedToday }), secondsLeft > 0, secondsLeft <= Self.asksAtOrUnder else { return true }
        question = Question(minutesLeft: Int((secondsLeft / 60).rounded(.up)), askedAt: now)
        return false
    }
}

/// Keeps the screen from locking by itself while someone talks, and gives the
/// setting back in every other state. iOS drops the setting when the app dies.
@MainActor
final class VoiceScreenAwake {
    private(set) var isAwake = false
    private let set: @MainActor (Bool) -> Void

    init(set: @escaping @MainActor (Bool) -> Void = { UIApplication.shared.isIdleTimerDisabled = $0 }) {
        self.set = set
    }

    /// `isParked`: muted for so long that the connection closed.
    func follow(_ state: VoiceSession.State, isParked: Bool = false) {
        let awake = !isParked && Self.isNeeded(in: state)
        guard awake != isAwake else { return }
        isAwake = awake
        set(awake)
    }

    /// Not while connecting: the microphone question may stay unanswered.
    static func isNeeded(in state: VoiceSession.State) -> Bool {
        switch state {
        case .listening, .thinking, .speaking, .reconnecting: true
        case .idle, .connecting, .ended, .failed: false
        }
    }
}
