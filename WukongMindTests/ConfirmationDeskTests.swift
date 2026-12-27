import Combine
import WebKit
import XCTest
@testable import WukongMind

/// The app's side of a yes: every one of them, tapped or spoken, waits five seconds, and holding back wins until then.
/// The rules themselves: `SpokenConfirmationTests`.
@MainActor
final class ConfirmationDeskTests: XCTestCase {
    private let gate = AgentConfirmationGate()
    private let clock = ManualVoiceClock()
    private let facts = ConfirmationFacts(site: "a.example", target: "Ann", text: "Hello")
    private var page: ConfirmationFacts?
    private var told: [String] = []
    private var soundLog: [String] = []
    private var canHear = false
    private var hasVoice = false
    private var desk: ConfirmationDesk!
    private var answers: [String] = []

    override func setUp() async throws {
        page = facts
        gate.sleep = { _ in }
        gate.onAnswer = { [unowned self] _, _, answer in answers.append(answer) }
        desk = ConfirmationDesk(
            gate: gate,
            house: .init(
                hear: { [unowned self] _ in canHear },
                canSlide: { [unowned self] in hasVoice },
                silencePages: { [unowned self] in soundLog.append("off"); return true },
                restorePages: { [unowned self] in soundLog.append("on") },
                read: { [unowned self] _ in soundLog.append("read"); return true },
                tell: { [unowned self] in told.append($0) }
            ),
            clock: clock, runsLoop: false
        )
    }

    // MARK: Helpers

    private func until(_ what: String, _ condition: () -> Bool, line: UInt = #line) async {
        for _ in 0..<10_000 where !condition() { await Task.yield() }
        XCTAssertTrue(condition(), what, line: line)
    }

    /// Time goes on in the runner's own steps.
    private func pass(_ seconds: Double) {
        for _ in 0..<Int((seconds * 10).rounded()) {
            clock.now += 0.1
            desk.run?.handle(.tick)
        }
    }

    private func askToAct() async throws -> (id: UUID, answer: Task<AgentAnswer, Error>) {
        let answer = Task { try await gate.askToAct(tool: "click", action: .send, facts: facts, pageURL: "https://a.example/1", reread: { [unowned self] in page }) }
        await until("asked") { !gate.pending.isEmpty }
        let id = try XCTUnwrap(gate.current?.id)
        gate.cardShown(id)
        await until("takes taps") { gate.takesTaps == id }
        return (id, answer)
    }

    private func askCrossSite() async throws -> (id: UUID, answer: Task<AgentAnswer, Error>) {
        let answer = Task { try await gate.askCrossSite(tool: "http_request", receiver: "b.example", pageURL: "https://a.example/1", detail: "POST", offersGrant: true) }
        await until("asked") { !gate.pending.isEmpty }
        let id = try XCTUnwrap(gate.current?.id)
        gate.cardShown(id)
        await until("takes taps") { gate.takesTaps == id }
        return (id, answer)
    }

    private var isInHold: Bool { if case .holding? = desk.run?.phase { true } else { false } }

    // MARK: A tap

    func testATappedYesWaitsFiveSecondsAndIsGivenOnce() async throws {
        let (id, answer) = try await askToAct()
        gate.tap(id, .once)
        gate.tap(id, .once)
        await until("holding") { isInHold }
        pass(4.8)
        XCTAssertEqual(gate.pending.count, 1, "answered before the five seconds were over")
        pass(0.4)
        let given = try await answer.value
        XCTAssertEqual(given, .once)
        XCTAssertEqual(answers, ["allowed"])
        XCTAssertTrue(told.isEmpty)
    }

    func testHoldingBackWinsUntilTheEnd() async throws {
        let (id, answer) = try await askToAct()
        gate.tap(id, .once)
        await until("holding") { isInHold }
        pass(4.9)
        desk.holdBack()
        pass(2)
        let given = try await answer.value
        XCTAssertEqual(given, .deny)
        XCTAssertEqual(answers, ["declined"])
        XCTAssertEqual(told.count, 1)
    }

    func testForThisTaskIsKeptThroughTheHoldAndCannotBeSwappedIn() async throws {
        let (id, answer) = try await askCrossSite()
        gate.tap(id, .once)
        gate.tap(id, .task)
        await until("holding") { isInHold }
        pass(5.2)
        let first = try await answer.value
        XCTAssertEqual(first, .once, "a second tap changed what the first one agreed to")

        let (next, second) = try await askCrossSite()
        gate.tap(next, .task)
        await until("holding") { isInHold }
        pass(5.2)
        let grant = try await second.value
        XCTAssertEqual(grant, .task)
    }

    func testANoIsNeverHeld() async throws {
        let (id, answer) = try await askToAct()
        gate.tap(id, .deny)
        let given = try await answer.value
        XCTAssertEqual(given, .deny)
        XCTAssertTrue(told.isEmpty)
    }

    // MARK: The page

    func testAChangedTextIsNotSent() async throws {
        let (id, answer) = try await askToAct()
        gate.tap(id, .once)
        await until("holding") { isInHold }
        page?.text = "Hello!"
        pass(5.2)
        let given = try await answer.value
        XCTAssertEqual(given, .deny)
        XCTAssertEqual(told.count, 1)
    }

    func testAnotherPageEndsTheCountdown() async throws {
        let (id, answer) = try await askToAct()
        gate.tap(id, .once)
        await until("holding") { isInHold }
        gate.pageChanged(to: URL(string: "https://a.example/2"))
        XCTAssertFalse(desk.isHolding)
        pass(6)
        let result = await answer.result
        XCTAssertThrowsError(try result.get())
        XCTAssertEqual(answers, ["page changed"])
    }

    func testStopEndsTheCountdown() async throws {
        let (id, answer) = try await askToAct()
        gate.tap(id, .once)
        await until("holding") { isInHold }
        gate.cancelAll()
        XCTAssertFalse(desk.isHolding)
        pass(6)
        let result = await answer.result
        XCTAssertThrowsError(try result.get())
        XCTAssertEqual(answers, ["stopped"])
    }

    // MARK: Leaving

    func testLeavingTheAppStopsTheCountdownAndKeepsTheRequest() async throws {
        let (id, answer) = try await askToAct()
        gate.tap(id, .once)
        await until("holding") { isInHold }
        pass(4.9)
        desk.left()
        gate.tap(id, .once)
        pass(10)
        XCTAssertEqual(gate.pending.count, 1)
        XCTAssertFalse(desk.isHolding)

        desk.returned()
        gate.tap(id, .once)
        await until("holding again") { isInHold }
        pass(5.2)
        let given = try await answer.value
        XCTAssertEqual(given, .once)
    }

    func testAPhoneCallStopsTheCountdown() async throws {
        let (id, answer) = try await askToAct()
        gate.tap(id, .once)
        await until("holding") { isInHold }
        desk.interrupted()
        pass(10)
        XCTAssertEqual(gate.pending.count, 1)
        gate.cancelAll()
        _ = await answer.result
    }

    /// Without the card and without the slide nothing on screen could hold back.
    func testACardPutAwayKeepsCountingOnlyWhileVoiceCanHoldBack() async throws {
        let (id, answer) = try await askToAct()
        gate.tap(id, .once)
        await until("holding") { isInHold }
        gate.onCardPushedDown?(id)
        XCTAssertFalse(desk.isHolding)
        pass(10)
        XCTAssertEqual(gate.pending.count, 1)

        hasVoice = true
        gate.tap(id, .once)
        await until("holding again") { isInHold }
        gate.onCardPushedDown?(id)
        XCTAssertTrue(desk.isHolding)
        desk.holdBack()
        let given = try await answer.value
        XCTAssertEqual(given, .deny)
    }

    // MARK: The pages' sound

    /// WebKit's own switch leaves the system's voice alone, and a page can start to speak again at any time.
    func testThePagesSystemVoiceIsStoppedAgainAndAgainUntilTheAnswer() async throws {
        let page = WKWebView(frame: CGRect(x: 0, y: 0, width: 300, height: 300))
        let window = UIWindow(frame: page.frame)
        window.addSubview(page)
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        let loaded = expectation(description: "loaded")
        let watch = page.publisher(for: \.title).filter { $0 == "ready" }.first().sink { _ in loaded.fulfill() }
        page.loadHTMLString("<title>ready</title>", baseURL: URL(string: "https://a.example"))
        await fulfillment(of: [loaded], timeout: 30)
        watch.cancel()
        func js(_ code: String) async -> Double { (try? await page.callAsyncJavaScript(code, contentWorld: .defaultClient)) as? Double ?? -1 }
        // Counts instead of speaking: a test machine may have no voice.
        _ = await js("window.stops = 0; Object.defineProperty(window, 'speechSynthesis', { value: { cancel() { stops += 1 } } }); return 0")

        let hush = PageHush()
        let silent = await hush.begin([page])
        XCTAssertTrue(silent)
        // Whatever it says next is stopped too.
        let stops = await js("const end = Date.now() + 10000; while (stops < 4 && Date.now() < end) await new Promise(r => setTimeout(r, 20)); return stops")
        XCTAssertGreaterThanOrEqual(stops, 4)
        await hush.end()
        let more = await js("const from = stops; await new Promise(r => setTimeout(r, 1000)); return stops - from")
        XCTAssertLessThanOrEqual(more, 1, "The page is still stopped after the answer.")
    }

    // MARK: A spoken answer

    func testTheTicketIsReadOutOnlyWhenVoiceCanHear() async throws {
        let (_, quiet) = try await askToAct()
        XCTAssertEqual(desk.run?.phase, .waiting)
        XCTAssertTrue(soundLog.isEmpty)
        gate.cancelAll()
        _ = await quiet.result

        canHear = true
        let (_, answer) = try await askToAct()
        await until("read out") { soundLog == ["off", "read"] }
        gate.cancelAll()
        _ = await answer.result
        await until("sound back") { soundLog == ["off", "read", "on"] }
    }

    func testTheWordsAgreeAfterTheReading() async throws {
        canHear = true
        let (_, answer) = try await askToAct()
        await until("read out") { if case .echoTail? = desk.run?.phase { true } else { false } }
        pass(0.6)
        desk.run?.handle(.speechBegan)
        pass(0.5)
        desk.run?.handle(.heard("Confirm send."))
        desk.run?.handle(.speechEnded)
        pass(1)
        await until("holding") { isInHold }
        pass(5.2)
        let given = try await answer.value
        XCTAssertEqual(given, .once)
    }

    /// What another site would get is a summary of the call: no word agrees to it.
    func testDataForAnotherSiteIsAnsweredByATapOnly() async throws {
        canHear = true
        let (_, answer) = try await askCrossSite()
        XCTAssertEqual(desk.run?.phase, .waiting)
        XCTAssertEqual(desk.run?.note, .byHandOnly)
        XCTAssertTrue(soundLog.isEmpty)
        gate.cancelAll()
        _ = await answer.result
    }

    // MARK: The app

    private func makeApp() throws -> AppModel {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        return AppModel(store: PersistentStore(fileURL: folder.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()))
    }

    func testEveryTabHoldsAYesAlsoTheFirst() throws {
        let app = try makeApp()
        app.tabs.openTab(inFront: false)
        XCTAssertGreaterThan(app.tabs.tabs.count, 1)
        for tab in app.tabs.tabs {
            XCTAssertNotNil(tab.confirmations.desk)
            XCTAssertNotNil(tab.confirmations.onConfirmTapped)
        }
    }

    /// The corrected sentence may have been the yes: the countdown is void, and the request waits for a new answer.
    func testACorrectionOnScreenStopsTheCountdown() async throws {
        let app = try makeApp(), gate = app.agentConfirmations
        gate.sleep = { _ in }
        app.browserAgent.appendVoiceTurn(.voiceUser, text: "Confirm send")
        let spoken = try XCTUnwrap(app.browserAgent.spokenMessageID)
        let answer = Task { try await gate.askCrossSite(tool: "http_request", receiver: "b.example", pageURL: "https://a.example/1", detail: "POST", offersGrant: false) }
        await until("asked") { !gate.pending.isEmpty }
        let id = try XCTUnwrap(gate.current?.id)
        gate.cardShown(id)
        await until("takes taps") { gate.takesTaps == id }
        gate.tap(id, .once)
        XCTAssertTrue(app.isHoldingAnswer)
        _ = app.correctSpoken(spoken, to: "Wait")
        XCTAssertFalse(app.isHoldingAnswer)
        gate.cancelAll()
        let result = await answer.result
        XCTAssertThrowsError(try result.get())
    }

    func testASlideToTheLeftHoldsBackAndNeverEndsVoiceThen() async throws {
        var slide = VoiceSlide()
        slide.moved(x: -20, y: 0)
        slide.moved(x: -200, y: 0)
        let app = try makeApp()
        app.voice.slid(slide)
        XCTAssertFalse(app.voice.live.slideHoldsBack)
        app.voice.live.slide = nil

        let gate = app.agentConfirmations
        gate.sleep = { _ in }
        let answer = Task { try await gate.askCrossSite(tool: "http_request", receiver: "b.example", pageURL: "https://a.example/1", detail: "POST", offersGrant: false) }
        await until("asked") { !gate.pending.isEmpty }
        let id = try XCTUnwrap(gate.current?.id)
        gate.cardShown(id)
        await until("takes taps") { gate.takesTaps == id }
        gate.tap(id, .once)
        XCTAssertTrue(app.isHoldingAnswer)
        app.voice.slid(slide)
        XCTAssertTrue(app.voice.live.slideHoldsBack)
        app.voice.finishSlide()
        let given = try await answer.value
        XCTAssertEqual(given, .deny)
        XCTAssertFalse(app.isHoldingAnswer)
    }
}
