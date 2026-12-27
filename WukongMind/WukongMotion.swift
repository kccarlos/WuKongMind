import Foundation

// One Wukong in the Agent panel: what he should be doing (`WukongScene`, `WukongDirector`) and how he
// gets there without a cut (`WukongPlayer`). Values only, with the time passed in: no views, no clock.
// The rules are in docs/wukongmind/design-motion.md §2a.

enum WukongState: String, CaseIterable, Sendable {
    case none, rest, think, search, run, ask, cheer, hear, say

    /// Someone waits on him: he leaves his loop at the next moment he can, with no minimum stay.
    var isUrgent: Bool { self == .none || callsYou }
    /// Must be in place within a second, so a longer one-shot in progress is played faster, never cut.
    var callsYou: Bool { self == .ask || self == .hear || self == .say }
    fileprivate var isWorkPose: Bool { self == .think || self == .search || self == .run }
}

/// Everything he could act out at one moment; `state` picks the one that matters most.
struct WukongScene: Equatable, Sendable {
    /// `quiet`: voice is on and he can't hear (muted, reconnecting).
    enum Voice: Sendable { case off, quiet, listening, thinking, hearingYou, speaking }
    /// `paused`: a confirmation (delete, send to another site) is up. He does not act it out, he stands.
    enum Work: Sendable { case thinking, reading, acting, paused }
    /// `ended`: failed, stopped or out of steps.
    enum Ending: Sendable { case done, ended }

    var voice = Voice.off
    var needsYou = false
    var work: Work?
    var ending: Ending?

    var state: WukongState {
        if voice == .speaking { return .say }
        if voice == .hearingYou { return .hear }
        if needsYou { return .ask }
        switch work {
        case .thinking: return .think
        case .reading: return .search
        case .acting: return .run
        case .paused: return .rest
        case nil: break
        }
        if voice == .thinking { return .think }
        if voice == .listening { return .hear }
        if voice == .quiet { return .rest }
        switch ending {
        case .done: return .cheer
        case .ended: return .rest
        case nil: return .none
        }
    }
}

/// Adds time to the scene: how long he stays after a run, and that work poses don't flicker.
struct WukongDirector {
    /// Many steps take under half a second.
    static let poseHold: TimeInterval = 1.2
    static let doneStay: TimeInterval = 4.8
    static let endedStay: TimeInterval = 1.2

    private var sawWork = false
    private var endedAt: TimeInterval?
    private var pose = WukongState.none
    private var poseSince = -TimeInterval.infinity

    /// The state to be in now, and when to ask again though the scene has not changed.
    mutating func wish(for scene: WukongScene, at now: TimeInterval) -> (state: WukongState, until: TimeInterval?) {
        var scene = scene
        var until: TimeInterval?
        if scene.work != nil {
            sawWork = true
            endedAt = nil
        } else if let ending = scene.ending {
            // Only a run that ended in front of him: a restored conversation is not news.
            if sawWork { endedAt = now }
            sawWork = false
            let end = endedAt.map { $0 + (ending == .done ? Self.doneStay : Self.endedStay) }
            if let end, now < end - 0.001 { until = end } else { scene.ending = nil }
        } else {
            sawWork = false
            endedAt = nil
        }

        let next = scene.state
        if next != pose {
            if next.isWorkPose, pose.isWorkPose, now < poseSince + Self.poseHold - 0.001 {
                return (pose, poseSince + Self.poseHold)
            }
            pose = next
            poseSince = now
        }
        return (pose, until)
    }
}

// MARK: - Clips

struct WukongClipInfo: Decodable, Equatable, Sendable {
    let frames: Int
    let secs: TimeInterval
    let cols: Int
    /// x, y, width and height around his feet, in picture heights.
    let rect: [Double]
    /// Loops: moments he can leave from, evenly spread over one turn.
    let exits: Int?
    /// `say`: one row per mouth opening.
    let rows: Int?
}

/// `Wukong/one.json`: every clip's timing and place.
struct WukongCatalog: Decodable, Sendable {
    let loops: [String: WukongClipInfo]
    let joins: [String: WukongClipInfo]

    static let folder = "Wukong"
    static let bundled: WukongCatalog? = Bundle.main
        .url(forResource: "one", withExtension: "json", subdirectory: folder)
        .flatMap { try? Data(contentsOf: $0) }
        .flatMap { try? JSONDecoder().decode(WukongCatalog.self, from: $0) }

    func info(_ clip: WukongClip) -> WukongClipInfo? {
        if case .join = clip { return joins[clip.name] }
        return loops[clip.name]
    }
}

enum WukongClip: Hashable, Sendable {
    case loop(WukongState)
    case join(WukongState, WukongState)
    case rise, duck, cheer, hello, tumble

    var name: String {
        switch self {
        case .loop(let state): state.rawValue
        case .join(let from, let to): "\(from.rawValue)-\(to.rawValue)"
        case .rise: "rise"
        case .duck: "duck"
        case .cheer: "cheer"
        case .hello: "hello"
        case .tumble: "tumble"
        }
    }

    /// The file: joins are stored one per moment of leaving, so only the row in use is decoded.
    func sheet(row: Int) -> String {
        if case .join = self { return "\(name).\(row)" }
        return name
    }
}

// MARK: - Player

/// Loops, the drawn joins between them, and only ever the newest wish. Wishes never queue: what is
/// playing ends, then he goes to the latest one.
struct WukongPlayer {
    struct Segment: Equatable, Sendable {
        let clip: WukongClip
        /// The moment of leaving a join starts from; 0 for the rest.
        let row: Int
        var start: TimeInterval
        var duration: TimeInterval
        /// Above 0 when the rest of a one-shot was sped up from here.
        var firstFrame = 0

        var end: TimeInterval { start + duration }
        var isLoop: Bool { if case .loop = clip { true } else { false } }
    }

    /// The least time in a loop, unless the wish is urgent.
    static let dwell: TimeInterval = 0.6
    /// Woken later than this, he picks the next moment instead of jumping back to the missed one.
    static let slack: TimeInterval = 0.05
    /// The pause before the wave on a panel that just opened.
    static let helloDelay: TimeInterval = 0.35

    let catalog: WukongCatalog
    private(set) var want = WukongState.none
    private(set) var segment: Segment?
    /// He leaves the empty panel once the wave is over.
    private(set) var isLaunching = false
    /// Counted in moments of leaving since the loop began.
    private var leave: Int?
    /// Something else needs his place: every one-shot on the way out plays faster.
    private var isHurriedOut = false

    init(catalog: WukongCatalog) { self.catalog = catalog }

    /// When `step` has something to do next; nil while nothing will change by itself.
    var nextEvent: TimeInterval? {
        guard let segment else { return nil }
        if case .loop(let here) = segment.clip {
            guard want != here, let leave, let turn = turn(of: segment.clip) else { return nil }
            return segment.start + Double(leave) * turn
        }
        if segment.clip == .hello, !isLaunching { return nil }
        return segment.end
    }

    /// Sheets worth decoding before they are needed.
    var upcoming: [String] {
        guard let segment else { return [] }
        switch segment.clip {
        case .hello: return [WukongClip.tumble.sheet(row: 0), WukongClip.loop(.rest).sheet(row: 0)]
        case .rise, .cheer, .tumble: return [WukongClip.loop(.rest).sheet(row: 0)]
        case .duck: return []
        case .join(_, let to): return [to.rawValue]
        case .loop(let here):
            guard want != here, let leave, let exits = catalog.info(segment.clip)?.exits else { return [] }
            let (clip, row) = way(from: here, row: leave % exits)
            if case .join(_, let to) = clip { return [clip.sheet(row: row), to.rawValue] }
            return [clip.sheet(row: row)]
        }
    }

    mutating func ask(_ state: WukongState, inHurry: Bool = false, at now: TimeInterval) {
        want = state
        isHurriedOut = state == .none && inHurry
        if state.callsYou || isHurriedOut { hurry(at: now) }
    }

    /// Gone at once, with no way out drawn: another place shows him, or the keyboard is up.
    mutating func cut() {
        segment = nil
        want = .none
        leave = nil
        isLaunching = false
    }

    /// The empty panel: one wave, then he stands on its last frame.
    mutating func wave(at now: TimeInterval) {
        cut()
        play(.hello, at: now + Self.helloDelay)
    }

    /// From the empty panel to the composer. A wave in progress ends first, quickly.
    mutating func launch(at now: TimeInterval) {
        guard segment?.clip == .hello else { return play(.tumble, at: now) }
        isLaunching = true
        speedUp(to: 0.3, at: now)
    }

    mutating func step(at now: TimeInterval) {
        // Each pass starts one clip; a late wake can pass through several.
        for _ in 0..<8 {
            guard let segment else {
                guard want != .none else { return }
                play(.rise, at: now)
                continue
            }
            if case .loop(let here) = segment.clip {
                guard want != here, let turn = turn(of: segment.clip), let exits = catalog.info(segment.clip)?.exits else {
                    leave = nil
                    return
                }
                func moment(after time: TimeInterval) -> Int {
                    max(0, Int(((time - segment.start) / turn - 0.02).rounded(.up)))
                }
                let earliest = moment(after: want.isUrgent ? now : max(now, segment.start + Self.dwell))
                var next = leave ?? earliest
                if want.isUrgent { next = min(next, earliest) }
                if now - (segment.start + Double(next) * turn) > Self.slack { next = moment(after: now) }
                leave = next
                let at = segment.start + Double(next) * turn
                guard now >= at - 0.001 else { return }
                let (clip, row) = way(from: here, row: next % exits)
                play(clip, row: row, at: at)
                continue
            }
            if segment.clip == .hello, !isLaunching { return }
            guard now >= segment.end - 0.001 else { return }
            let at = now - segment.end > Self.slack ? now : segment.end
            switch segment.clip {
            case .hello: play(.tumble, at: at)
            case .duck: self.segment = nil
            case .join(_, .cheer): play(.cheer, at: at)
            case .join(_, let to): play(.loop(to), at: at)
            case .rise, .cheer, .tumble, .loop: play(.loop(.rest), at: at)
            }
        }
    }

    func frame(at now: TimeInterval) -> Int {
        guard let segment, let info = catalog.info(segment.clip) else { return 0 }
        let progress = max(0, (now - segment.start) / segment.duration)
        if segment.isLoop {
            return min(info.frames - 1, Int((progress - progress.rounded(.down)) * Double(info.frames)))
        }
        return min(info.frames - 1, segment.firstFrame + Int(progress * Double(info.frames - segment.firstFrame)))
    }

    /// One join toward the wish, or through standing where none is drawn.
    private func way(from here: WukongState, row: Int) -> (clip: WukongClip, row: Int) {
        if here == .rest, want == .none { return (.duck, 0) }
        let target = want == .none ? .rest : want
        let direct = WukongClip.join(here, target)
        return (catalog.info(direct) == nil ? .join(here, .rest) : direct, row)
    }

    private func turn(of clip: WukongClip) -> TimeInterval? {
        guard let info = catalog.info(clip), let exits = info.exits else { return nil }
        return info.secs / Double(exits)
    }

    private mutating func play(_ clip: WukongClip, row: Int = 0, at start: TimeInterval) {
        guard let info = catalog.info(clip) else { return cut() }
        segment = Segment(clip: clip, row: row, start: start, duration: info.secs)
        leave = nil
        if clip == .tumble { isLaunching = false }
        // One jump for one finished run; after it he stands.
        if clip == .cheer, want == .cheer { want = .rest }
        if want.callsYou || isHurriedOut { hurry(at: start) }
    }

    /// With these limits every way to a wish that calls you takes under a second.
    private mutating func hurry(at now: TimeInterval) {
        switch segment?.clip {
        case .rise, .cheer: speedUp(to: 0.3, at: now)
        case .duck: speedUp(to: 0.2, at: now)
        case .tumble: speedUp(to: 0.4, at: now)
        case .hello where isLaunching: speedUp(to: 0.15, at: now)
        case .join where isHurriedOut: speedUp(to: 0.15, at: now)
        default: break
        }
    }

    /// Plays what is left of a one-shot in `limit` seconds: every pose still shows, only faster.
    private mutating func speedUp(to limit: TimeInterval, at now: TimeInterval) {
        guard var fast = segment, fast.end - now > limit else { return }
        fast.firstFrame = frame(at: now)
        fast.start = now
        fast.duration = limit
        segment = fast
    }
}
