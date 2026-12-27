import CoreGraphics
import Foundation

// The rules of voice around the address bar: the slide that mutes or ends, the band's shape between the ring's
// circle and the bar, and the colour and the words of each state. Values only, no views and no clock; the drawing
// is in VoiceBandViews.swift. The bar's own geometry stays in BrowserBarMorph.swift: voice only reads it.

// MARK: - Slide

/// The finger on the site's name while voice runs: right to the end mutes, left to the end ends, like slide to power
/// off. Left and right are the screen's, in every language.
struct VoiceSlide: Equatable {
    enum Direction: Equatable { case right, left }

    enum Phase: Equatable {
        /// Moved less than `decideDistance`: still a tap.
        case undecided
        case sliding(Direction)
        /// Moved more up or down than across: not this gesture, until the finger lifts.
        case vertical
    }

    static let decideDistance: CGFloat = 10
    static let fullDistance: CGFloat = 140

    private(set) var phase = Phase.undecided
    /// How far the finger is on its side, 0 or more; pulled back past the start it stays 0.
    private(set) var distance: CGFloat = 0

    var direction: Direction? {
        if case .sliding(let direction) = phase { return direction }
        return nil
    }

    var isAtEnd: Bool { direction != nil && distance >= Self.fullDistance }
    var fraction: CGFloat { min(1, distance / Self.fullDistance) }

    /// The finger's whole way since it touched. The direction is chosen once.
    mutating func moved(x: CGFloat, y: CGFloat) {
        if phase == .undecided {
            guard max(abs(x), abs(y)) >= Self.decideDistance else { return }
            phase = abs(y) > abs(x) ? .vertical : .sliding(x > 0 ? .right : .left)
        }
        if let direction { distance = max(0, direction == .right ? x : -x) }
    }

    /// What lifting the finger here does. Speed never counts.
    var result: Direction? { isAtEnd ? direction : nil }

    /// The part of the bar a slide may start on, from its leading edge: the name, not a button. In the pill all of it.
    static func startRange(barWidth: CGFloat, isPill: Bool, leadingButtons: Int, trailingButtons: Int, maxFieldWidth: CGFloat = .infinity) -> ClosedRange<CGFloat> {
        guard !isPill else { return 0...max(0, barWidth) }
        let slot: CGFloat = 46, menuOrReload: CGFloat = 44, padding: CGFloat = 6
        let space = max(0, barWidth - 2 * padding - CGFloat(leadingButtons + trailingButtons) * slot)
        let field = min(space, maxFieldWidth)
        let start = padding + CGFloat(leadingButtons) * slot + (space - field) / 2 + menuOrReload
        return start...max(start, start + field - 2 * menuOrReload)
    }
}

// MARK: - Shape

/// The band's line: a capsule from the ring's circle (`progress` 0) to around the bar (1). In the whole bar both ends
/// share the centre of the trailing arc, so it only grows out of the ring.
enum VoiceBandShape {
    static let ringRadius: CGFloat = 19
    /// From the bar's edge to the middle of the line around it.
    static let outset: CGFloat = 1.5
    /// The ring button's centre from the bar's trailing edge (6 pt padding, half of 44 pt).
    static let ringInset: CGFloat = 28

    static func frame(bar: CGSize, progress: CGFloat) -> CGRect {
        let radius = min(ringRadius, bar.height / 2)
        let centre = bar.width - (bar.height < 44 ? bar.height / 2 : ringInset)
        let ring = CGRect(x: centre - radius, y: bar.height / 2 - radius, width: 2 * radius, height: 2 * radius)
        let around = CGRect(origin: .zero, size: bar).insetBy(dx: -outset, dy: -outset)
        let t = min(1, max(0, progress))
        func mix(_ a: CGFloat, _ b: CGFloat) -> CGFloat { a + (b - a) * t }
        let minX = mix(ring.minX, around.minX), maxX = mix(ring.maxX, around.maxX)
        let minY = mix(ring.minY, around.minY), maxY = mix(ring.maxY, around.maxY)
        return CGRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY)
    }
}

enum VoiceBandMotion {
    /// Connected sooner than this, the band never turns.
    static let turnsAfter: TimeInterval = 0.3
    static let litWidth: CGFloat = 7
    static let lineWidth: CGFloat = 2.5
    static let connectingTurn: TimeInterval = 1
    static let workingTurn: TimeInterval = 2.4
    static let captionStay: TimeInterval = 2.6
    static let noticeStay: TimeInterval = 8
    /// "Resting" and the question about the minutes left; the conversation itself rests longer.
    static let restLineStay: TimeInterval = 10

    /// Seconds for one turn, or nil when the light stands still. `connectingFor`: since the tap.
    static func turn(_ state: VoiceBandState, connectingFor: TimeInterval, reduceMotion: Bool) -> TimeInterval? {
        guard !reduceMotion else { return nil }
        switch state {
        case .connecting: return connectingFor >= turnsAfter ? connectingTurn : nil
        case .reconnecting, .working: return workingTurn
        default: return nil
        }
    }

    /// The part of the line that is bright: all of it when nothing is under way.
    static func brightPart(_ state: VoiceBandState, connectingFor: TimeInterval, reduceMotion: Bool) -> CGFloat {
        switch state {
        // A gap opens as it starts to turn.
        case .connecting: reduceMotion ? 0.5 : 1 - 0.78 * CGFloat(min(1, max(0, (connectingFor - turnsAfter) / 0.24)))
        case .working: 0.14
        case .reconnecting: 0.8
        default: 1
        }
    }
}

// MARK: - State

/// What the band shows, with the session, the microphone and the Agent put together.
enum VoiceBandState: Equatable {
    case off, connecting, reconnecting, listening, thinking, speaking
    /// The Agent is at step n (0: not at one yet).
    case working(step: Int)
    case needsYou
    /// The person agreed to a send or a delete, and can still hold it back.
    case holding

    enum Tint: Equatable { case gold, blue, red, grey }

    static func resolve(session: VoiceSession.State?, agent: AgentRingState, step: Int, isHolding: Bool = false) -> VoiceBandState {
        guard let session, !session.isOver else { return .off }
        switch session {
        case .idle, .connecting: return .connecting
        case .reconnecting: return .reconnecting
        default: break
        }
        if isHolding { return .holding }
        if agent == .needsYou { return .needsYou }
        if session == .speaking { return .speaking }
        if agent == .working { return .working(step: step) }
        return session == .thinking ? .thinking : .listening
    }

    var isOn: Bool { self != .off }

    /// The light in the bar's background. Never alone: `line` names the state too.
    func tint(muted: Bool) -> Tint? {
        switch self {
        case .off, .connecting, .reconnecting: nil
        case _ where muted: .grey
        case .needsYou, .holding: .red
        case .working: .blue
        case .listening, .thinking, .speaking: .gold
        }
    }

    /// The word above the bar.
    func line(muted: Bool) -> VoiceLine? {
        let slash = muted ? "mic.slash.fill" : nil
        switch self {
        case .off: return nil
        case .connecting:
            return VoiceLine(text: String(localized: "Connecting…", comment: "Voice bar state"))
        case .reconnecting:
            return VoiceLine(text: String(localized: "Reconnecting…", comment: "Voice bar state"), symbol: slash)
        case .needsYou:
            return VoiceLine(text: String(localized: "Waiting for you", comment: "Agent status line while a step is handed to the person (Your step)"), symbol: slash, action: .openChat)
        case .holding:
            return VoiceLine(text: String(localized: "Slide left to hold back", comment: "Above the address bar during voice, in the five seconds before a send or a delete"), symbol: slash, action: .openChat)
        case .working(let step):
            return VoiceLine(
                text: step > 0
                    ? String(localized: "Working · step \(step)", comment: "Agent status line while executing a step")
                    : String(localized: "Working", comment: "Agent status line"),
                symbol: slash, action: muted ? .unmute : nil
            )
        case _ where muted:
            return VoiceLine(text: String(localized: "Muted", comment: "Voice bar state: the microphone is muted"), symbol: slash, action: .unmute)
        case .thinking:
            return VoiceLine(text: String(localized: "Thinking…", comment: "Voice bar state"), givesWayToCaption: true)
        case .speaking:
            return VoiceLine(text: String(localized: "Speaking", comment: "Voice bar state"), givesWayToCaption: true)
        case .listening:
            return VoiceLine(text: String(localized: "Listening", comment: "Voice bar state"), givesWayToCaption: true)
        }
    }
}

/// One line above the bar; with an action all of it is a button.
struct VoiceLine: Equatable {
    enum Action: Equatable {
        case openChat, unmute, resumeAudio, typeInstead, openSettings, changeLimit, goOn

        var title: String {
            switch self {
            case .openChat: String(localized: "Open")
            case .unmute: String(localized: "Unmute")
            case .resumeAudio: String(localized: "Tap to resume")
            case .goOn: String(localized: "Go on", comment: "Button beside Resting: goes on with the voice conversation that went quiet")
            case .typeInstead: String(localized: "Type instead", comment: "Button beside the reason why voice can't start: opens the chat to type")
            case .openSettings: String(localized: "Open Settings")
            case .changeLimit: String(localized: "Change limit", comment: "Button beside the line that today's voice minutes are used up: opens the voice settings")
            }
        }
    }

    var text: String
    var symbol: String?
    var action: Action?
    /// A second way out: then each way has its own button, this one first.
    var otherAction: Action?
    /// Not shown beside a caption: the caption already says who speaks.
    var givesWayToCaption = false

    var withoutAction: VoiceLine { VoiceLine(text: text, symbol: symbol, action: otherAction) }
}
