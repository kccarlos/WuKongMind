import CoreGraphics

// The gold ring in the browser bar: what it shows, what a tap does, and how a tap is told from a pull.
// Values only, no views. The view is `PhoneAIButton` (PhoneBrowserBar.swift).

// MARK: - What the ring holds and does

/// What stands inside the gold ring. It tells what a tap will do, before the tap.
enum RingFace: Equatable {
    /// A microphone: a tap talks.
    case talk
    /// Empty: a tap opens the chat, as it did before the ring could talk.
    case chat
    /// A struck-out microphone: a tap says why, with two ways out.
    case blocked(Reason)

    enum Reason: Equatable, CaseIterable {
        /// The microphone is off for the app in iOS Settings.
        case microphoneDenied
        /// Today's voice minutes are used up.
        case dailyLimit
    }

    struct Input: Equatable {
        /// Settings › Voice. Off for people who have a key but never used voice: they keep the empty ring.
        var voiceEnabled: Bool
        /// A provider with a key that can hold a voice conversation.
        var hasVoiceProvider: Bool
        var microphoneDenied = false
        /// Whole minutes left of today's allowance; nil without a daily limit.
        var minutesLeft: Int?
    }

    static func resolve(_ input: Input) -> RingFace {
        guard input.voiceEnabled, input.hasVoiceProvider else { return .chat }
        if input.microphoneDenied { return .blocked(.microphoneDenied) }
        if let left = input.minutesLeft, left <= 0 { return .blocked(.dailyLimit) }
        return .talk
    }

    enum Action: Equatable {
        case startVoice
        /// The consent page first. Don't Allow turns voice off, and the ring is empty again.
        case askConsent
        case openChat
        case explain(Reason)
    }

    /// What a tap does while no voice session runs.
    func action(consentGranted: Bool) -> Action {
        switch self {
        case .talk: consentGranted ? .startVoice : .askConsent
        case .chat: .openChat
        case .blocked(let reason): .explain(reason)
        }
    }
}

// MARK: - Tap or pull

/// One finger on the ring, from touch to release: a tap, a pull that opens the chat, or nothing.
/// The direction is decided once, when the finger has moved more than `slop`, and does not change after that.
struct RingPull: Equatable {
    /// Up to here the finger stands still: it is a tap, however long it stays.
    static let slop: CGFloat = 10
    /// A release from here on opens the chat.
    static let openDistance: CGFloat = 44
    /// A quick pull (`openSpeed`) opens it from here on.
    static let quickDistance: CGFloat = 20
    static let openSpeed: CGFloat = 500
    /// A pull that starts closer to the screen's bottom edge belongs to iOS (the way to the Home Screen).
    static let edgeClearance: CGFloat = 20

    enum Phase: Equatable { case still, pulling, ignored }
    enum Outcome: Equatable { case tap, openChat, nothing }

    /// The bar is on top: the chat is pulled down instead of up.
    let pullsDown: Bool
    private let mayPull: Bool
    private(set) var phase = Phase.still
    /// How far the finger is in the pull's direction; 0 unless it pulls.
    private(set) var distance: CGFloat = 0
    /// The finger has been far enough once. The haptic plays only then, not again when it wavers at the line.
    private var hasReachedOpening = false

    /// - startToBottomEdge: from the touch to the screen's bottom edge.
    /// - chatAvailable: there is a page to chat about. A new tab has none, and nothing to pull.
    init(startToBottomEdge: CGFloat, pullsDown: Bool, chatAvailable: Bool = true) {
        self.pullsDown = pullsDown
        mayPull = chatAvailable && startToBottomEdge >= Self.edgeClearance
    }

    /// Far enough that a release opens the chat at any speed.
    var opensOnRelease: Bool { phase == .pulling && distance >= Self.openDistance }

    /// Follows the finger. True for the one move that first gets far enough (the haptic).
    @discardableResult
    mutating func move(to translation: CGSize) -> Bool {
        let along = pullsDown ? translation.height : -translation.height
        if phase == .still {
            guard hypot(translation.width, translation.height) > Self.slop else { return false }
            phase = mayPull && along > abs(translation.width) ? .pulling : .ignored
        }
        guard phase == .pulling else { return false }
        distance = max(0, along)
        guard opensOnRelease, !hasReachedOpening else { return false }
        hasReachedOpening = true
        return true
    }

    /// The screen turned under the finger, or the window got another size: nothing comes of this touch.
    mutating func cancel() {
        phase = .ignored
        distance = 0
    }

    /// The finger left. `velocityY` is in points per second, down is positive.
    func release(velocityY: CGFloat) -> Outcome {
        switch phase {
        case .still: return .tap
        case .ignored: return .nothing
        case .pulling:
            let speed = pullsDown ? velocityY : -velocityY
            let quick = distance >= Self.quickDistance && speed > Self.openSpeed
            return opensOnRelease || quick ? .openChat : .nothing
        }
    }

    /// How much of the drawer's edge shows under the finger: it comes out quickly at first, and gets heavy after 120 pt.
    static func edgeHeight(for distance: CGFloat) -> CGFloat {
        let pulled = distance <= 120 ? distance : 120 + (distance - 120) * 0.35
        return pulled + 58 * min(1, distance / openDistance)
    }
}

/// Feeds a pull with a finger's places and times, and knows its speed at the end.
struct RingFinger {
    private(set) var pull: RingPull
    private let start: CGPoint
    private let screen: CGSize
    /// The last tenth of a second.
    private var recent: [(time: Double, y: CGFloat)]

    init(at start: CGPoint, time: Double, screen: CGSize, pull: RingPull) {
        self.pull = pull
        self.start = start
        self.screen = screen
        recent = [(time, start.y)]
    }

    /// True for the one move that first gets far enough (the haptic).
    @discardableResult
    mutating func move(to point: CGPoint, time: Double, screen: CGSize) -> Bool {
        guard screen == self.screen else {
            pull.cancel()
            return false
        }
        recent.append((time, point.y))
        recent.removeAll { time - $0.time > 0.1 }
        return pull.move(to: CGSize(width: point.x - start.x, height: point.y - start.y))
    }

    mutating func lift(at point: CGPoint, time: Double, screen: CGSize) -> RingPull.Outcome {
        move(to: point, time: time, screen: screen)
        guard let first = recent.first, time > first.time else { return pull.release(velocityY: 0) }
        return pull.release(velocityY: (point.y - first.y) / (time - first.time))
    }
}
