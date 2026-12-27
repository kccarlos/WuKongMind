import UIKit
import XCTest
@testable import WukongMind

/// The gold ring's rules: what it holds and does in each state, and where a tap ends and a pull begins.
final class RingGestureTests: XCTestCase {
    // MARK: What it holds, what a tap does

    /// Every row of the design's table, and the consent page before the first conversation.
    func testTheRingShowsWhatATapWillDo() {
        typealias Row = (name: String, input: RingFace.Input, consent: Bool, face: RingFace, tap: RingFace.Action)
        let rows: [Row] = [
            ("voice on, with a voice model", .init(voiceEnabled: true, hasVoiceProvider: true, minutesLeft: 12), true, .talk, .startVoice),
            ("no daily limit", .init(voiceEnabled: true, hasVoiceProvider: true), true, .talk, .startVoice),
            ("not agreed yet", .init(voiceEnabled: true, hasVoiceProvider: true), false, .talk, .askConsent),
            ("no voice model", .init(voiceEnabled: true, hasVoiceProvider: false), true, .chat, .openChat),
            ("a key, voice never used", .init(voiceEnabled: false, hasVoiceProvider: true), false, .chat, .openChat),
            ("voice off, microphone refused", .init(voiceEnabled: false, hasVoiceProvider: true, microphoneDenied: true, minutesLeft: 0), true, .chat, .openChat),
            ("microphone refused", .init(voiceEnabled: true, hasVoiceProvider: true, microphoneDenied: true), true, .blocked(.microphoneDenied), .explain(.microphoneDenied)),
            ("minutes used up", .init(voiceEnabled: true, hasVoiceProvider: true, minutesLeft: 0), true, .blocked(.dailyLimit), .explain(.dailyLimit)),
            // The limit is over tomorrow, the permission is not.
            ("both", .init(voiceEnabled: true, hasVoiceProvider: true, microphoneDenied: true, minutesLeft: 0), true, .blocked(.microphoneDenied), .explain(.microphoneDenied)),
        ]
        for row in rows {
            let face = RingFace.resolve(row.input)
            XCTAssertEqual(face, row.face, row.name)
            XCTAssertEqual(face.action(consentGranted: row.consent), row.tap, row.name)
        }
    }

    // MARK: Tap or pull

    private func outcome(
        _ moves: [CGSize], velocityY: CGFloat = 0, toBottomEdge: CGFloat = 100, pullsDown: Bool = false, chat: Bool = true
    ) -> RingPull.Outcome {
        var pull = RingPull(startToBottomEdge: toBottomEdge, pullsDown: pullsDown, chatAvailable: chat)
        for move in moves { pull.move(to: move) }
        return pull.release(velocityY: velocityY)
    }

    private func up(_ distance: CGFloat, across: CGFloat = 0) -> CGSize { CGSize(width: across, height: -distance) }

    func testWhereATapEndsAndAPullBegins() {
        XCTAssertEqual(outcome([]), .tap, "A finger that never moved, however long it stayed")
        XCTAssertEqual(outcome([up(9)]), .tap)
        XCTAssertEqual(outcome([up(0, across: 9)]), .tap)
        XCTAssertEqual(outcome([up(11)]), .nothing, "11 pt is a pull, too short to open")
        XCTAssertEqual(outcome([up(11), up(2)]), .nothing, "Going back does not make it a tap")
        XCTAssertEqual(outcome([up(43)]), .nothing)
        XCTAssertEqual(outcome([up(44)]), .openChat)
        XCTAssertEqual(outcome([up(60), up(43)]), .nothing, "Pulled back before the release")
    }

    func testAQuickPullOpensFromTwentyPoints() {
        XCTAssertEqual(outcome([up(20)], velocityY: -501), .openChat)
        XCTAssertEqual(outcome([up(20)], velocityY: -500), .nothing)
        XCTAssertEqual(outcome([up(19)], velocityY: -900), .nothing)
        XCTAssertEqual(outcome([up(30)], velocityY: 900), .nothing, "On its way back down")
    }

    func testOnlyUpwardsCountsAndTheDirectionStays() {
        XCTAssertEqual(outcome([up(0, across: 80)]), .nothing, "Sideways")
        XCTAssertEqual(outcome([up(30, across: 40)]), .nothing, "More sideways than up")
        XCTAssertEqual(outcome([up(-60)], velocityY: 900), .nothing, "Down")
        XCTAssertEqual(outcome([up(2, across: 12), up(90, across: 12)]), .nothing, "It began sideways")
        XCTAssertEqual(outcome([up(12, across: 2), up(50, across: 90)]), .openChat, "It began upwards")
    }

    /// The last 20 pt of the screen are iOS's way to the Home Screen. A tap works there all the same.
    func testAPullFromTheBottomEdgeIsLeftToIOS() {
        XCTAssertEqual(outcome([up(90)], velocityY: -900, toBottomEdge: 19), .nothing)
        XCTAssertEqual(outcome([up(90)], toBottomEdge: 20), .openChat)
        XCTAssertEqual(outcome([up(5)], toBottomEdge: 8), .tap)
    }

    func testTheBarOnTopIsPulledDown() {
        XCTAssertEqual(outcome([up(-44)], pullsDown: true), .openChat)
        XCTAssertEqual(outcome([up(-20)], velocityY: 501, pullsDown: true), .openChat)
        XCTAssertEqual(outcome([up(90)], velocityY: -900, pullsDown: true), .nothing)
    }

    func testANewTabHasNothingToPull() {
        var pull = RingPull(startToBottomEdge: 100, pullsDown: false, chatAvailable: false)
        pull.move(to: up(90))
        XCTAssertEqual(pull.distance, 0, "No drawer edge")
        XCTAssertEqual(pull.release(velocityY: 0), .nothing)
    }

    func testTheHapticPlaysOncePerPull() {
        var pull = RingPull(startToBottomEdge: 100, pullsDown: false)
        XCTAssertEqual([30, 43, 44, 60, 40, 70].map { pull.move(to: up($0)) }, [false, false, true, false, false, false])
    }

    func testTheDrawersEdgeFollowsTheFinger() {
        XCTAssertEqual(RingPull.edgeHeight(for: 0), 0)
        XCTAssertEqual(RingPull.edgeHeight(for: 44), 102)
        XCTAssertEqual(RingPull.edgeHeight(for: 120), 178)
        XCTAssertEqual(RingPull.edgeHeight(for: 220), 213, accuracy: 0.001)
    }

    private var upright: WindowPose { pose(402, 874, .portrait) }

    /// A finger that pulls, or only presses, while the screen turns does nothing any more.
    func testTurningTheScreenEndsTheTouch() {
        for turned in [pose(874, 402, .landscapeLeft), pose(402, 874, .portraitUpsideDown)] { endsTheTouch(turned) }
    }

    private func pose(_ width: CGFloat, _ height: CGFloat, _ orientation: UIInterfaceOrientation) -> WindowPose {
        var pose = WindowPose(of: nil)
        pose.size = CGSize(width: width, height: height)
        pose.orientation = orientation
        return pose
    }

    /// Also by a half turn, which keeps the window's size.
    private func endsTheTouch(_ turned: WindowPose) {
        let start = CGPoint(x: 350, y: 800), far = CGPoint(x: 350, y: 700)
        var pull = RingFinger(at: start, time: 0, pose: upright, pull: RingPull(startToBottomEdge: 74, pullsDown: false))
        XCTAssertTrue(pull.move(to: far, time: 0.2, pose: upright))
        XCTAssertFalse(pull.move(to: far, time: 0.4, pose: turned))
        XCTAssertEqual(pull.pull.distance, 0, "The drawer's edge goes")
        XCTAssertEqual(pull.lift(at: far, time: 0.6, pose: turned), .nothing)
        var back = RingFinger(at: start, time: 0, pose: upright, pull: RingPull(startToBottomEdge: 74, pullsDown: false))
        back.move(to: far, time: 0.2, pose: turned)
        XCTAssertEqual(back.lift(at: far, time: 0.4, pose: upright), .nothing, "Turned back meanwhile")
        var press = RingFinger(at: start, time: 0, pose: upright, pull: RingPull(startToBottomEdge: 74, pullsDown: false))
        XCTAssertEqual(press.lift(at: start, time: 0.5, pose: turned), .nothing)
    }

    /// The speed of the last tenth of a second counts, not of the whole way.
    func testTheFingersSpeedAtTheEnd() {
        func outcome(_ points: [(time: Double, up: CGFloat)]) -> RingPull.Outcome {
            var finger = RingFinger(at: CGPoint(x: 50, y: 700), time: 0, pose: upright, pull: RingPull(startToBottomEdge: 100, pullsDown: false))
            for point in points.dropLast() { finger.move(to: CGPoint(x: 50, y: 700 - point.up), time: point.time, pose: upright) }
            return finger.lift(at: CGPoint(x: 50, y: 700 - points[points.count - 1].up), time: points[points.count - 1].time, pose: upright)
        }
        XCTAssertEqual(outcome([(0.02, 12), (0.04, 30)]), .openChat, "750 pt/s")
        XCTAssertEqual(outcome([(0.05, 15), (0.1, 30)]), .nothing, "300 pt/s")
        XCTAssertEqual(outcome([(0.02, 12), (0.04, 30), (0.5, 30)]), .nothing, "It rested before it left")
        XCTAssertEqual(outcome([(1, 0)]), .tap, "A long press is a tap")
    }
}

/// The ring with the app behind it.
@MainActor
final class RingTapTests: XCTestCase {
    private var store: PersistentStore!

    private func makeApp(key: String? = "voice-key", voice: Bool = true, consent: Bool = true) -> AppModel {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        store = PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        let app = AppModel(store: store)
        app.allowAllAIProviders()
        app.browser.onPageContextChanged = nil
        var gemini = app.settings.configuration(for: .gemini)
        gemini.apiKey = key ?? ""
        app.settings.setConfiguration(gemini, for: .gemini)
        app.settings.voiceEnabled = voice
        if !consent { app.revokeVoiceConsent(.aiStudio) }
        app.voice.useScriptedSession = true
        app.voice.microphoneDenied = { false }
        app.voice.secondsUsedToday = { 0 }
        addTeardownBlock { @MainActor in app.voice.end() }
        return app
    }

    /// Taps, and says whether the chat was opened.
    private func tap(_ app: AppModel) -> Bool {
        var opened = false
        app.tapRing { opened = true }
        return opened
    }

    /// `start()` turns voice on by itself. A key alone must not make the ring do that.
    func testAKeyAloneKeepsTheEmptyRingAndTheChat() {
        let app = makeApp(voice: false)
        XCTAssertNotNil(app.voiceProvider)
        XCTAssertEqual(app.ringFace, .chat)
        XCTAssertTrue(tap(app))
        XCTAssertFalse(app.settings.voiceEnabled)
        XCTAssertFalse(app.voice.isActive)
        XCTAssertNil(app.voice.startFailure)
    }

    func testVoiceOnWithoutAModelOpensTheChat() {
        let app = makeApp(key: nil)
        XCTAssertEqual(app.ringFace, .chat)
        XCTAssertTrue(tap(app))
        XCTAssertNil(app.voice.startFailure)
    }

    func testATapTalks() {
        let app = makeApp()
        XCTAssertEqual(app.ringFace, .talk)
        XCTAssertFalse(tap(app))
        XCTAssertTrue(app.voice.isActive)
    }

    func testDontAllowMakesTheRingEmpty() {
        let app = makeApp(consent: false)
        XCTAssertEqual(app.ringFace, .talk)
        XCTAssertFalse(tap(app))
        XCTAssertEqual(app.voice.consentProvider, .aiStudio)
        XCTAssertFalse(app.voice.isActive)
        app.voice.declineConsent()
        XCTAssertFalse(app.settings.voiceEnabled)
        XCTAssertEqual(app.ringFace, .chat)
        XCTAssertTrue(tap(app))

        app.flushPendingSaves()
        let restarted = AppModel(store: store)
        XCTAssertFalse(restarted.settings.voiceEnabled, "Don't Allow is kept")
        XCTAssertEqual(restarted.ringFace, .chat)
    }

    func testARefusedMicrophoneSaysWhyWithTwoWaysOut() {
        let app = makeApp()
        app.voice.microphoneDenied = { true }
        app.voice.readRingFacts()
        XCTAssertEqual(app.ringFace, .blocked(.microphoneDenied))
        XCTAssertFalse(tap(app))
        XCTAssertFalse(app.voice.isActive)
        XCTAssertTrue(app.voice.showsLine)
        XCTAssertEqual(app.voice.notice?.text, VoiceSession.Failure.microphoneDenied.message)
        XCTAssertEqual(app.voice.notice?.otherAction, .openSettings)
        XCTAssertEqual(app.voice.notice?.action, .typeInstead)
    }

    /// The first "Don't Allow" in the system's own question, in the middle of a start.
    func testRefusingTheSystemsQuestionOffersIOSSettings() async throws {
        let app = makeApp()
        app.voice.scriptedAudio = { RefusedVoiceAudio() }
        app.voice.noticeStay = .seconds(60)
        XCTAssertFalse(tap(app))
        for _ in 0..<500 where app.voice.isActive { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(app.voice.session?.state, .failed(.microphoneDenied))
        XCTAssertEqual(app.voice.notice?.otherAction, .openSettings)
        XCTAssertEqual(app.voice.notice?.action, .typeInstead)
    }

    /// The ring is drawn on every frame of the morph, so today's minutes are kept and read again only at these moments.
    func testTodaysMinutesAreReadAgainWhenTheyCanChange() async throws {
        let app = makeApp()
        app.settings.voice.dailyLimitMinutes = 30
        var used = 0.0, reads = 0
        app.voice.secondsUsedToday = { reads += 1; return used }
        app.voice.readRingFacts()
        reads = 0
        for _ in 0..<100 { XCTAssertEqual(app.ringFace, .talk) }
        XCTAssertEqual(reads, 0)

        used = 30 * 60
        app.handleScenePhase(.active)
        XCTAssertEqual(app.ringFace, .blocked(.dailyLimit), "The app came forward")
        app.settings.voice.dailyLimitMinutes = 60
        XCTAssertEqual(app.ringFace, .talk, "The limit was changed")

        XCTAssertFalse(tap(app))
        used = 60 * 60
        app.voice.end()
        XCTAssertEqual(app.ringFace, .blocked(.dailyLimit), "A session ended")

        used = 0
        NotificationCenter.default.post(name: .NSCalendarDayChanged, object: nil)
        for _ in 0..<500 where app.ringFace != .talk { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(app.ringFace, .talk, "A new day")
    }

    func testTheUsedUpMinutesSayWhyWithTwoWaysOut() {
        let app = makeApp()
        app.settings.voice.dailyLimitMinutes = 30
        app.voice.secondsUsedToday = { 30 * 60 - 1 }
        app.voice.readRingFacts()
        XCTAssertEqual(app.ringFace, .talk, "One second is left")
        app.voice.secondsUsedToday = { 30 * 60 }
        app.voice.readRingFacts()
        XCTAssertEqual(app.ringFace, .blocked(.dailyLimit))
        XCTAssertFalse(tap(app))
        XCTAssertFalse(app.voice.isActive)
        XCTAssertEqual(app.voice.notice?.text, VoiceSession.Failure.dailyLimit(minutes: 30).message)
        XCTAssertEqual(app.voice.notice?.otherAction, .changeLimit)
        XCTAssertEqual(app.voice.notice?.action, .typeInstead)
        app.settings.voice.dailyLimitMinutes = 0
        XCTAssertEqual(app.ringFace, .talk, "No limit")
    }

    // MARK: The tip after an update

    private func tipDefaults() -> UserDefaults {
        let name = "ring-tip-\(UUID().uuidString)"
        addTeardownBlock { UserDefaults().removePersistentDomain(forName: name) }
        return UserDefaults(suiteName: name)!
    }

    func testTheTipComesOnceAfterAnUpdate() {
        let defaults = tipDefaults()
        let first = PresentationRouter()
        first.prepareRingTip(isUpdate: true, in: defaults)
        XCTAssertTrue(first.ringTipPending)
        // It waits for voice: a launch that never showed it does not use it up.
        let second = PresentationRouter()
        second.prepareRingTip(isUpdate: true, in: defaults)
        XCTAssertTrue(second.ringTipPending)
        second.ringTipShown(in: defaults)
        XCTAssertTrue(second.ringTipPending, "It stays while it is read")
        let third = PresentationRouter()
        third.prepareRingTip(isUpdate: true, in: defaults)
        XCTAssertFalse(third.ringTipPending)
    }

    func testSomeoneNewNeverSeesTheTip() {
        let defaults = tipDefaults()
        let first = PresentationRouter()
        first.prepareRingTip(isUpdate: false, in: defaults)
        XCTAssertFalse(first.ringTipPending)
        // The walkthrough is done at the next launch.
        let second = PresentationRouter()
        second.prepareRingTip(isUpdate: true, in: defaults)
        XCTAssertFalse(second.ringTipPending)
    }

    func testUsingTheRingClosesTheTip() {
        let app = makeApp()
        app.router.prepareRingTip(isUpdate: true, in: tipDefaults())
        XCTAssertTrue(app.router.ringTipPending)
        _ = tap(app)
        XCTAssertFalse(app.router.ringTipPending)
    }
}

private final class RefusedVoiceAudio: VoiceAudioIO {
    var isPlaying: Bool { false }
    var headphonesConnected: Bool { false }
    func start(frame: @escaping @MainActor (Data) -> Void, gate: @escaping @MainActor (Bool) -> Void) async throws {
        throw VoiceAudioEngine.Failure.microphoneDenied
    }
    func stop() {}
    func play(_ pcm: Data) {}
    func flushPlayback() {}
}
