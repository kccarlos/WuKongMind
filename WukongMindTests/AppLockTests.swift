import XCTest
@testable import WukongMind

@MainActor
final class AppLockTests: XCTestCase {
    private var suites: [String] = []
    private var directory: URL!
    private var time = ContinuousClock.now

    override func setUp() {
        super.setUp()
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("AppLockTests-\(UUID().uuidString)", isDirectory: true)
        SharedInbox.storageURLOverride = directory.appendingPathComponent(SharedInbox.fileName)
    }

    override func tearDown() {
        SharedInbox.storageURLOverride = nil
        suites.forEach { UserDefaults.standard.removePersistentDomain(forName: $0) }
        try? FileManager.default.removeItem(at: directory)
        super.tearDown()
    }

    func testALaunchAsksAndTheRightAnswerOpens() async {
        let (lock, system) = makeLock(on: true)
        XCTAssertTrue(lock.isLocked)
        XCTAssertTrue(lock.isCovering)
        lock.becomeActive()
        await wait { !lock.isLocked }
        XCTAssertFalse(lock.isCovering)
        XCTAssertEqual(system.asked, 1)
    }

    func testAfterACancelItAsksAgainOnlyOnATapOrTheNextReturn() async {
        let (lock, system) = makeLock(on: true, answers: [.no])
        lock.becomeActive()
        await wait { system.asked == 1 && !lock.isAsking }
        // The system's question going away makes the app active again.
        lock.becomeActive()
        XCTAssertFalse(lock.isAsking)
        XCTAssertTrue(lock.isLocked)
        XCTAssertEqual(system.asked, 1)
        await lock.unlock()
        XCTAssertEqual(system.asked, 2)
        XCTAssertTrue(lock.isLocked)
        lock.enterBackground()
        lock.comeBack()
        lock.becomeActive()
        await wait { system.asked == 3 && !lock.isAsking }
    }

    func testItLocksWhenAwayForTheChosenTime() async {
        for delay in AppLockDelay.allCases {
            let (lock, _) = makeLock(on: true, delay: delay)
            await lock.unlock()
            // A look at Control Center: covered, not locked.
            lock.resignActive()
            XCTAssertTrue(lock.isCovering, "\(delay)")
            time += .seconds(3600)
            lock.becomeActive()
            XCTAssertFalse(lock.isCovering, "\(delay)")

            if delay != .atOnce {
                lock.resignActive()
                lock.enterBackground()
                time += .seconds(delay.rawValue - 1)
                XCTAssertTrue(lock.isOpen, "\(delay)")
                lock.comeBack()
                XCTAssertFalse(lock.isLocked, "\(delay)")
                lock.becomeActive()
            }

            lock.resignActive()
            lock.enterBackground()
            XCTAssertTrue(lock.isCovering, "\(delay)")
            time += .seconds(delay.rawValue)
            XCTAssertFalse(lock.isOpen, "\(delay)")
            lock.comeBack()
            XCTAssertTrue(lock.isLocked, "\(delay)")
        }
    }

    func testTheSystemsOwnQuestionPutsNoCoverUp() async {
        let (lock, system) = makeLock(on: false)
        system.holds = true
        let switching = Task { await lock.setOn(true) }
        await wait { system.asked == 1 }
        lock.resignActive()
        XCTAssertFalse(lock.isCovering)
        system.release()
        await switching.value
        XCTAssertTrue(lock.isOn)
    }

    func testTheSwitchAsksBothWaysAndIsKept() async {
        let (lock, system) = makeLock(on: false, answers: [.no, .yes, .no, .yes])
        let suite = suites.last!
        var expected = false
        for (on, works) in [(true, false), (true, true), (false, false), (false, true)] {
            await lock.setOn(on)
            if works { expected = on }
            XCTAssertEqual(lock.isOn, expected)
            XCTAssertEqual(UserDefaults(suiteName: suite)!.bool(forKey: AppLock.onKey), expected)
            XCTAssertFalse(lock.isLocked, "Turning the switch does not lock the screen in front of you.")
        }
        XCTAssertEqual(system.asked, 4)

        // Off again: leaving covers nothing and nothing waits.
        var ran = false
        lock.resignActive()
        lock.enterBackground()
        time += .seconds(3600)
        lock.whenOpen { ran = true }
        lock.comeBack()
        XCTAssertFalse(lock.isCovering)
        XCTAssertTrue(ran)

        // On, and after a restart: still on, with its time, and the launch asks.
        await lock.setOn(true)
        lock.delay = .fifteenMinutes
        let restarted = AppLock(defaults: UserDefaults(suiteName: suite)!, authenticator: system)
        XCTAssertTrue(restarted.isLocked)
        XCTAssertEqual(restarted.delay, .fifteenMinutes)
    }

    func testWithoutAPasscodeNobodyIsLockedOut() async {
        let (lock, _) = makeLock(on: true, answers: [.unavailable])
        var ran = false
        lock.whenOpen { ran = true }
        await lock.unlock()
        XCTAssertFalse(lock.isLocked)
        XCTAssertFalse(lock.isOn)
        XCTAssertTrue(ran)
    }

    func testLinksAndShortcutsWaitForTheUnlock() async throws {
        let (lock, _) = makeLock(on: true, answers: [.no, .yes])
        let app = makeApp(lock)
        let linked = try XCTUnwrap(URL(string: "https://forum.example.com/t/topic/42"))
        app.handleDeepLink(linked)
        app.perform(.search("apples"))
        // A widget or a control on the Lock Screen: no keyboard, no chat and no voice behind the cover.
        for action in [SystemEntryAction.newSearch, .newQuestion, .startVoice] { app.perform(action) }
        await lock.unlock()
        XCTAssertNil(app.browser.currentURL, "Nothing opens while locked.")
        XCTAssertFalse(app.browser.isEditingAddress)
        XCTAssertFalse(app.homeHasChat)
        XCTAssertNil(app.requestedSettingsPage)
        await lock.unlock()
        XCTAssertFalse(lock.isLocked)
        XCTAssertTrue(app.tabs.tabs.contains { $0.browser.currentURL == linked }, "The link did not open.")
        XCTAssertTrue(app.tabs.tabs.contains { $0.browser.currentURL?.host == "www.google.com" }, "The search did not open.")
        XCTAssertTrue(app.homeHasChat, "The question, which came last, is not in front.")
        XCTAssertEqual(app.requestedSettingsPage, .voice, "Voice, without a key, did not open its settings.")
    }

    func testASharedPageStaysInTheInboxWhileLocked() async throws {
        let (lock, _) = makeLock(on: true)
        let app = makeApp(lock)
        let shared = try XCTUnwrap(URL(string: "https://forum.example.com/t/topic/7"))
        let request = IncomingLinkRequest(url: shared, action: .open)
        XCTAssertTrue(SharedInbox.enqueue(request))
        // Both ways it arrives: the share extension's link and the inbox.
        app.handleDeepLink(IncomingLink.url(for: request))
        app.drainSharedInbox()
        XCTAssertTrue(FileManager.default.fileExists(atPath: SharedInbox.storageURL!.path))
        XCTAssertNil(app.browser.currentURL)
        await lock.unlock()
        XCTAssertEqual(app.browser.currentURL, shared)
        XCTAssertFalse(FileManager.default.fileExists(atPath: SharedInbox.storageURL!.path))
    }

    // MARK: Helpers

    private final class FakeSystem: AppLockAuthenticating {
        var answers: [AppLockAnswer]
        private(set) var asked = 0
        /// The question stays up until `release`.
        var holds = false
        private var held: CheckedContinuation<Void, Never>?

        init(answers: [AppLockAnswer]) {
            self.answers = answers
        }

        func method() -> AppLockMethod { .faceID }

        func authenticate(reason: String) async -> AppLockAnswer {
            asked += 1
            if holds { await withCheckedContinuation { held = $0 } }
            return answers.count > 1 ? answers.removeFirst() : answers.first ?? .yes
        }

        func release() {
            held?.resume()
            held = nil
        }
    }

    private func makeLock(on: Bool, delay: AppLockDelay = .atOnce, answers: [AppLockAnswer] = [.yes]) -> (AppLock, FakeSystem) {
        let suite = "AppLockTests-\(UUID().uuidString)"
        suites.append(suite)
        let defaults = UserDefaults(suiteName: suite)!
        defaults.set(on, forKey: AppLock.onKey)
        defaults.set(delay.rawValue, forKey: AppLock.delayKey)
        let system = FakeSystem(answers: answers)
        return (AppLock(defaults: defaults, authenticator: system, now: { [unowned self] in time }), system)
    }

    private func makeApp(_ lock: AppLock) -> AppModel {
        let app = AppModel(
            store: PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            appLock: lock
        )
        app.settings.hasCompletedOnboarding = true
        app.settings.acceptedTermsVersion = TermsOfUse.currentVersion
        return app
    }

    private func wait(_ condition: () -> Bool) async {
        for _ in 0..<1000 where !condition() { await Task.yield() }
        XCTAssertTrue(condition())
    }
}
