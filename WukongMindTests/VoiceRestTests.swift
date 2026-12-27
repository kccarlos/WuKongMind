import XCTest
@testable import WukongMind

/// Rest after a quiet moment, and the screen that stays on while someone talks (Voice/VoiceRest.swift).
@MainActor
final class VoiceRestTests: XCTestCase {
    private let quietAt = Date(timeIntervalSince1970: 1_800_000_000)

    private func quietRest(used: TimeInterval = 0) -> VoiceRest {
        VoiceRest(.init(handle: "h-1", endedAt: quietAt, endpoint: .aiStudio, apiKey: "test-key"), usedToday: used)
    }

    /// One tap goes on, except with 2 minutes or less left today: then the first tap asks.
    func testATapGoesOnAndAsksFirstWhenTodaysMinutesAreNearlyUsedUp() {
        let rows: [(used: TimeInterval, asks: Int?)] = [
            (0, nil), (1_679, nil), (1_680, 2), (1_739, 2), (1_740, 1), (1_799, 1), (1_800, nil)
        ]
        for row in rows {
            var rest = quietRest(used: row.used)
            XCTAssertEqual(rest.tap(at: quietAt, dailyLimit: 1_800), row.asks == nil, "\(row.used) s used")
            XCTAssertEqual(rest.question?.minutesLeft, row.asks, "\(row.used) s used")
        }
        var unlimited = quietRest(used: 1_800)
        XCTAssertTrue(unlimited.tap(at: quietAt, dailyLimit: nil))
    }

    func testTheSecondHalfOfADoubleTapIsNoAnswer() {
        var rest = quietRest()
        XCTAssertFalse(rest.tap(at: quietAt, dailyLimit: 60))
        XCTAssertFalse(rest.tap(at: quietAt + 0.3, dailyLimit: 60))
        XCTAssertTrue(rest.tap(at: quietAt + 0.5, dailyLimit: 60))
    }

    func testRestIsOverWhenItsHandleIs() {
        let rest = quietRest()
        let end = quietAt + VoiceSession.Resumption.window
        XCTAssertFalse(rest.isOver(at: end - 1))
        XCTAssertTrue(rest.isOver(at: end))
        XCTAssertFalse(rest.resumption.usable(by: .init(endpoint: .aiStudio, apiKey: "test-key"), at: end))
    }

    /// Every way a session stops gives the screen setting back, once.
    func testTheScreenStaysOnOnlyWhileSomeoneTalks() {
        let stops: [VoiceSession.State] = [
            .ended(.user), .ended(.idle), .ended(.model), .ended(.sessionLimit), .ended(.dailyLimit),
            .failed(.connectionLost), .failed(.microphone)
        ]
        for stop in stops {
            var calls: [Bool] = []
            let screen = VoiceScreenAwake { calls.append($0) }
            screen.follow(.idle)
            screen.follow(.connecting)
            XCTAssertEqual(calls, [], "Not before someone can talk")
            for state in [VoiceSession.State.listening, .thinking, .speaking, .reconnecting, .listening] { screen.follow(state) }
            XCTAssertEqual(calls, [true])
            screen.follow(stop)
            screen.follow(stop)
            XCTAssertEqual(calls, [true, false], "\(stop)")
            // Muted until the connection closed, a phone left on the table locks.
            screen.follow(.listening)
            screen.follow(.listening, isParked: true)
            XCTAssertEqual(calls, [true, false, true, false])
        }
    }

    // MARK: In the controller

    private var screenCalls: [Bool] = []
    private let clock = ManualVoiceClock()
    /// The controller holds it weakly.
    private var app: AppModel?

    override func tearDown() async throws { app = nil }

    /// A controller on the scripted session, with this test's clock and screen.
    private func makeVoice(dailyLimitMinutes: Int = 30) -> VoiceController {
        let app = AppModel(store: PersistentStore(
            fileURL: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true).appendingPathComponent("state.json")
        ))
        self.app = app
        // No saved voice minutes: each run starts with none used.
        app.suppressesPersistence = true
        app.allowAllAIProviders()
        var gemini = app.settings.configuration(for: .gemini)
        gemini.apiKey = "test-key"
        app.settings.setConfiguration(gemini, for: .gemini)
        app.settings.voice.dailyLimitMinutes = dailyLimitMinutes
        let voice = VoiceController(app: app, screen: VoiceScreenAwake { [unowned self] in screenCalls.append($0) }, clock: clock)
        voice.useScriptedSession = true
        app.voice = voice
        return voice
    }

    private func waitUntil(_ what: String, _ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(30)
        while !condition() {
            guard ContinuousClock.now < deadline else { return XCTFail("Never: \(what)") }
            try await Task.sleep(for: .milliseconds(10))
        }
    }

    /// Starts, hears the greeting out, and lets it go quiet.
    private func talkUntilQuiet(_ voice: VoiceController) async throws {
        voice.start()
        let session = try XCTUnwrap(voice.session)
        try await waitUntil("the greeting") { session.debugTurnCount == 1 }
        XCTAssertEqual(screenCalls, [true])
        clock.holdsSleeps = true
        clock.advance(VoiceSettings.defaultIdleTimeout + 1)
        session.tick()
        XCTAssertEqual(session.state, .ended(.idle))
        XCTAssertEqual(screenCalls, [true, false])
    }

    func testAQuietConversationRestsAndOneTapGoesOnWithIt() async throws {
        let voice = makeVoice()
        try await talkUntilQuiet(voice)
        XCTAssertNotNil(voice.rest)

        clock.advance(60)
        voice.start()
        XCTAssertNil(voice.rest)
        let session = try XCTUnwrap(voice.session)
        try await waitUntil("the greeting of a resumed conversation") { session.lastModelText.hasPrefix("Where were we") }
        XCTAssertEqual(screenCalls, [true, false, true])

        // The person's own end leaves nothing to go on with.
        voice.end()
        XCTAssertNil(voice.rest)
        XCTAssertEqual(screenCalls, [true, false, true, false])
    }

    func testWithFewMinutesLeftTheFirstTapOnlyAsks() async throws {
        let voice = makeVoice(dailyLimitMinutes: 1)
        try await talkUntilQuiet(voice)
        voice.start()
        XCTAssertFalse(voice.isActive, "Nothing is sent before the answer")
        XCTAssertEqual(voice.rest?.question?.minutesLeft, 1)

        clock.advance(1)
        voice.start()
        XCTAssertTrue(voice.isActive)
        XCTAssertNil(voice.rest)
        voice.end()
    }

    func testRestGoesAwayWithItsHandle() async throws {
        let voice = makeVoice()
        try await talkUntilQuiet(voice)
        try await waitUntil("the timer of the rest") { clock.sleeps.contains(VoiceSession.Resumption.window) }
        XCTAssertNotNil(voice.rest)
        clock.holdsSleeps = false
        try await waitUntil("the end of the rest") { voice.rest == nil }
    }

    /// The line covers the page's text, so it goes; the conversation rests on, and the ring goes on with it.
    func testTheLineGoesAfterTenSecondsAndTheConversationRestsOn() async throws {
        let voice = makeVoice()
        try await talkUntilQuiet(voice)
        XCTAssertEqual(voice.notice?.action, .goOn)
        try await waitUntil("the timer of the line") { clock.sleeps.contains(10) }
        clock.holdsSleepsFrom = 11
        try await waitUntil("the end of the line") { !voice.showsLine }
        XCTAssertTrue(voice.isResting)

        voice.start()
        let session = try XCTUnwrap(voice.session)
        try await waitUntil("the greeting of a resumed conversation") { session.lastModelText.hasPrefix("Where were we") }
        XCTAssertFalse(voice.isResting)
        voice.end()
    }

    func testAnUnansweredQuestionGoesAfterTenSecondsAndTheNextTapAsksAgain() async throws {
        let voice = makeVoice(dailyLimitMinutes: 1)
        try await talkUntilQuiet(voice)
        clock.holdsSleepsFrom = 11
        try await waitUntil("the end of the line") { !voice.showsLine }
        clock.holdsSleepsFrom = 0
        for _ in 0..<2 {
            voice.start()
            XCTAssertEqual(voice.notice?.symbol, "clock")
            let asked = clock.sleeps.count
            try await waitUntil("the timer of the question") { clock.sleeps.count > asked }
            clock.holdsSleepsFrom = 11
            try await waitUntil("the end of the question") { !voice.showsLine }
            clock.holdsSleepsFrom = 0
            XCTAssertNil(voice.rest?.question)
            clock.advance(1)
        }
        XCTAssertTrue(voice.isResting)
        XCTAssertFalse(voice.isActive)
    }

    /// Nothing is drawn for a conversation that rests: no breath, and nobody on the bar.
    func testNothingBreathesOrStandsWhileItRests() async throws {
        let voice = makeVoice()
        try await talkUntilQuiet(voice)
        XCTAssertTrue(voice.isResting)
        XCTAssertEqual(voice.mood.voice, .off)
        XCTAssertFalse(voice.mood.pulse.isMoving)
        XCTAssertEqual(voice.mood.pulse.look, .resting)
        XCTAssertEqual(app?.voiceBandState(voice.live.session).isOn, false)
    }

    /// The model still knows the chat, so after New conversation the tap starts a new one.
    func testAChatStartedAnewIsNotGoneOnWith() async throws {
        let voice = makeVoice()
        try await talkUntilQuiet(voice)
        app?.browserAgent.resetConversation()
        voice.start()
        let session = try XCTUnwrap(voice.session)
        try await waitUntil("a greeting") { !session.lastModelText.isEmpty }
        XCTAssertTrue(session.lastModelText.hasPrefix("Hi"), session.lastModelText)
        voice.end()
    }

    /// Voice turned off or no longer allowed: nothing of the conversation is left, also when it is turned on again.
    func testVoiceOffOrConsentWithdrawnForgetsTheRest() async throws {
        let ways: [(name: String, off: (AppModel) -> Void, on: (AppModel) -> Void)] = [
            ("off", { $0.settings.voiceEnabled = false }, { $0.settings.voiceEnabled = true }),
            ("consent", { $0.revokeVoiceConsent(.aiStudio) }, { $0.grantVoiceConsent(.aiStudio) })
        ]
        for way in ways {
            screenCalls = []
            clock.holdsSleeps = false
            let voice = makeVoice()
            let app = try XCTUnwrap(app)
            try await talkUntilQuiet(voice)
            XCTAssertTrue(voice.isResting, way.name)
            way.off(app)
            XCTAssertNil(voice.rest, way.name)
            XCTAssertFalse(voice.showsLine, way.name)
            way.on(app)
            voice.start()
            let session = try XCTUnwrap(voice.session, way.name)
            try await waitUntil("a greeting") { !session.lastModelText.isEmpty }
            XCTAssertTrue(session.lastModelText.hasPrefix("Hi"), "\(way.name): \(session.lastModelText)")
            voice.end()
        }
    }
}
