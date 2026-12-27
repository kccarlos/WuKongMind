import UIKit
import XCTest
@testable import WukongMind

/// The rules of voice around the address bar (VoiceBand.swift): the slide, the band's shape, colours and words.
final class VoiceBandTests: XCTestCase {
    private func slide(_ points: [(CGFloat, CGFloat)]) -> VoiceSlide {
        var slide = VoiceSlide()
        for (x, y) in points { slide.moved(x: x, y: y) }
        return slide
    }

    func testTheSlideCountsOnlyAtTheFarEndWhenTheFingerLifts() {
        // (the finger's way, what lifting does)
        let cases: [([(CGFloat, CGFloat)], VoiceSlide.Direction?)] = [
            ([(9, 0)], nil), ([(139, 0)], nil), ([(140, 0)], .right), ([(-139, 0)], nil), ([(-140, 0)], .left),
            ([(150, 0), (90, 0)], nil), ([(-150, 0), (-20, 0)], nil), ([(90, 0), (150, 0)], .right),
            // Across to the other side: the direction was chosen at 10 pt.
            ([(12, 0), (-200, 0)], nil),
            // Up or down first: another gesture, for good.
            ([(4, -11), (200, -11)], nil), ([(12, 3), (160, -90)], .right),
        ]
        for (way, result) in cases { XCTAssertEqual(slide(way).result, result, "\(way)") }
        XCTAssertEqual(slide([(9, 9)]).phase, .undecided, "Still a tap")
        XCTAssertEqual(slide([(10, 9)]).phase, .sliding(.right))
        XCTAssertEqual(slide([(9, -10)]).phase, .vertical)
        XCTAssertEqual(slide([(70, 0)]).fraction, 0.5)
    }

    func testASlideStartsOnTheNameAndNotOnAButton() {
        // iPhone, 366 pt: ⋯ leading; Reload, tabs and chat trailing.
        let phone = VoiceSlide.startRange(barWidth: 366, isPill: false, leadingButtons: 0, trailingButtons: 2)
        for x: CGFloat in [28, 230, 284, 338] { XCTAssertFalse(phone.contains(x), "a button at \(x)") }
        XCTAssertTrue(phone.contains(120))
        XCTAssertEqual(phone.upperBound - phone.lowerBound, 174)
        let pill = VoiceSlide.startRange(barWidth: 150, isPill: true, leadingButtons: 0, trailingButtons: 2)
        XCTAssertEqual(pill, 0...150)
        // iPad split: the field is centred and at most 520 pt.
        let split = VoiceSlide.startRange(barWidth: 1170, isPill: false, leadingButtons: 2, trailingButtons: 3, maxFieldWidth: 520)
        XCTAssertEqual(split.upperBound - split.lowerBound, 432)
    }

    func testTheBandGrowsFromTheRingAroundTheBar() {
        let bar = CGSize(width: 366, height: 56)
        let ring = VoiceBandShape.frame(bar: bar, progress: 0)
        XCTAssertEqual(ring, CGRect(x: 319, y: 9, width: 38, height: 38), "On the ring button's own line")
        XCTAssertEqual(VoiceBandShape.frame(bar: bar, progress: 1), CGRect(x: -1.5, y: -1.5, width: 369, height: 59))
        for step in 0...20 {
            let frame = VoiceBandShape.frame(bar: bar, progress: CGFloat(step) / 20)
            XCTAssertEqual(frame.maxX - frame.height / 2, 338, accuracy: 0.001, "The trailing arc keeps its centre")
        }
        // Every bar between whole and pill, and the pill: the circle is inside, the band is around.
        for (width, height) in [(520.0, 48.0), (250, 45), (240, 43), (150, 34), (1170, 52)] {
            let size = CGSize(width: width, height: height), outer = CGRect(origin: .zero, size: size)
            XCTAssertTrue(outer.contains(VoiceBandShape.frame(bar: size, progress: 0)), "\(size)")
            XCTAssertTrue(VoiceBandShape.frame(bar: size, progress: 1).contains(outer), "\(size)")
        }
    }

    func testTheBandTurnsOnlyWhileSomethingIsUnderWay() {
        func turn(_ state: VoiceBandState, _ since: TimeInterval = 5, reduce: Bool = false) -> TimeInterval? {
            VoiceBandMotion.turn(state, connectingFor: since, reduceMotion: reduce)
        }
        XCTAssertNil(turn(.connecting, 0.29), "Connected within 0.3 s, it never turns")
        XCTAssertEqual(turn(.connecting, 0.3), 1)
        XCTAssertEqual(turn(.working(step: 1)), 2.4)
        for state in [VoiceBandState.listening, .speaking, .needsYou, .off] { XCTAssertNil(turn(state)) }
        XCTAssertNil(turn(.connecting, reduce: true))
        XCTAssertNil(turn(.working(step: 1), reduce: true))
    }

    func testEachStateHasItsColourAndAWord() {
        typealias S = VoiceBandState
        func state(_ session: VoiceSession.State?, _ agent: AgentRingState = .idle, step: Int = 0) -> S {
            S.resolve(session: session, agent: agent, step: step)
        }
        XCTAssertEqual(state(nil), .off)
        XCTAssertEqual(state(.ended(.idle)), .off)
        XCTAssertEqual(state(.failed(.connectionLost)), .off)
        XCTAssertEqual(state(.connecting, .working), .connecting)
        XCTAssertEqual(state(.listening, .working, step: 3), .working(step: 3))
        XCTAssertEqual(state(.speaking, .working), .speaking)
        XCTAssertEqual(state(.speaking, .needsYou), .needsYou)
        XCTAssertEqual(S.resolve(session: .listening, agent: .needsYou, step: 2, isHolding: true), .holding)
        XCTAssertEqual(S.resolve(session: nil, agent: .needsYou, step: 2, isHolding: true), .off)
        XCTAssertEqual(state(.thinking), .thinking)

        let tints: [(S, S.Tint?)] = [
            (.off, nil), (.connecting, nil), (.reconnecting, nil), (.listening, .gold), (.thinking, .gold),
            (.speaking, .gold), (.working(step: 1), .blue), (.needsYou, .red),
        ]
        for (state, tint) in tints {
            XCTAssertEqual(state.tint(muted: false), tint, "\(state)")
            if tint != nil {
                XCTAssertEqual(state.tint(muted: true), .grey, "\(state)")
                XCTAssertNotNil(state.line(muted: false), "No colour without a word: \(state)")
                XCTAssertNotNil(state.line(muted: true)?.symbol, "Grey comes with the struck-out microphone: \(state)")
            }
        }
        XCTAssertEqual(S.needsYou.line(muted: true)?.action, .openChat)
        XCTAssertEqual(S.listening.line(muted: true)?.action, .unmute)
        XCTAssertNil(S.listening.line(muted: false)?.action)
    }

    @MainActor
    func testAToastGoesUpOnlyAsFarAsTheWordsReach() {
        XCTAssertEqual(AboveVoiceWords.offset(wordsTop: 700, restingBottom: 780), -80 - DCTheme.spacingS)
        XCTAssertEqual(AboveVoiceWords.offset(wordsTop: 900, restingBottom: 780), 0, "Words below it leave it alone")
        XCTAssertEqual(AboveVoiceWords.offset(wordsTop: nil, restingBottom: 780), 0)
    }
}

/// What stays above the bar after voice, and what a finished slide does (`VoiceController`).
@MainActor
final class VoiceLineTests: XCTestCase {
    private func model(key: String) -> AppModel {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let app = AppModel(store: PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()))
        app.allowAllAIProviders()
        app.browser.onPageContextChanged = nil
        addTeardownBlock { @MainActor in app.voice.end(); app.browser.webView.stopLoading() }
        app.router.splitLayout = false
        var gemini = app.settings.configuration(for: .gemini)
        gemini.apiKey = key
        app.settings.setConfiguration(gemini, for: .gemini)
        app.voice.useScriptedSession = true
        return app
    }

    private func wait(for what: String, _ condition: () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline, !condition() { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(condition(), what)
    }

    func testAReasonGoesByItself() async throws {
        let app = model(key: "")
        app.voice.noticeStay = .milliseconds(50)
        app.voice.start()
        XCTAssertEqual(app.voice.notice?.text, VoiceSession.Failure.noKey.message)
        XCTAssertEqual(app.voice.notice?.action, .typeInstead)
        XCTAssertEqual(app.bottomLayer, .barWithVoice)
        try await wait(for: "The reason has to be closed by hand") { !app.voice.showsLine }
        XCTAssertNil(app.voice.startFailure)
        XCTAssertEqual(app.bottomLayer, .bar)
    }

    func testAnEndTheyAskedForSaysNothing() async throws {
        let app = model(key: "test-key")
        app.voice.start()
        XCTAssertTrue(app.voice.showsLine)
        app.voice.live.slide = VoiceSlide()
        app.voice.live.slide?.moved(x: -150, y: 0)
        app.voice.finishSlide()
        XCTAssertFalse(app.voice.isActive, "Left ends")
        XCTAssertNil(app.voice.notice)
        XCTAssertNil(app.voice.live.slide)
        try await wait(for: "The session's end stays") { app.voice.session == nil }
    }

    func testASlideRightMutesAndUnmutesAndAShortOneDoesNothing() {
        let app = model(key: "test-key")
        app.voice.start()
        for (way, muted) in [(139.0, false), (140, true), (100, true), (140, false)] {
            app.voice.live.slide = VoiceSlide()
            app.voice.live.slide?.moved(x: way, y: 0)
            app.voice.finishSlide()
            XCTAssertEqual(app.voice.session?.isMuted, muted, "\(way)")
            XCTAssertEqual(app.voice.live.isMuted, muted)
            XCTAssertTrue(app.voice.isActive)
        }
    }

    /// The recognizer's view is the window, whose own `window` is nil.
    func testAPullOverVoiceKnowsTheWindowsHeight() {
        let app = model(key: "test-key")
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 874))
        let bar = VoiceSlideCatcher.view(for: app.voice)
        bar.frame = CGRect(x: 18, y: 790, width: 366, height: 56)
        window.addSubview(bar)
        let recognizer = bar.recognizer, finger = Finger(at: CGPoint(x: 200, y: 818))
        XCTAssertTrue(recognizer.view === window)
        XCTAssertEqual(WindowPose(of: recognizer.view).size, window.bounds.size)
        XCTAssertEqual(WindowPose(of: bar).size, window.bounds.size)

        var toBottomEdge: CGFloat?, distance: CGFloat?, opened = false
        recognizer.makePull = {
            toBottomEdge = $0
            return RingPull(startToBottomEdge: $0, pullsDown: false)
        }
        recognizer.pulled = { if let pull = $0 { distance = pull.distance } }
        recognizer.openChat = { opened = true }
        recognizer.touchesBegan([finger], with: UIEvent())
        XCTAssertEqual(toBottomEdge, 874 - 818)
        for up: CGFloat in [20, 60] {
            finger.point.y = 818 - up
            recognizer.touchesMoved([finger], with: UIEvent())
        }
        XCTAssertEqual(distance, 60)
        recognizer.touchesEnded([finger], with: UIEvent())
        XCTAssertTrue(opened)
    }

    /// The finger is past the end when the window turns, or when the bar goes because the window grew into the split
    /// layout: lifting it then does nothing. Without either it mutes or ends.
    func testASlideDoesNothingWhenTheWindowChangesUnderIt() throws {
        enum Change: CaseIterable { case none, turn, noBar }
        for change in Change.allCases {
            for way: CGFloat in [170, -170] {
                let app = model(key: "test-key")
                app.voice.start()
                let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 874))
                let bar = VoiceSlideCatcher.view(for: app.voice)
                bar.frame = CGRect(x: 18, y: 790, width: 366, height: 56)
                window.addSubview(bar)
                let recognizer = bar.recognizer, finger = Finger(at: CGPoint(x: 200, y: 818)), event = UIEvent()
                XCTAssertTrue(recognizer.view === window)

                recognizer.touchesBegan([finger], with: event)
                for x in [way / 4, way] {
                    finger.point.x = 200 + x
                    recognizer.touchesMoved([finger], with: event)
                }
                XCTAssertEqual(app.voice.live.slide?.isAtEnd, true, "The slide is not at its end before the change")
                switch change {
                case .none: break
                case .turn: window.frame.size = CGSize(width: 874, height: 402)
                case .noBar: bar.removeFromSuperview()
                }
                recognizer.touchesEnded([finger], with: event)

                let acts = change == .none
                XCTAssertEqual(app.voice.isActive, !(acts && way < 0), "\(change) \(way)")
                XCTAssertEqual(app.voice.live.isMuted, acts && way > 0, "\(change) \(way)")
                XCTAssertNil(app.voice.live.slide, "\(change) \(way)")
            }
        }
    }

    /// From one landscape to the other the window keeps its size, but the finger's place in it jumps to the other side.
    func testASlideDoesNothingAfterAHalfTurn() async throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom == .pad, "An iPad does not turn when an app asks.")
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        func turn(to orientation: UIInterfaceOrientation) async throws {
            scene.requestGeometryUpdate(.iOS(interfaceOrientations: UIInterfaceOrientationMask(rawValue: 1 << orientation.rawValue)))
            let end = Date().addingTimeInterval(10)
            while scene.effectiveGeometry.interfaceOrientation != orientation, Date() < end { try await Task.sleep(for: .milliseconds(20)) }
            XCTAssertEqual(scene.effectiveGeometry.interfaceOrientation, orientation, "The screen did not turn.")
        }
        for way: CGFloat in [170, -170] {
            try await turn(to: .landscapeRight)
            let app = model(key: "test-key")
            app.voice.start()
            let window = UIWindow(windowScene: scene)
            let bar = VoiceSlideCatcher.view(for: app.voice)
            bar.frame = CGRect(x: 100, y: 300, width: 520, height: 56)
            window.addSubview(bar)
            let recognizer = bar.recognizer, finger = Finger(at: CGPoint(x: 360, y: 328)), event = UIEvent()
            let size = window.bounds.size

            recognizer.touchesBegan([finger], with: event)
            for x in [way / 4, way] {
                finger.point.x = 360 + x
                recognizer.touchesMoved([finger], with: event)
            }
            XCTAssertEqual(app.voice.live.slide?.isAtEnd, true, "The slide is not at its end before the turn")
            try await turn(to: .landscapeLeft)
            XCTAssertEqual(window.bounds.size, size)
            recognizer.touchesEnded([finger], with: event)

            XCTAssertTrue(app.voice.isActive, "\(way)")
            XCTAssertFalse(app.voice.live.isMuted, "\(way)")
            XCTAssertNil(app.voice.live.slide, "\(way)")
            bar.removeFromSuperview()
        }
        try await turn(to: .portrait)
    }
}

/// A touch that is where the test says.
private final class Finger: UITouch {
    var point: CGPoint
    init(at point: CGPoint) {
        self.point = point
        super.init()
    }
    override func location(in view: UIView?) -> CGPoint { point }
    override var gestureRecognizers: [UIGestureRecognizer]? { nil }
}
