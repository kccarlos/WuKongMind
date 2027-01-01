import XCTest
@testable import WukongMind

/// The one tab a research reads in, with real pages from a server on this device.
@MainActor
final class ResearchTabTests: XCTestCase {
    private struct NoOpBackgroundGrace: BackgroundGracing {
        func begin(name: String, expiration: @escaping () -> Void) -> UIBackgroundTaskIdentifier { .invalid }
        func end(_ id: UIBackgroundTaskIdentifier) {}
    }

    @MainActor
    private final class Foreground: AppForeground {
        var departures = 0
        var isInBackground = false
    }

    private var folder: URL!
    private var app: AppModel!
    private var server: ResearchTestServer!
    private let foreground = Foreground()

    override func setUp() async throws {
        try await super.setUp()
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("ResearchTab-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        app = AppModel(
            store: PersistentStore(fileURL: folder.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            browser: nil,
            websiteDataStore: .nonPersistent(),
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            podcastDirectory: folder.appendingPathComponent("Podcasts", isDirectory: true),
            workspaceDirectory: folder.appendingPathComponent("Workspace", isDirectory: true),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor(),
            backgroundGrace: NoOpBackgroundGrace()
        )
        server = try ResearchTestServer()
        try await server.start()
        server.set("/a", .init("<title>Tablets</title><nav>Menu</nav><article><h1>Tablets</h1><p>\(Self.words)</p></article>"))
    }

    override func tearDown() async throws {
        for tab in app.tabs.tabs { tab.browser.stopLoading() }
        server.stop()
        app = nil
        try? FileManager.default.removeItem(at: folder)
        try await super.tearDown()
    }

    private static let words = String(repeating: "The battery lasts two weeks. ", count: 12)

    private func research(timeout: TimeInterval = 20) -> ResearchTab {
        ResearchTab(tabs: app.tabs, sourceTabID: "t1", timeout: timeout, foreground: foreground)
    }

    func testItReadsInOneTabBesideThePersonsAndInTheSameGroupAndLeavesNone() async throws {
        let group = try XCTUnwrap(app.tabs.addGroup(named: "Work")).id
        XCTAssertTrue(app.tabs.moveTab(id: "t1", toGroup: group))
        let other = try XCTUnwrap(app.tabs.openTab(inFront: true))
        XCTAssertTrue(app.tabs.moveTab(id: other.id, toGroup: nil))
        let front = app.tabs.currentTabID, count = app.tabs.tabs.count
        let tab = research()
        try tab.open()
        for path in ["/a", "/a?2"] {
            let visit = try await tab.visit(server.url(path), forLinks: false)
            XCTAssertNil(visit.problem)
            XCTAssertEqual(visit.title, "Tablets")
            XCTAssertTrue(visit.text.contains("The battery lasts two weeks."))
            XCTAssertFalse(visit.text.contains("Menu"))
        }
        let id = try XCTUnwrap(tab.tabID)
        XCTAssertEqual(app.tabs.tabs.count, count + 1)
        XCTAssertEqual(app.tabs.tab(id: id)?.groupID, group)
        XCTAssertEqual(app.tabs.currentTabID, front)
        XCTAssertFalse(app.tabs.exportState().tabs.contains { $0.id == id }, "It does not come back after a restart.")
        tab.close()
        XCTAssertNil(app.tabs.tab(id: id))
        XCTAssertEqual(app.tabs.tabs.count, count)
        XCTAssertTrue(app.recentlyClosed.isEmpty)
    }

    func testATabThePersonLooksAtStaysAndOneTheyClosedEndsTheReading() async throws {
        let looked = research()
        try looked.open()
        let id = try XCTUnwrap(looked.tabID)
        _ = try await looked.visit(server.url("/a"), forLinks: false)
        app.tabs.switchToTab(id: id)
        looked.close()
        XCTAssertNotNil(app.tabs.tab(id: id))
        XCTAssertTrue(app.tabs.exportState().tabs.contains { $0.id == id })

        let closed = research()
        try closed.open()
        app.tabs.closeTab(id: try XCTUnwrap(closed.tabID))
        XCTAssertTrue(closed.isGone)
        let visit = try await closed.visit(server.url("/a"), forLinks: false)
        XCTAssertEqual(visit.problem, .movedOn)
        XCTAssertEqual(visit.text, "")
    }

    func testWithThirtyTabsNoneIsOpened() throws {
        while app.tabs.canOpenTab { _ = app.tabs.openTab(inFront: false) }
        let tab = research()
        XCTAssertThrowsError(try tab.open()) { XCTAssertEqual($0 as? BrowserTabOpenError, .limitReached(maxTabs: 30)) }
        XCTAssertEqual(app.tabs.tabs.count, 30)
    }

    func testAPageThatCannotBeReadSaysWhy() async throws {
        server.set("/login", .init("Sign in", status: "401 Unauthorized"))
        server.set("/no", .init("Forbidden", status: "403 Forbidden"))
        server.set("/down", .init("Oops", status: "503 Service Unavailable"))
        server.set("/blank", .init("<title>Blank</title><body></body>"))
        server.keepSilent(on: "/never")
        let tab = research(timeout: 3)
        try tab.open()
        var problems: [String: ResearchProblem?] = [:]
        for path in ["/login", "/no", "/gone", "/down", "/blank", "/never", "/fix.user.js"] {
            problems[path] = try await tab.visit(server.url(path), forLinks: false).problem
        }
        XCTAssertEqual(problems, ["/login": .signIn, "/no": .refused, "/gone": .notFound, "/down": .serverError, "/blank": .empty, "/never": .slow, "/fix.user.js": .notAPage])
        XCTAssertFalse(server.requests.contains("/fix.user.js"))
        let fine = try await tab.visit(server.url("/a"), forLinks: false)
        XCTAssertNil(fine.problem, "One bad page does not spoil the next.")
    }

    func testAPageThatNeverStartsIsNotThePageBefore() async throws {
        server.keepSilent(on: "/stall")
        let tab = research(timeout: 3)
        try tab.open()
        let first = try await tab.visit(server.url("/a"), forLinks: false)
        XCTAssertNil(first.problem)
        let stalled = try await tab.visit(server.url("/stall"), forLinks: false)
        XCTAssertEqual(stalled.problem, .slow)
        XCTAssertEqual(stalled.text, "", "That text is the page before's.")
        XCTAssertEqual([stalled.url, stalled.title], [server.url("/stall").absoluteString, ""], "So are its address and title.")
        server.answer("/stall", .init("<title>Stall</title><article><p>It came. \(Self.words)</p></article>"))
        let again = try await tab.visit(server.url("/stall"), forLinks: false)
        XCTAssertNil(again.problem)
        XCTAssertTrue(again.text.contains("It came."))
    }

    /// Little text makes the research wait; then the person opens another page of the same site in its tab.
    func testAPageThePersonOpensMeanwhileIsNotRead() async throws {
        server.set("/thin", .init("<title>Thin</title><p>Short.</p>"))
        server.set("/mine", .init("<title>Mine</title><article><p>Only for me. \(Self.words)</p></article>"))
        let tab = research()
        try tab.open()
        let browser = try XCTUnwrap(app.tabs.tab(id: XCTUnwrap(tab.tabID))).browser
        let asked = server.url("/thin")
        let visit = Task { try await tab.visit(asked, forLinks: false) }
        let start = ContinuousClock.now
        while browser.webView.title != "Thin" || browser.webView.isLoading, ContinuousClock.now - start < .seconds(20) {
            try await Task.sleep(for: .milliseconds(20))
        }
        browser.load(server.url("/mine"))
        let result = try await visit.value
        XCTAssertEqual(result.problem, .movedOn)
        XCTAssertEqual(result.text, "")
        XCTAssertTrue(server.requests.contains("/mine"))
    }

    func testAPageThatWritesItsTextLateAndAPDFAreRead() async throws {
        server.set("/late", .init("<title>Late</title><body><script>setTimeout(() => { const p = document.createElement('p'); p.textContent = `\(Self.words)`; document.body.append(p); history.pushState({}, '', '/late?shown') }, 400)</script></body>"))
        let pdf = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 400, height: 400)).pdfData { context in
            context.beginPage()
            ("The manual says: charge it once a month." as NSString).draw(at: CGPoint(x: 20, y: 40), withAttributes: [.font: UIFont.systemFont(ofSize: 14)])
        }
        server.set("/manual.pdf", .init(pdf: pdf))
        let tab = research()
        try tab.open()
        let late = try await tab.visit(server.url("/late"), forLinks: false)
        XCTAssertTrue(late.text.contains("two weeks"))
        XCTAssertEqual(late.url, server.url("/late?shown").absoluteString, "It only changed its address: the same page.")
        let manual = try await tab.visit(server.url("/manual.pdf"), forLinks: false)
        XCTAssertNil(manual.problem)
        XCTAssertTrue(manual.text.contains("charge it once a month"), manual.text)
    }

    func testASearchPageGivesItsLinksWhole() async throws {
        let long = "https://shop.example/tablets?ref=" + String(repeating: "x", count: 300)
        server.set("/search", .init("<a href='/search?q=images'>Images</a>" + (1...60).map { "<p><a href='/search?page=\($0)'>Own \($0)</a></p>" }.joined() + "<p><a href='\(long)'>Shop</a></p>"))
        let tab = research()
        try tab.open()
        let visit = try await tab.visit(server.url("/search?q=tablets"), forLinks: true)
        XCTAssertEqual(visit.links.map(\.url.absoluteString), [long])
        XCTAssertEqual(visit.text, "")
    }

    func testALoadCutWhileThePersonWasAwayIsTriedAgain() async throws {
        server.keepSilent(on: "/cut")
        let tab = research(timeout: 2)
        try tab.open()
        foreground.isInBackground = true
        let asked = server
        let visit = Task { try await tab.visit(asked!.url("/cut"), forLinks: false) }
        // The first load has reached the server; the page answers only once the person is back.
        let first = expectation(for: NSPredicate { _, _ in asked!.requests.contains("/cut") }, evaluatedWith: nil)
        await fulfillment(of: [first], timeout: 20)
        server.answer("/cut", .init("<article><p>\(Self.words)</p></article>"))
        foreground.departures = 1
        foreground.isInBackground = false
        let result = try await visit.value
        XCTAssertNil(result.problem)
        XCTAssertTrue(result.text.contains("two weeks"))
        XCTAssertEqual(server.requests.filter { $0 == "/cut" }.count, 2)
    }
}
