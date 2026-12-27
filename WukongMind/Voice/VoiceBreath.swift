import Combine
import Observation
import QuartzCore
import UIKit

// How the gold band breathes while the microphone is on and follows the voices (design-motion.md §2b).
// `VoiceBreath` is the arithmetic, with the time passed in; `VoicePulse` draws its frames and stops when
// there is nothing left to move.

struct VoiceBreath {
    enum Mode: Equatable {
        /// The microphone is off, or nothing may move: the resting look, at once.
        case off
        /// Something else has the word (the Agent works): the last sound fades, no breath.
        case steady
        /// The microphone is on and nobody speaks.
        case quiet
        /// The person or Wukong speaks.
        case sound
    }

    struct Look: Equatable {
        /// 0 to 1; breathing stays between `low` and `high`.
        var brightness: Double
        /// Points.
        var lineWidth: Double

        static let resting = Look(brightness: low, lineWidth: thin)
    }

    static let (inhale, hold, exhale) = (1.9, 0.3, 2.4)
    static let length = inhale + hold + exhale
    static let (low, high) = (0.3, 0.72)
    static let breathsBeforeRest = 3.0
    static let levelling = 4.0
    static let (rise, fall) = (0.08, 0.26)
    static let (thin, thick) = (2.0, 4.2)

    private(set) var mode = Mode.off
    private var quietSince: TimeInterval = 0
    /// The followed level, 0 to 1.
    private var level = 0.0
    /// What was left of a breath when a sound cut it off.
    private var cutBreath = 0.0
    private var lastLook: TimeInterval = 0

    mutating func set(_ new: Mode, at now: TimeInterval) {
        guard new != mode else { return }
        if new == .off {
            (level, cutBreath) = (0, 0)
        } else {
            if mode == .off { lastLook = now }
            if mode == .quiet { cutBreath = max(cutBreath, breath(at: now)) }
            if new == .quiet { quietSince = now }
        }
        mode = new
    }

    /// The look at `now`; `loudness` (0 to 1) counts only while someone speaks.
    mutating func look(loudness: Double, at now: TimeInterval) -> Look {
        guard mode != .off else { return .resting }
        let step = max(0, now - lastLook)
        lastLook = now
        let target = mode == .sound ? min(1, max(0, loudness)) : 0
        level += (target - level) * (1 - exp(-step / (target > level ? Self.rise : Self.fall)))
        cutBreath *= exp(-step / Self.fall)
        // Below what an eye can see: it has arrived.
        if target == 0, level < 0.004 { level = 0 }
        if cutBreath < 0.004 { cutBreath = 0 }
        let breath = max(cutBreath, breath(at: now))
        return Look(
            brightness: Self.low + max((Self.high - Self.low) * breath, (1 - Self.low) * level),
            lineWidth: Self.thin + (Self.thick - Self.thin) * level
        )
    }

    /// False once every later look is the same until the mode changes.
    func isMoving(at now: TimeInterval) -> Bool {
        switch mode {
        case .off: false
        case .sound: true
        case .steady: level > 0 || cutBreath > 0
        case .quiet: level > 0 || cutBreath > 0 || now - quietSince < Self.breathsBeforeRest * Self.length + Self.levelling
        }
    }

    /// 0 to 1: a sine in, a short hold, a sine out; three whole breaths, then smaller and smaller ones.
    private func breath(at now: TimeInterval) -> Double {
        guard mode == .quiet else { return 0 }
        let time = max(0, now - quietSince)
        let left = (Self.breathsBeforeRest * Self.length + Self.levelling - time) / Self.levelling
        let phase = time.truncatingRemainder(dividingBy: Self.length)
        func sine(_ part: Double) -> Double { (1 - cos(.pi * part)) / 2 }
        let size = if phase < Self.inhale { sine(phase / Self.inhale) }
            else if phase < Self.inhale + Self.hold { 1.0 }
            else { 1 - sine((phase - Self.inhale - Self.hold) / Self.exhale) }
        return size * min(1, max(0, left))
    }
}

/// The band's look, frame by frame. A view that reads `look` is drawn again only when it changes, and no
/// frame is asked for while nothing moves.
@MainActor
@Observable
final class VoicePulse {
    static let framesPerSecond = 30.0

    private(set) var look = VoiceBreath.Look.resting
    /// Frames are being asked for.
    private(set) var isMoving = false
    /// Every look worked out, for tests.
    @ObservationIgnored private(set) var frames = 0
    /// The loudness now, 0 to 1.
    @ObservationIgnored var loudness: (TimeInterval) -> Double = { _ in 0 }

    @ObservationIgnored private var breath = VoiceBreath()
    @ObservationIgnored private var lastFrame = -TimeInterval.infinity
    @ObservationIgnored private var link: CADisplayLink?
    @ObservationIgnored private let clock: () -> TimeInterval
    /// Tests move their own clock and call `tick`.
    @ObservationIgnored private let runsItself: Bool

    init(clock: @escaping () -> TimeInterval = { Date.timeIntervalSinceReferenceDate }, runsItself: Bool = true) {
        self.clock = clock
        self.runsItself = runsItself
    }

    func set(_ mode: VoiceBreath.Mode) {
        guard mode != breath.mode else { return }
        breath.set(mode, at: clock())
        if mode == .off { show(.resting) }
        run(breath.isMoving(at: clock()))
    }

    /// The display asks for a frame, perhaps more often than wanted.
    func tick() {
        let now = clock()
        guard isMoving, now - lastFrame >= 1 / Self.framesPerSecond - 0.002 else { return }
        lastFrame = now
        frames += 1
        show(breath.look(loudness: loudness(now), at: now))
        if !breath.isMoving(at: now) { run(false) }
    }

    private func show(_ new: VoiceBreath.Look) {
        if look != new { look = new }
    }

    private func run(_ moving: Bool) {
        guard moving != isMoving else { return }
        isMoving = moving
        link?.invalidate()
        link = nil
        guard moving, runsItself else { return }
        let link = CADisplayLink(target: Beat(self), selector: #selector(Beat.fire(_:)))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 20, maximum: 30, preferred: 30)
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    /// A display link holds its target: this one lets the pulse go, and ends with it.
    @MainActor
    private final class Beat: NSObject {
        private weak var pulse: VoicePulse?
        init(_ pulse: VoicePulse) { self.pulse = pulse }

        @objc func fire(_ link: CADisplayLink) {
            guard let pulse else { return link.invalidate() }
            pulse.tick()
        }
    }
}

/// What a voice session looks like at this moment, for the band and for Wukong. A view that reads it is not
/// drawn again for every second and every word of the session.
@MainActor
@Observable
final class VoiceMood {
    private(set) var voice = WukongScene.Voice.off
    /// Reduce Motion or Low Power Mode: he shows stills too.
    private(set) var isStill = false
    /// The Agent works on what was asked: that has its own light, so nothing breathes.
    var agentWorks = false { didSet { if agentWorks != oldValue { refresh() } } }
    let pulse: VoicePulse

    @ObservationIgnored private var state = VoiceSession.State.idle
    @ObservationIgnored private var isMuted = false
    @ObservationIgnored private var hearsYou = false
    @ObservationIgnored private var session: AnyCancellable?
    @ObservationIgnored private var system: AnyCancellable?
    @ObservationIgnored private let mayNotMove: @MainActor () -> Bool

    init(
        pulse: VoicePulse? = nil,
        mayNotMove: @escaping @MainActor () -> Bool = { UIAccessibility.isReduceMotionEnabled || ProcessInfo.processInfo.isLowPowerModeEnabled }
    ) {
        self.pulse = pulse ?? VoicePulse()
        self.mayNotMove = mayNotMove
        let center = NotificationCenter.default
        system = center.publisher(for: UIAccessibility.reduceMotionStatusDidChangeNotification)
            .merge(with: center.publisher(for: .NSProcessInfoPowerStateDidChange))
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in MainActor.assumeIsolated { self?.refresh() } }
    }

    func follow(_ session: VoiceSession, levels: VoiceLevels?) {
        pulse.loudness = { [weak self] time in
            guard let self, let levels else { return 0.4 }
            // The same scale as the drawer's level bars.
            return Double(voice == .speaking ? levels.output(at: time) * 2.5 : levels.input * 3)
        }
        self.session = Publishers.CombineLatest3(session.$state, session.$isMuted, session.$gateOpen)
            .sink { [weak self] state, isMuted, hearsYou in
                MainActor.assumeIsolated { self?.show(state, isMuted: isMuted, hearsYou: hearsYou) }
            }
    }

    func show(_ state: VoiceSession.State, isMuted: Bool, hearsYou: Bool) {
        (self.state, self.isMuted, self.hearsYou) = (state, isMuted, hearsYou && !isMuted)
        refresh()
    }

    /// Nothing has happened since the breath came to rest, so he holds his pose too: then nothing is drawn.
    func holdsStill(_ scene: WukongScene) -> Bool {
        voice != .off && !pulse.isMoving && [.hear, .rest, .ask].contains(scene.state)
    }

    private func refresh() {
        let voice: WukongScene.Voice = switch state {
        case .idle, .connecting, .ended, .failed: .off
        case .reconnecting: .quiet
        case .speaking: .speaking
        case .thinking: .thinking
        case .listening: isMuted ? .quiet : hearsYou ? .hearingYou : .listening
        }
        if self.voice != voice { self.voice = voice }

        if isStill != mayNotMove() { isStill.toggle() }
        let mode: VoiceBreath.Mode = if isMuted || isStill || !state.isActive { .off }
            else if voice == .speaking || voice == .hearingYou { .sound }
            else if agentWorks || voice == .thinking { .steady }
            else { .quiet }
        pulse.set(mode)
    }
}
