import SwiftUI
import XCTest
@testable import WukongMind

/// The band's breath and how it follows a voice. No test waits: each moves its own clock.
@MainActor
final class VoiceBreathTests: XCTestCase {
    /// A pulse whose display asks for a frame 120 times a second.
    @MainActor
    private final class Display {
        var time: TimeInterval = 1_000
        var loudness = 0.0
        private(set) lazy var pulse: VoicePulse = {
            let pulse = VoicePulse(clock: { [unowned self] in time }, runsItself: false)
            pulse.loudness = { [unowned self] _ in loudness }
            return pulse
        }()

        /// Every look shown on the way.
        @discardableResult
        func run(_ seconds: TimeInterval) -> [VoiceBreath.Look] {
            var looks: [VoiceBreath.Look] = []
            for _ in 0..<Int((seconds * 120).rounded()) {
                time += 1.0 / 120
                pulse.tick()
                looks.append(pulse.look)
            }
            return looks
        }
    }

    func testABreathIsASineBetweenItsTwoBrightnesses() {
        var breath = VoiceBreath()
        breath.set(.quiet, at: 100)
        let sizes: [(TimeInterval, Double)] = [
            (0, 0.30), (0.95, 0.51), (1.9, 0.72), (2.05, 0.72), (2.2, 0.72), (3.4, 0.51), (4.6, 0.30),
            // The third breath is whole; the fourth is levelled out from its start.
            (4.6 * 2 + 1.9, 0.72), (13.8 + 1.9, 0.30 + 0.42 * 2.1 / 4), (17.8, 0.30), (60, 0.30)
        ]
        for (time, brightness) in sizes {
            let look = breath.look(loudness: 1, at: 100 + time)
            XCTAssertEqual(look.brightness, brightness, accuracy: 0.0001, "after \(time) s")
            XCTAssertEqual(look.lineWidth, 2, "nobody speaks, so the line keeps its width")
        }
    }

    func testNotOneFrameAfterTheBreathHasLevelledOut() {
        let display = Display()
        display.pulse.set(.quiet)
        display.run(17.7)
        XCTAssertTrue(display.pulse.isMoving)
        display.run(0.2)
        XCTAssertFalse(display.pulse.isMoving)
        XCTAssertEqual(display.pulse.look, .resting)
        let drawn = display.pulse.frames
        display.run(600)
        XCTAssertEqual(display.pulse.frames, drawn)

        display.pulse.set(.sound)
        display.pulse.set(.quiet)
        display.run(1.9)
        XCTAssertEqual(display.pulse.look.brightness, 0.72, accuracy: 0.001, "a word starts the breath anew")
    }

    func testTheLineFollowsAVoiceUpFastAndDownSlowly() {
        let display = Display()
        display.pulse.set(.sound)
        display.loudness = 1
        let start = display.pulse.frames
        display.run(0.08)
        XCTAssertEqual(display.pulse.look.lineWidth, 2 + 2.2 * (1 - exp(-1)), accuracy: 0.35)
        display.run(0.92)
        assertClose(display.pulse.look, VoiceBreath.Look(brightness: 1, lineWidth: 4.2), accuracy: 0.001)
        XCTAssertLessThanOrEqual(display.pulse.frames - start, 30, "at most 30 a second, however fast the display is")
        XCTAssertGreaterThan(display.pulse.frames - start, 25)
        display.loudness = 0
        display.run(0.26)
        XCTAssertEqual(display.pulse.look.lineWidth, 2 + 2.2 * exp(-1), accuracy: 0.15)
        display.pulse.set(.steady)
        display.run(3)
        XCTAssertEqual(display.pulse.look, .resting)
        XCTAssertFalse(display.pulse.isMoving)
    }

    func testNothingJumpsWhenAWordCutsABreathOrEnds() {
        let display = Display()
        display.pulse.set(.quiet)
        var looks = display.run(1.9)
        display.pulse.set(.sound)
        display.loudness = 0.2
        looks += display.run(1)
        display.pulse.set(.quiet)
        looks += display.run(6)
        display.pulse.set(.steady)
        looks += display.run(2)
        for (old, new) in zip(looks, looks.dropFirst()) {
            XCTAssertEqual(old.brightness, new.brightness, accuracy: 0.06)
            XCTAssertEqual(old.lineWidth, new.lineWidth, accuracy: 0.2)
        }
    }

    func testTheRingStandsStillWithTheMicrophoneOff() {
        let display = Display()
        display.pulse.set(.quiet)
        display.run(1.5)
        display.loudness = 1
        display.pulse.set(.off)
        XCTAssertEqual(display.pulse.look, .resting)
        XCTAssertFalse(display.pulse.isMoving)
        let drawn = display.pulse.frames
        XCTAssertEqual(Set(display.run(30).map(\.lineWidth)), [2])
        XCTAssertEqual(display.pulse.frames, drawn)
    }

    func testTheSessionDecidesWhatMoves() {
        var mayNotMove = false
        let display = Display()
        let mood = VoiceMood(pulse: display.pulse, mayNotMove: { mayNotMove })
        display.loudness = 1

        // What he acts out, and whether the ring moves two seconds later.
        let cases: [(VoiceSession.State, muted: Bool, hears: Bool, WukongScene.Voice, moves: Bool)] = [
            (.connecting, false, false, .off, false),
            (.listening, false, false, .listening, true),
            (.listening, false, true, .hearingYou, true),
            (.thinking, false, false, .thinking, false),
            (.speaking, false, false, .speaking, true),
            (.listening, true, true, .quiet, false),
            (.speaking, true, false, .speaking, false),
            (.reconnecting, false, false, .quiet, false),
            (.ended(.user), false, false, .off, false)
        ]
        for still in [false, true] {
            mayNotMove = still
            for (state, muted, hears, voice, moves) in cases {
                mood.show(state, isMuted: muted, hearsYou: hears)
                XCTAssertEqual(mood.voice, voice, "\(state), muted \(muted)")
                display.run(2)
                let drawn = display.pulse.frames
                display.run(1)
                XCTAssertEqual(display.pulse.frames > drawn, moves && !still, "\(state), muted \(muted), still \(still)")
                if !moves || still { XCTAssertEqual(display.pulse.look, .resting, "\(state)") }
            }
        }
        mayNotMove = false
        mood.agentWorks = true
        mood.show(.listening, isMuted: false, hearsYou: false)
        XCTAssertFalse(display.pulse.isMoving, "no breath while the Agent works")
    }

    func testARealDisplayLinkStopsWithTheMovementAndGoesWithThePulse() {
        var time: TimeInterval = 0
        var pulse: VoicePulse? = VoicePulse(clock: { time })
        weak let gone = pulse
        pulse?.set(.quiet)
        let drew = expectation(description: "a frame")
        withObservationTracking { _ = pulse?.look } onChange: { drew.fulfill() }
        time = 1
        wait(for: [drew], timeout: 20)
        time = 100
        let stopped = expectation(description: "no more frames")
        withObservationTracking { _ = pulse?.isMoving } onChange: { stopped.fulfill() }
        wait(for: [stopped], timeout: 20)
        XCTAssertEqual(pulse?.look, .resting)
        pulse?.set(.sound)
        pulse = nil
        XCTAssertNil(gone, "the display link kept it")
    }

    /// The band on screen: drawn again with the breath, and after it not once.
    func testTheBandIsNotDrawnAgainAfterTheBreath() {
        let wasEnabled = PerfProbe.isEnabled
        PerfProbe.isEnabled = true
        defer { PerfProbe.isEnabled = wasEnabled }
        let display = Display()
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 100))
        window.rootViewController = UIHostingController(rootView: VoiceBandInk(
            line: VoiceBandLine(extent: 1, from: 0, part: 1), color: .yellow, extraWidth: 0, pulse: display.pulse
        ))
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        func drawings(during seconds: TimeInterval) -> Int {
            let before = PerfProbe.snapshot.counts["VoiceBandInk.body", default: 0]
            for _ in 0..<20 {
                display.run(seconds / 20)
                window.layoutIfNeeded()
                RunLoop.main.run(until: Date())
                CATransaction.flush()
            }
            return PerfProbe.snapshot.counts["VoiceBandInk.body", default: 0] - before
        }
        _ = drawings(during: 1)
        display.pulse.set(.quiet)
        XCTAssertGreaterThan(drawings(during: 1.8), 10)
        _ = drawings(during: 17)
        XCTAssertEqual(drawings(during: 60), 0)
    }

    func testHeHoldsHisPoseOnlyWhenTheBreathIsAtRest() {
        let display = Display()
        let mood = VoiceMood(pulse: display.pulse, mayNotMove: { false })
        func scene(_ work: WukongScene.Work? = nil) -> WukongScene {
            var scene = WukongScene()
            (scene.voice, scene.work) = (mood.voice, work)
            return scene
        }
        XCTAssertFalse(mood.holdsStill(scene()), "without voice nothing changes")
        mood.show(.listening, isMuted: false, hearsYou: false)
        XCTAssertFalse(mood.holdsStill(scene()))
        display.run(18)
        XCTAssertTrue(mood.holdsStill(scene()))
        XCTAssertFalse(mood.holdsStill(scene(.acting)), "he works")
        mood.show(.listening, isMuted: false, hearsYou: true)
        XCTAssertFalse(mood.holdsStill(scene()))
        mood.show(.listening, isMuted: true, hearsYou: false)
        XCTAssertTrue(mood.holdsStill(scene()))
    }

    private func assertClose(_ a: VoiceBreath.Look, _ b: VoiceBreath.Look, accuracy: Double, line: UInt = #line) {
        XCTAssertEqual(a.brightness, b.brightness, accuracy: accuracy, line: line)
        XCTAssertEqual(a.lineWidth, b.lineWidth, accuracy: accuracy, line: line)
    }
}
