import SwiftUI
import UIKit
import XCTest
@testable import WukongMind

/// The card of a waiting request over the page (docs/wukongmind/design-unified.md, "The card over the page"): when it comes up, how high it
/// is, what a tap on it counts for, and what makes a request void. The real drawer and gestures: `ApprovalCardUITests`.
@MainActor
final class ApprovalCardTests: XCTestCase {
    // MARK: Fixtures

    /// A clock that moves only when a test says so.
    @MainActor
    private final class Clock {
        private(set) var now = ContinuousClock.now
        private var sleepers: [(until: ContinuousClock.Instant, wake: CheckedContinuation<Void, Never>)] = []

        func sleep(_ duration: Duration) async throws {
            let until = now + duration
            await withCheckedContinuation { sleepers.append((until, $0)) }
            try Task.checkCancellation()
        }

        /// Moves on once `expected` waits are under way, lets the ones that are over go on, and returns once `done`.
        func advance(_ duration: Duration, waits expected: Int, until done: () -> Bool = { true }) async {
            for _ in 0..<10_000 where sleepers.count < expected { await Task.yield() }
            XCTAssertGreaterThanOrEqual(sleepers.count, expected, "nothing waits on the clock")
            now += duration
            let due = sleepers.filter { $0.until <= now }
            sleepers.removeAll { $0.until <= now }
            due.forEach { $0.wake.resume() }
            for _ in 0..<10_000 where !done() { await Task.yield() }
            XCTAssertTrue(done(), "the wait is over and nothing came of it")
        }

        func finish() {
            sleepers.forEach { $0.wake.resume() }
            sleepers = []
        }
    }

    private static let page = "https://news.example.org/story"

    private func ask(_ gate: AgentConfirmationGate, on page: String = ApprovalCardTests.page, detail: String? = "POST https://tripnotes.example/save") -> Task<AgentAnswer, Error> {
        Task { try await gate.askCrossSite(tool: "http_request", receiver: "tripnotes.example", pageURL: page, detail: detail, offersGrant: true) }
    }

    private func wait(for count: Int, in gate: AgentConfirmationGate) async {
        for _ in 0..<10_000 where gate.pending.count != count { await Task.yield() }
        XCTAssertEqual(gate.pending.count, count)
    }

    // MARK: One request, one answer

    func testATapCountsOnlyAfterTheGuardForTheCardOnScreenAndOnce() async throws {
        let gate = AgentConfirmationGate(), clock = Clock()
        gate.sleep = { try await clock.sleep($0) }
        defer { clock.finish() }
        var answers: [String] = []
        gate.onAnswer = { _, _, answer in answers.append(answer) }
        let first = ask(gate)
        await wait(for: 1, in: gate)
        let second = Task { try await gate.askToContinue(tool: "run_js", kind: .password) }
        await wait(for: 2, in: gate)
        let one = try XCTUnwrap(gate.current), two = gate.pending[1]
        XCTAssertEqual(one.sendsTo, "tripnotes.example", "the oldest comes first")
        XCTAssertEqual(gate.waitingBehind, 1)

        gate.cardShown(one.id)
        await clock.advance(.milliseconds(499), waits: 1)
        gate.tap(one.id, .once)
        XCTAssertEqual(answers, [], "a tap in the first half second does nothing")
        await clock.advance(.milliseconds(1), waits: 1) { gate.takesTaps == one.id }
        gate.tap(two.id, .once)
        XCTAssertEqual(answers, [], "a tap for a request that is not on screen does nothing")
        gate.tap(one.id, .once)
        gate.tap(one.id, .deny)
        gate.resolve(one.id, answer: .deny)
        XCTAssertEqual(answers, ["allowed"], "the first answer counts, whoever gives the next one")
        let answer = try await first.value
        XCTAssertEqual(answer, .once)

        XCTAssertEqual(gate.current?.id, two.id)
        XCTAssertEqual(gate.waitingBehind, 0)
        gate.tap(two.id, .once)
        XCTAssertEqual(answers.count, 1, "the second tap of a double tap does not answer the next card")
        gate.cardShown(two.id)
        await clock.advance(.milliseconds(500), waits: 1) { gate.takesTaps == two.id }
        gate.tap(two.id, .once)
        XCTAssertEqual(answers, ["allowed", "continued"])
        try await second.value
    }

    /// The seam for the hold before a send: a held yes answers later and once, a no at once.
    func testAHeldYesAnswersLaterAndANoAtOnce() async throws {
        let gate = AgentConfirmationGate()
        gate.sleep = { _ in }
        var shown: [UUID] = [], held: [UUID] = []
        gate.onCardShown = { shown.append($0) }
        gate.onConfirmTapped = { id, _ in held.append(id); return true }
        for answer in [AgentAnswer.once, .deny] {
            let request = ask(gate)
            await wait(for: 1, in: gate)
            let id = try XCTUnwrap(gate.current?.id)
            gate.cardShown(id)
            for _ in 0..<10_000 where gate.takesTaps != id { await Task.yield() }
            gate.tap(id, answer)
            XCTAssertEqual(shown.last, id)
            if answer != .deny {
                XCTAssertEqual(held, [id])
                XCTAssertEqual(gate.current?.id, id, "held, not answered")
                gate.resolve(id, answer: answer)
            }
            let given = try await request.value
            XCTAssertEqual(given, answer)
        }
        XCTAssertEqual(held.count, 1)
    }

    func testAnotherPageMakesASendVoidAndSaysSoButLeavesAStepOfThePersons() async throws {
        let gate = AgentConfirmationGate()
        var answers: [String] = [], told = 0
        gate.onAnswer = { _, _, answer in answers.append(answer) }
        gate.onVoid = { told += 1 }
        let send = ask(gate)
        await wait(for: 1, in: gate)
        let step = Task { try await gate.askToContinue(tool: "run_js", kind: .payment) }
        await wait(for: 2, in: gate)

        gate.pageChanged(to: URL(string: Self.page + "#comments"))
        XCTAssertEqual(gate.pending.count, 2, "a place on the same page is no other page")
        gate.pageChanged(to: URL(string: "https://news.example.org/other"))
        XCTAssertEqual(answers, ["page changed"])
        XCTAssertEqual(told, 1)
        XCTAssertEqual(gate.pending.map(\.kind), [.payment], "paying or signing in often moves the page")
        do {
            _ = try await send.value
            XCTFail("a void request has no answer")
        } catch {
            XCTAssertEqual(error.localizedDescription, "The page changed while waiting for confirmation; nothing was sent.")
        }
        gate.cancelAll()
        _ = await step.result
    }

    /// The app's wiring: the tab's own page, and the words the person sees.
    func testLeavingThePageOrClosingTheTabTellsThePersonNothingWasSent() async throws {
        let app = DrawerPerformanceTests.makeApp(.init(name: "approval-void", sourcePosts: 0, runs: 0))
        app.toastSleep = { _ in try await Task.sleep(for: .seconds(3600)) }
        var said: [String] = []
        app.announce = { said.append($0) }
        app.browser.simulatePageUpdateForTesting(url: URL(string: Self.page), title: "Story")
        let gate = app.agentConfirmations
        let send = ask(gate)
        await wait(for: 1, in: gate)
        app.browser.simulatePageUpdateForTesting(url: URL(string: "https://news.example.org/other"), title: "Other")
        XCTAssertTrue(gate.pending.isEmpty)
        XCTAssertEqual(app.tabClosedToast?.message, "The page changed. Nothing was sent.")
        XCTAssertEqual(said.last, "The page changed. Nothing was sent.")
        _ = await send.result

        let again = ask(gate)
        await wait(for: 1, in: gate)
        XCTAssertTrue(app.closeTabWithUndo(id: app.tabs.currentTabID))
        XCTAssertEqual(app.tabClosedToast?.message, "Tab closed. Nothing was sent.")
        let closed = await again.result
        XCTAssertThrowsError(try closed.get())
        app.dismissTabClosedToast()
    }

    /// Discourse writes the post in view into the address while the reader scrolls, which the card leaves possible.
    func testScrollingATopicIsNoOtherPage() async {
        let app = DrawerPerformanceTests.makeApp(.init(name: "approval-scroll", sourcePosts: 0, runs: 0))
        app.toastSleep = { _ in try await Task.sleep(for: .seconds(3600)) }
        let topic = "\(DrawerPerformanceTests.siteURL)/t/layout-jumps-after-rotation/\(DrawerPerformanceTests.topicID)"
        let gate = app.agentConfirmations
        let send = ask(gate, on: topic + "/2")
        await wait(for: 1, in: gate)
        app.browser.simulatePageUpdateForTesting(url: URL(string: topic + "/9"), title: "Topic")
        XCTAssertEqual(gate.pending.count, 1, "scrolling the page made the request void")
        app.browser.simulatePageUpdateForTesting(url: URL(string: "\(DrawerPerformanceTests.siteURL)/t/another/99"), title: "Another")
        XCTAssertTrue(gate.pending.isEmpty, "another topic is another page")
        _ = await send.result
        app.dismissTabClosedToast()
    }

    // MARK: When it comes up

    func testItWaitsForTheFingerAndForTypingAndComesUpOnce() async {
        let clock = Clock()
        var raised = 0, lowered = 0, pushedDown: [UUID] = []
        let rise = ApprovalCardRise(raise: { raised += 1 }, lower: { lowered += 1 }, pushedDown: { pushedDown.append($0) })
        rise.now = { clock.now }
        rise.sleep = { try await clock.sleep($0) }
        defer { clock.finish() }
        let a = UUID(), b = UUID(), c = UUID()
        func scene(_ waiting: [UUID], typing: Bool = false, inFront: Bool = true, _ drawer: ApprovalCardRise.Drawer = .closed) {
            rise.update(.init(waiting: waiting, isPageInFront: inFront, isTyping: typing, drawer: drawer))
        }

        scene([a], typing: true)
        scene([a], inFront: false)
        XCTAssertEqual(raised, 0, "not while typing, nor over Home, a sheet or the tab overview")

        rise.pageTouched(true)
        scene([a])
        XCTAssertEqual(raised, 0, "not while a finger is on the page")
        rise.pageTouched(false)
        await clock.advance(.milliseconds(999), waits: 1)
        XCTAssertEqual(raised, 0, "not in the second after it lifts")
        rise.pageTouched(true)
        await clock.advance(.milliseconds(1), waits: 1)
        XCTAssertEqual(raised, 0, "a new touch starts it over")
        rise.pageTouched(false)
        await clock.advance(.seconds(1), waits: 1) { raised == 1 }
        XCTAssertEqual(raised, 1)

        scene([a], .card)
        XCTAssertEqual(pushedDown, [])
        scene([a], .leaving)
        scene([a])
        XCTAssertEqual(pushedDown, [a])
        XCTAssertEqual(raised, 1, "pushed down: it does not ask again")
        scene([a, b])
        XCTAssertEqual(raised, 2, "a new request does")
        scene([a, b], .card)

        scene([c], .card)
        scene([], .card)
        XCTAssertEqual(lowered, 1, "nothing waits: the drawer goes")
        scene([], .leaving)
        XCTAssertEqual(pushedDown, [a], "an answered card was not pushed down")
        scene([a, b])
        XCTAssertEqual(raised, 3, "back on the tab that was left under the card")

        scene([a, b], .card)
        scene([a, b], inFront: false, .leaving)
        scene([a, b], inFront: false)
        XCTAssertEqual(pushedDown, [a], "a wider window took the card into the panel, not the person")
        scene([a, b])
        XCTAssertEqual(raised, 4, "back in the narrow one")

        scene([c], .conversation)
        scene([c])
        XCTAssertEqual(raised, 4, "seen in the conversation")
    }

    func testAFingerStaysDownUntilTheLastOneLifts() {
        var seen: [Bool] = []
        let recognizer = PageTouchRecognizer { seen.append($0) }
        let one = UITouch(), two = UITouch(), event = UIEvent()
        recognizer.touchesBegan([one], with: event)
        recognizer.touchesBegan([two], with: event)
        recognizer.touchesEnded([one], with: event)
        XCTAssertEqual(seen, [true])
        recognizer.touchesCancelled([two], with: event)
        XCTAssertEqual(seen, [true, false])
        recognizer.touchesBegan([one], with: event)
        recognizer.reset()
        XCTAssertEqual(seen, [true, false, true, false], "a touch that WebKit takes away is not a finger that stays")
    }

    // MARK: Its height

    /// Every window and text size: the card's height settles at once and a new height of the drawer does not change it.
    func testTheHeightSettlesAndLeavesThePageItsShare() async throws {
        let app = DrawerPerformanceTests.makeApp(.init(name: "approval-height", sourcePosts: 0, runs: 0))
        let gate = app.agentConfirmations
        gate.sleep = { _ in }
        let request = ask(gate, detail: String(repeating: "Trip budget: 1,200 EUR. ", count: 9))
        await wait(for: 1, in: gate)
        let card = try XCTUnwrap(gate.current)
        for size in [CGSize(width: 320, height: 568), CGSize(width: 402, height: 874), CGSize(width: 874, height: 402)] {
            for text in [DynamicTypeSize.large, .accessibility5] {
                app.router.cardHeight = 1
                // Tells once the card is laid out in a window of the awaited height.
                var laidOut: (height: CGFloat, event: XCTestExpectation)?
                func layout(at height: CGFloat) -> XCTestExpectation {
                    let event = expectation(description: "\(size) \(text) laid out at \(height)")
                    laidOut = (height, event)
                    return event
                }
                let host = UIHostingController(rootView: ApprovalCardDrawer(app: app, tabs: app.tabs, router: app.router)
                    .environment(\.dynamicTypeSize, text)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height + $0.safeAreaInsets.top + $0.safeAreaInsets.bottom } action: { height in
                        guard let wanted = laidOut, abs(wanted.height - height) < 1 else { return }
                        laidOut = nil
                        wanted.event.fulfill()
                    })
                let window = UIWindow(frame: CGRect(origin: .zero, size: size))
                window.rootViewController = host
                var heights: [CGFloat] = []
                let measured = expectation(description: "\(size) \(text) measured")
                let watch = app.router.$cardHeight.dropFirst().sink {
                    if heights.isEmpty { measured.fulfill() }
                    heights.append($0)
                }
                let first = layout(at: size.height)
                window.isHidden = false
                await fulfillment(of: [first, measured], timeout: 10)
                // Each of these is a whole layout after the height is known; the last one would show a change made by the others.
                for height in [300, 200, 500, size.height] {
                    let next = layout(at: height)
                    window.frame.size.height = height
                    await fulfillment(of: [next], timeout: 10)
                }
                watch.cancel()
                window.isHidden = true
                window.rootViewController = nil
                XCTAssertEqual(heights.count, 1, "\(size) \(text): \(heights)")
            }
        }
        let step = AgentConfirmation(id: UUID(), tool: "run_js", question: "", detail: nil, kind: .password)
        XCTAssertEqual(ApprovalCardDrawer.room(for: 299.2, card: card, windowHeight: 874, safeBottom: 34), 300)
        XCTAssertEqual(ApprovalCardDrawer.room(for: 2000, card: card, windowHeight: 874, safeBottom: 34), 665, "a send leaves a fifth of the page")
        XCTAssertEqual(ApprovalCardDrawer.room(for: 2000, card: step, windowHeight: 402, safeBottom: 21), 180, "a step leaves half, to do it on")
        gate.cancelAll()
        _ = await request.result
    }

    func testTheCardIsAThirdHeightAndTheOnlyOneWhileItShows() {
        let router = PresentationRouter()
        XCTAssertEqual(router.drawerDetents, [.medium, .large], "no third height without a card")
        router.cardHeight = 300
        router.openDrawer(at: .card)
        XCTAssertEqual(router.drawerDetents, [.height(300)])
        router.cardHeight = 320
        XCTAssertEqual(router.drawerDetentSelection, .height(320))
        router.drawerDetentSelection = .height(300)
        XCTAssertEqual(router.drawerDetent, .card, "the sheet still reports the height it had")
        router.openDrawer(at: .medium)
        XCTAssertEqual(router.drawerDetents, [.medium, .large])
    }

    // MARK: The page under it

    func testTheCoveredPageGetsRoomAtItsEndAndDoesNotMove() {
        let bar = BrowserBarScrollCoordinator()
        let scrollView = UIScrollView(frame: CGRect(x: 0, y: 0, width: 390, height: 785))
        scrollView.contentSize = CGSize(width: 390, height: 2400)
        bar.attach(to: scrollView)
        bar.updateLayoutConfiguration(
            managesInsets: true, position: .bottom, safeAreaBottom: 34, isLandscape: false, isLockedExpanded: false, reduceMotion: false
        )
        scrollView.contentOffset.y = 400
        let inset = scrollView.contentInset, progress = bar.state.progress
        let rise = ApprovalCardRise(raise: {}, lower: {}, pushedDown: { _ in })
        rise.cover(bar, by: 300)
        XCTAssertEqual(scrollView.contentInset.bottom, 300)
        XCTAssertEqual(scrollView.contentOffset.y, 400)
        XCTAssertEqual(bar.state.progress, progress)
        rise.uncover()
        XCTAssertEqual(scrollView.contentInset, inset)
        XCTAssertEqual(scrollView.contentOffset.y, 400)
    }

    /// The card goes while the page shows the room it gave: the page comes back to its own end, the bar stays as it is.
    func testTheBarStaysStillWhenTheRoomUnderThePageGoes() {
        for collapsed in [true, false] {
            let bar = BrowserBarScrollCoordinator()
            let scrollView = DraggedScrollView(frame: CGRect(x: 0, y: 0, width: 390, height: 785))
            scrollView.contentSize = CGSize(width: 390, height: 2400)
            let window = UIWindow(frame: scrollView.frame)
            window.addSubview(scrollView)
            window.isHidden = false
            defer { window.isHidden = true }
            bar.attach(to: scrollView)
            bar.updateLayoutConfiguration(
                managesInsets: true, position: .bottom, safeAreaBottom: 34, isLandscape: false, isLockedExpanded: false, reduceMotion: false
            )
            let rise = ApprovalCardRise(raise: {}, lower: {}, pushedDown: { _ in })
            rise.cover(bar, by: 400)
            XCTAssertEqual(scrollView.contentInset.bottom, 400)

            // Into the room, short of its end: down makes the bar small, a little way back up brings it back.
            let end: CGFloat = 2400 - 785
            scrollView.contentOffset.y = 1500
            scrollView.drag(to: end + 300, bar)
            if !collapsed { scrollView.drag(to: end + 200, bar) }
            let before = bar.state
            XCTAssertEqual(before.progress, collapsed ? 1 : 0)
            XCTAssertTrue(before.isAtRest)

            var changes: [BrowserBarMorphState] = []
            bar.onChange = { state, _ in changes.append(state) }
            rise.uncover()
            scrollView.setNeedsLayout()
            window.layoutIfNeeded()
            let ownInset: CGFloat = collapsed ? 0 : 86
            XCTAssertEqual(scrollView.contentInset.bottom, ownInset)
            XCTAssertEqual(scrollView.contentOffset.y, end + ownInset, "the page is not at its own end")
            XCTAssertTrue(changes.isEmpty, "the bar moved: \(changes.map(\.progress))")
            XCTAssertEqual(bar.state.progress, before.progress)
            XCTAssertEqual(bar.state.minimizeCount, before.minimizeCount)
            XCTAssertEqual(bar.state.expandCount, before.expandCount)
            XCTAssertTrue(bar.state.isAtRest)

            // The next drag starts from here: the way the page went by itself does not count.
            scrollView.drag(to: scrollView.contentOffset.y - 16, bar, lifts: false)
            XCTAssertEqual(bar.state.progress, collapsed ? 0.75 : 0, accuracy: 0.001)
        }
    }
}

/// A scroll view that a finger drags.
private final class DraggedScrollView: UIScrollView {
    private var isDragged = false
    override var isTracking: Bool { isDragged }

    @MainActor
    func drag(to y: CGFloat, _ bar: BrowserBarScrollCoordinator, lifts: Bool = true) {
        isDragged = true
        bar.scrollViewWillBeginDragging(self)
        contentOffset.y = y
        bar.scrollViewDidScroll(self)
        guard lifts else { return }
        var target = contentOffset
        bar.scrollViewWillEndDragging(self, withVelocity: .zero, targetContentOffset: &target)
        isDragged = false
        bar.scrollViewDidEndDragging(self, willDecelerate: false)
    }
}
