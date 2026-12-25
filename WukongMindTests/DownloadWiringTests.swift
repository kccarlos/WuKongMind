import Foundation
import Network
import UIKit
import WebKit
import XCTest
@testable import WukongMind

/// WKDownload wiring (design-downloads.md, DL2): the pure policy table, then real downloads from a loopback server.
@MainActor
final class DownloadWiringTests: XCTestCase {
    // MARK: - Policy table

    func testResponsePolicyTable() {
        typealias P = DownloadPolicy
        // A type WebKit cannot show downloads; a showable one without the header stays in the page.
        XCTAssertEqual(P.response(canShowMIMEType: false, contentDisposition: nil, isMainFrame: true), .download)
        XCTAssertEqual(P.response(canShowMIMEType: true, contentDisposition: nil, isMainFrame: true), .allow)
        // PDF and image: inline stays, attachment downloads.
        XCTAssertEqual(P.response(canShowMIMEType: true, contentDisposition: "inline; filename=\"a.pdf\"", isMainFrame: true), .allow)
        XCTAssertEqual(P.response(canShowMIMEType: true, contentDisposition: "attachment; filename=\"a.pdf\"", isMainFrame: true), .download)
        XCTAssertEqual(P.response(canShowMIMEType: true, contentDisposition: " Attachment ;filename=a.png", isMainFrame: true), .download)
        XCTAssertEqual(P.response(canShowMIMEType: true, contentDisposition: "attachment", isMainFrame: true), .download)
        XCTAssertEqual(P.response(canShowMIMEType: true, contentDisposition: "attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf", isMainFrame: true), .download)
        XCTAssertEqual(P.response(canShowMIMEType: true, contentDisposition: "attachmentish", isMainFrame: true), .allow)
        // A frame inside a page never starts a download: it keeps the old rule.
        XCTAssertEqual(P.response(canShowMIMEType: false, contentDisposition: nil, isMainFrame: false), .cancel)
        XCTAssertEqual(P.response(canShowMIMEType: true, contentDisposition: "attachment", isMainFrame: false), .allow)
        // The download attribute.
        XCTAssertEqual(P.action(shouldPerformDownload: true), .download)
        XCTAssertEqual(P.action(shouldPerformDownload: false), .allow)
    }

    // MARK: - Real downloads

    func testZipLandsInDocumentsDownloadsAndIsRecorded() async throws {
        browser.downloadFolder = DownloadFileName.folder
        XCTAssertTrue(DownloadFileName.folder.path.hasSuffix("/Documents/Downloads"))
        let landed = DownloadFileName.folder.appendingPathComponent("a.zip")
        try? FileManager.default.removeItem(at: landed)
        defer { try? FileManager.default.removeItem(at: landed) }

        browser.load(server.url("/a.zip"))
        let done = await eventually { await self.records().first?.state == .finished }
        XCTAssertTrue(done)
        let first = await records().first
        let record = try XCTUnwrap(first)
        XCTAssertEqual(record.name, "a.zip")
        XCTAssertEqual(record.size, 4096)
        XCTAssertNil(record.sourceURL, "The source URL is dropped once the download finishes")
        XCTAssertEqual(try Data(contentsOf: landed).count, 4096)
        XCTAssertNotNil(record.fileCreated, "Delete needs it to know the file is this row's")
        XCTAssertTrue(browser.activeDownloads.isEmpty)
        print("DL2 landed: \(landed.path)")
        await browser.deleteDownload(record)
        XCTAssertFalse(FileManager.default.fileExists(atPath: landed.path), "Delete kept the file of its own download")
    }

    func testSecondDownloadOfTheSameNameGetsANumber() async throws {
        browser.load(server.url("/a.zip"))
        // A second load before the first one has become a download replaces it, so wait for that, however slow.
        let first = await eventually { await self.records().count == 1 }
        XCTAssertTrue(first, "The first download never started")
        browser.load(server.url("/a.zip"))
        let done = await eventually { await self.records().count == 2 }
        XCTAssertTrue(done, "The second download never started")
        let names = Set(await records().map(\.name))
        XCTAssertEqual(names, ["a.zip", "a 2.zip"])
    }

    /// Two in one tab and one in another, all deciding before WebKit has written a file: none shares a destination.
    func testDownloadsOfOneNameStartedTogetherAllSurvive() async throws {
        let tab = ForumBrowserModel(websiteDataStore: WKWebsiteDataStore.nonPersistent())
        tab.downloadFolder = browser.downloadFolder
        tab.downloadStore = browser.downloadStore
        let models = [browser!, browser!, tab]
        for model in models { start("/late.zip", in: model) }
        let promised = await eventually { [browser!, tab].flatMap(\.activeDownloads.values).filter { $0.destination != nil }.count == 3 }
        XCTAssertTrue(promised)
        server.release()
        let done = await eventually { await self.records().filter { $0.state != .downloading }.count == 3 }
        XCTAssertTrue(done)
        let rows = await records()
        XCTAssertEqual(rows.map(\.state), [.finished, .finished, .finished])
        XCTAssertEqual(Set(rows.map(\.name)), ["late.zip", "late 2.zip", "late 3.zip"])
        XCTAssertEqual(try downloadedFiles(), ["late 2.zip", "late 3.zip", "late.zip"])
    }

    func testADownloadGoesOnAfterItsTabIsClosed() async throws {
        let app = AppModel(
            store: PersistentStore(fileURL: downloadsDirectory.appendingPathExtension("state")),
            browser: nil,
            websiteDataStore: WKWebsiteDataStore.nonPersistent(),
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            podcastDirectory: downloadsDirectory.appendingPathExtension("podcasts"),
            workspaceDirectory: downloadsDirectory.appendingPathExtension("workspace"),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor()
        )
        let tabs = app.tabs
        weak var closed: ForumBrowserModel?
        var id = ""
        do {
            let tab = try XCTUnwrap(tabs.openTab())
            tab.browser.downloadFolder = browser.downloadFolder
            tab.browser.downloadStore = browser.downloadStore
            tab.browser.load(server.url("/late.zip"))
            closed = tab.browser
            id = tab.id
        }
        let started = await eventually { (try? self.downloadedFiles()) == ["late.zip"] }
        XCTAssertTrue(started)
        XCTAssertTrue(tabs.closeTab(id: id))
        XCTAssertNil(closed?.existingWebView, "The closed tab's page does not run on with its download")
        server.release()
        let done = await eventually { await self.records().first?.state == .finished }
        XCTAssertTrue(done, "Closing the tab dropped its running download")
        let file = browser.downloadFolder.appendingPathComponent("late.zip")
        XCTAssertEqual((try? Data(contentsOf: file))?.count, 4096)
        let released = await eventually { closed == nil }
        XCTAssertTrue(released, "The closed tab's browser outlives its download")
    }

    private func start(_ path: String, in model: ForumBrowserModel) {
        model.webView.startDownload(using: URLRequest(url: server.url(path))) { model.adoptDownload($0, suggestedName: nil) }
    }

    func testPdfWithoutAttachmentStaysInThePage() async throws {
        browser.load(server.url("/inline.pdf"))
        await answered("/inline.pdf")
        // A later download is the barrier: a download of the inline PDF would have been adopted before it.
        browser.load(server.url("/attach.pdf"))
        let done = await eventually { await self.records().first?.state == .finished }
        XCTAssertTrue(done)
        let names = await records().map(\.name)
        XCTAssertEqual(names, ["attach.pdf"])
        XCTAssertEqual(try downloadedFiles(), ["attach.pdf"])
    }

    func testAttachmentPdfDownloads() async throws {
        browser.load(server.url("/attach.pdf"))
        let done = await eventually { await self.records().first?.state == .finished }
        XCTAssertTrue(done)
        XCTAssertEqual(try downloadedFiles(), ["attach.pdf"])
    }

    func testNotFoundEndsFailedWithNoFileAndKeepsTheSourceForRetry() async throws {
        browser.load(server.url("/missing.zip"))
        let done = await eventually { await self.records().first?.state == .failed }
        XCTAssertTrue(done)
        XCTAssertEqual(try downloadedFiles(), [])
        let source = await records().first?.sourceURL
        XCTAssertEqual(source, server.url("/missing.zip"))
    }

    func testDroppedConnectionEndsFailedWithNoPartialFile() async throws {
        browser.load(server.url("/drop.zip"))
        let done = await eventually { await self.records().first?.state == .failed }
        XCTAssertTrue(done, "The dropped download never ended as failed")
        XCTAssertEqual(try downloadedFiles(), [])
        XCTAssertTrue(browser.activeDownloads.isEmpty)
    }

    func testCancelRemovesThePartialFile() async throws {
        var ticks = 0
        browser.onDownloadProgress = { _, _, _ in ticks += 1 }
        browser.load(server.url("/slow.zip"))
        await slowZipStarted()
        let reported = await eventually { ticks > 0 }
        XCTAssertTrue(reported, "No progress reached the list")
        // Where WebKit keeps the partial file while it downloads (design-downloads.md section 3, verified here).
        XCTAssertEqual(try downloadedFiles(), ["slow.zip"], "WebKit writes the partial file straight to the destination")
        let id = try XCTUnwrap(browser.activeDownloads.values.first?.record.id)
        browser.cancelDownload(id: id)
        XCTAssertTrue(browser.activeDownloads.isEmpty)
        XCTAssertEqual(try downloadedFiles(), [])
        // A later download is the barrier: whatever WebKit still says about the cancelled one has arrived by then.
        browser.load(server.url("/a.zip"))
        let done = await eventually { await self.records().first?.state == .finished }
        XCTAssertTrue(done)
        let names = await records().map(\.name)
        XCTAssertEqual(names, ["a.zip"], "A cancelled download leaves no row")
        XCTAssertEqual(try downloadedFiles(), ["a.zip"])
    }

    func testDownloadingIsStoppedWhenTheAppEntersTheBackground() async throws {
        browser.load(server.url("/slow.zip"))
        await slowZipStarted()
        NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
        let done = await eventually { await self.records().first?.state == .stopped }
        XCTAssertTrue(done, "Entering the background never stopped the download")
        XCTAssertEqual(try downloadedFiles(), [])
    }

    func testPostDownloadHasNoSourceURLToRetry() async throws {
        var request = URLRequest(url: server.url("/a.zip"))
        request.httpMethod = "POST"
        browser.webView.load(request)
        let done = await eventually { await self.records().first?.state == .finished }
        XCTAssertTrue(done)
        let source = await records().first?.sourceURL
        XCTAssertNil(source)
        // Failed POST: no URL to retry either.
        var failing = URLRequest(url: server.url("/missing.zip"))
        failing.httpMethod = "POST"
        browser.webView.load(failing)
        let failed = await eventually { await self.records().contains { $0.state == .failed } }
        XCTAssertTrue(failed)
        let failedSource = await records().first { $0.state == .failed }?.sourceURL
        XCTAssertNil(failedSource)
    }

    func testUserScriptLinkStaysInterceptedEvenWithAttachmentHeader() async throws {
        var intercepted: URL?
        browser.onUserScriptNavigation = { intercepted = $0 }
        browser.load(server.url("/x.user.js"))
        let done = await eventually { intercepted != nil }
        XCTAssertTrue(done)
        // load() stops at a userscript before any request, so nothing is pending here.
        XCTAssertEqual(server.requestCount("/x.user.js"), 0)
        XCTAssertTrue(browser.activeDownloads.isEmpty)
    }

    // MARK: - Toast events and progress (DL4)

    func testEventsAreStartedThenFinishedForAFileAndFailedForA404() async throws {
        var events: [DownloadEvent] = []
        browser.onDownloadEvent = { events.append($0) }
        browser.load(server.url("/a.zip"))
        let done = await eventually { events.count == 2 }
        XCTAssertTrue(done, "a.zip never told Started and Finished")
        XCTAssertEqual(events.first, .started(name: "a.zip"))
        guard case .finished(let record, let file) = events.last else { return XCTFail("\(events)") }
        XCTAssertEqual(record.name, "a.zip")
        XCTAssertEqual(file, browser.downloadFolder.appendingPathComponent("a.zip"))

        events = []
        browser.load(server.url("/missing.zip"))
        let failed = await eventually { events.count == 1 }
        XCTAssertTrue(failed, "missing.zip never told Failed")
        XCTAssertEqual(events, [.failed(name: "missing.zip")])
    }

    func testCancelAndBackgroundStopTellNoEvent() async throws {
        var events: [DownloadEvent] = []
        browser.onDownloadEvent = { events.append($0) }
        browser.load(server.url("/slow.zip"))
        await slowZipStarted()
        browser.cancelDownload(id: try XCTUnwrap(browser.activeDownloads.values.first?.record.id))
        XCTAssertEqual(events, [.started(name: "slow.zip")], "Only the start; Cancel has no toast")

        browser.load(server.url("/slow.zip"))
        await slowZipStarted()
        NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
        let stopped = await eventually { await self.records().first?.state == .stopped }
        XCTAssertTrue(stopped)
        XCTAssertEqual(events, [.started(name: "slow.zip"), .started(name: "slow.zip")], "Stopped has no toast either")
    }

    // MARK: - The Agent

    func testAgentNavigationEndsWithTheDownloadMessage() async throws {
        let outcome = try await browser.agentLoad(server.url("/a.zip"), wait: true, timeout: 20)
        XCTAssertEqual(outcome.interceptedMessage, "The link started a file download (a.zip) instead of a page. It was saved to Downloads.")
        XCTAssertNil(outcome.failure)
        XCTAssertFalse(outcome.timedOut)
        let done = await eventually { await self.records().first?.state == .finished }
        XCTAssertTrue(done)
    }

    func testOneAgentDownloadPerNavigation() async throws {
        browser.agentDownloadWindow = 3_600
        _ = try await browser.agentLoad(server.url("/a.zip"), wait: true, timeout: 20)
        let first = await eventually { await self.records().first?.state == .finished }
        XCTAssertTrue(first)
        // A second real download right after it (a page flooding the folder) is cancelled without a row.
        browser.load(server.url("/attach.pdf"))
        await answered("/attach.pdf")
        XCTAssertEqual(try downloadedFiles(), ["a.zip"])
        // Past the window a person's own download is not blocked. Had the flood one got through, there would now be
        // an "attach 2.pdf" as well.
        browser.agentDownloadWindow = 0
        browser.load(server.url("/attach.pdf"))
        let done = await eventually { try! self.downloadedFiles() == ["a.zip", "attach.pdf"] }
        XCTAssertTrue(done)
        // A new Agent navigation may download again.
        let outcome = try await browser.agentLoad(server.url("/a.zip"), wait: true, timeout: 20)
        XCTAssertNotNil(outcome.interceptedMessage)
    }

    func testTryAgainRequestsTheSourceAgainWithoutMovingThePage() async throws {
        var failed = DownloadRecord(
            id: UUID(), name: "a.zip", sourceURL: server.url("/a.zip"), size: nil, date: Date(), state: .failed)
        failed.host = "127.0.0.1"
        try await browser.downloadStore.upsert(failed)
        let pageBefore = browser.currentURL

        await browser.retryDownload(failed)
        let done = await eventually { await self.records().first?.state == .finished }
        XCTAssertTrue(done)
        let rows = await records()
        XCTAssertEqual(rows.count, 1, "The failed row is replaced, not kept beside the new one")
        XCTAssertNotEqual(rows.first?.id, failed.id)
        XCTAssertEqual(browser.currentURL, pageBefore)
        XCTAssertEqual(try downloadedFiles(), ["a.zip"])
    }

    func testTryAgainWorksInATabWithoutAWebView() async throws {
        let tab = ForumBrowserModel(contentRules: ContentRuleLibrary(store: nil, directory: nil), websiteDataStore: WKWebsiteDataStore.nonPersistent(), startsUnloaded: true)
        tab.downloadFolder = browser.downloadFolder
        tab.downloadStore = browser.downloadStore
        XCTAssertNil(tab.existingWebView)
        let failed = DownloadRecord(id: UUID(), name: "a.zip", sourceURL: server.url("/a.zip"), size: nil, date: Date(), state: .failed)
        try await tab.downloadStore.upsert(failed)
        await tab.retryDownload(failed)
        let done = await eventually { await self.records().first?.state == .finished }
        XCTAssertTrue(done, "Try again did nothing in a tab whose page was never loaded")
    }

    func testDeleteOnAnOldRowKeepsTheFileOfARunningDownload() async throws {
        var old = DownloadRecord(id: UUID(), name: "slow.zip", sourceURL: nil, size: 3, date: Date(timeIntervalSinceNow: -600), state: .finished)
        old.fileCreated = old.date
        try await browser.downloadStore.save([old])
        browser.load(server.url("/slow.zip"))
        await slowZipStarted()
        let rows = await browser.downloadRows()
        XCTAssertEqual(rows.map(\.status), [.downloading, .missing], "The old row must not claim the running download's file")
        await browser.deleteDownload(old)
        XCTAssertEqual(try downloadedFiles(), ["slow.zip"], "Delete on the old row removed the running download's file")
        browser.cancelDownload(id: try XCTUnwrap(browser.activeDownloads.values.first?.record.id))
    }

    /// Tabs share the folder and the list, not their running downloads.
    func testDeleteInAnotherTabKeepsTheFileOfARunningDownload() async throws {
        let tab = ForumBrowserModel(contentRules: ContentRuleLibrary(store: nil, directory: nil), websiteDataStore: WKWebsiteDataStore.nonPersistent(), startsUnloaded: true)
        tab.downloadFolder = browser.downloadFolder
        tab.downloadStore = browser.downloadStore
        var old = DownloadRecord(id: UUID(), name: "slow.zip", sourceURL: nil, size: 3, date: Date(timeIntervalSinceNow: -600), state: .finished)
        old.fileCreated = old.date
        try await browser.downloadStore.save([old])
        browser.load(server.url("/slow.zip"))
        await slowZipStarted()
        await tab.deleteDownload(old)
        XCTAssertEqual(try downloadedFiles(), ["slow.zip"], "Delete in another tab removed the running download's file")
        browser.cancelDownload(id: try XCTUnwrap(browser.activeDownloads.values.first?.record.id))
    }

    /// A file deleted in Files and downloaded again keeps its name: only the newer row owns the file.
    func testDeleteNeverRemovesAnotherDownloadsFile() async throws {
        try FileManager.default.createDirectory(at: downloadsDirectory, withIntermediateDirectories: true)
        let file = downloadsDirectory.appendingPathComponent("report.pdf")
        try Data("new".utf8).write(to: file)
        var old = DownloadRecord(id: UUID(), name: "report.pdf", sourceURL: nil, size: 3, date: Date(timeIntervalSinceNow: -600), state: .finished)
        var new = DownloadRecord(id: UUID(), name: "report.pdf", sourceURL: nil, size: 3, date: Date(), state: .finished)
        old.fileCreated = old.date
        new.fileCreated = try file.resourceValues(forKeys: [.creationDateKey]).creationDate
        try await browser.downloadStore.save([old, new])

        let rows = await browser.downloadRows()
        XCTAssertEqual(rows.map(\.status), [.done, .missing], "The older row's file is gone: it must not claim the new one")
        await browser.deleteDownload(old)
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path), "Delete on the old row removed the new download's file")
        await browser.deleteDownload(new)
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    }

    // MARK: - Fixture

    /// The server has been asked for `path` and the page's load is over.
    private func answered(_ path: String) async {
        let done = await eventually { self.server.requestCount(path) > 0 && !self.browser.webView.isLoading && !self.browser.isLoading }
        XCTAssertTrue(done, "\(path) never finished loading")
    }

    private var server: DownloadServer!
    private var browser: ForumBrowserModel!
    private var window: UIWindow?
    private var directory: URL!
    private var downloadsDirectory: URL { browser.downloadFolder }

    override func setUp() async throws {
        try await super.setUp()
        server = try DownloadServer()
        try await server.start()
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("DL2-\(UUID().uuidString)")
        browser = ForumBrowserModel(
            contentRules: ContentRuleLibrary(store: nil, directory: nil),
            websiteDataStore: WKWebsiteDataStore.nonPersistent()
        )
        browser.downloadFolder = directory.appendingPathComponent("Downloads")
        browser.downloadStore = DownloadStore(fileURL: directory.appendingPathComponent("downloads.json"))
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map(UIWindow.init(windowScene:)) ?? UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        let root = UIViewController()
        root.view.frame = window.bounds
        root.view.addSubview(browser.webView)
        browser.webView.frame = root.view.bounds
        window.rootViewController = root
        window.makeKeyAndVisible()
        self.window = window
    }

    override func tearDown() async throws {
        browser.stopLoading()
        browser.webView.removeFromSuperview()
        window?.isHidden = true
        window = nil
        browser = nil
        server.stop()
        server = nil
        try? FileManager.default.removeItem(at: directory)
        try await super.tearDown()
    }

    private func records() async -> [DownloadRecord] { await browser.downloadStore.load() }

    private func downloadedFiles() throws -> [String] {
        ((try? FileManager.default.contentsOfDirectory(atPath: downloadsDirectory.path)) ?? []).sorted()
    }

    /// A `/slow.zip` download that WebKit has begun to write: its row is running before its file exists.
    private func slowZipStarted() async {
        let started = await eventually { self.browser.activeDownloads.count == 1 && (try? self.downloadedFiles()) == ["slow.zip"] }
        XCTAssertTrue(started, "slow.zip never started to write")
    }

    /// The limit is generous: on a starved CI runner a page's download has not started 40 s after the load.
    private func eventually(_ condition: () async -> Bool) async -> Bool {
        let deadline = Date().addingTimeInterval(90)
        while Date() < deadline {
            if await condition() { return true }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return await condition()
    }
}

/// Loopback server: a fixed body, then the connection closes, is held open, or is dropped half-way.
private final class DownloadServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "DownloadWiringTests.server")
    private var held: [NWConnection] = []
    /// `/late.zip` connections still owed this much of their body.
    private var late: [(NWConnection, Int)] = []
    private(set) var port: UInt16 = 0
    private var requested: [String] = []

    func requestCount(_ path: String) -> Int { queue.sync { requested.filter { $0 == path }.count } }

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
    }

    func url(_ path: String) -> URL { URL(string: "http://127.0.0.1:\(port)\(path)")! }

    func start() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            nonisolated(unsafe) var resumed = false
            listener.stateUpdateHandler = { [weak self] state in
                guard !resumed, let self else { return }
                switch state {
                case .ready:
                    resumed = true
                    self.port = self.listener.port?.rawValue ?? 0
                    continuation.resume()
                case .failed(let error):
                    resumed = true
                    continuation.resume(throwing: error)
                default:
                    break
                }
            }
            listener.newConnectionHandler = { [weak self] in self?.handle($0) }
            listener.start(queue: queue)
        }
    }

    /// Sends every held `/late.zip` the rest of its body.
    func release() {
        queue.sync {
            for (connection, rest) in late {
                connection.send(content: Data(repeating: 0x41, count: rest), completion: .contentProcessed { _ in connection.cancel() })
            }
            late.removeAll()
        }
    }

    func stop() {
        listener.cancel()
        queue.sync {
            held.forEach { $0.cancel() }
            held.removeAll()
        }
    }

    private func handle(_ connection: NWConnection) {
        connection.start(queue: queue)
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, _, _ in
            guard let self, let data, let request = String(data: data, encoding: .utf8) else { return connection.cancel() }
            let parts = (request.split(separator: "\r\n").first ?? "").split(separator: " ")
            self.respond(to: parts.count > 1 ? String(parts[1]) : "/", on: connection)
        }
    }

    private func respond(to path: String, on connection: NWConnection) {
        requested.append(path)
        var status = "200 OK"
        var type = "application/zip"
        var disposition: String?
        var declared = 4096
        var sent = 4096
        var hold = false
        switch path {
        case "/a.zip", "/t/page": disposition = "attachment; filename=\"a.zip\""
        case "/attach.pdf": type = "application/pdf"; disposition = "attachment; filename=\"attach.pdf\""
        case "/inline.pdf": type = "application/pdf"
        case "/x.user.js": type = "application/javascript"; disposition = "attachment"
        case "/missing.zip": status = "404 Not Found"; disposition = "attachment; filename=\"missing.zip\""
        case "/drop.zip": disposition = "attachment; filename=\"drop.zip\""; declared = 100_000; sent = 1000
        case "/late.zip": disposition = "attachment; filename=\"late.zip\""; sent = 1000; hold = true
        case "/slow.zip": disposition = "attachment; filename=\"slow.zip\""; declared = 100_000; sent = 1000; hold = true
        default: status = "404 Not Found"; type = "text/plain"; declared = 0; sent = 0
        }
        if path == "/t/page" { type = "text/html"; disposition = nil; declared = 5; sent = 5 }
        var head = "HTTP/1.1 \(status)\r\nContent-Type: \(type)\r\nContent-Length: \(declared)\r\nCache-Control: no-store\r\nConnection: close\r\n"
        if let disposition { head += "Content-Disposition: \(disposition)\r\n" }
        var response = Data((head + "\r\n").utf8)
        response.append(Data(repeating: 0x41, count: sent))
        let closeQueue = queue
        if hold { held.append(connection) }
        if path == "/late.zip" { late.append((connection, declared - sent)) }
        connection.send(content: response, contentContext: .defaultMessage, isComplete: false, completion: .contentProcessed { _ in
            guard !hold else { return }
            closeQueue.asyncAfter(deadline: .now() + .milliseconds(250)) { connection.cancel() }
        })
    }
}
