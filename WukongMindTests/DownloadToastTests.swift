import QuickLook
import SwiftUI
import XCTest
@testable import WukongMind

/// DL4 (design-downloads.md, 4.1, 4.4, 4.5): the throttle, the one toast slot, Open and Show in Files.
@MainActor
final class DownloadToastTests: XCTestCase {
    private var directory: URL!
    private var app: AppModel!
    private var announcements: [String] = []

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("DownloadToastTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        app = AppModel(
            store: PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor()
        )
        announcements = []
        app.announce = { [unowned self] in announcements.append($0) }
    }

    override func tearDownWithError() throws {
        app = nil
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    private func record(_ name: String) -> DownloadRecord {
        DownloadRecord(id: UUID(), name: name, sourceURL: nil, size: 10, date: Date(), state: .finished)
    }

    func testThrottleLetsAtMostFourThroughEachSecond() {
        let throttle = DownloadProgressThrottle(perSecond: 4)
        let accepted = (0..<1000).filter { throttle.accept(at: 100 + Double($0) / 1000) }
        XCTAssertEqual(accepted.count, 4, "1,000 updates in one second")
        XCTAssertTrue(throttle.accept(at: 101.0))
    }

    func testANewerDownloadToastReplacesTheOneShowingAndAnnouncesOnce() {
        app.showDownloadToast(.started(name: "report.pdf"))
        XCTAssertEqual(app.tabClosedToast?.message, "Downloading report.pdf")
        XCTAssertNil(app.tabClosedToast?.action)
        let started = app.tabClosedToast?.id
        app.showDownloadToast(.finished(record("report.pdf"), file: directory.appendingPathComponent("report.pdf")))
        XCTAssertNotEqual(app.tabClosedToast?.id, started)
        XCTAssertEqual(app.tabClosedToast?.message, "Downloaded report.pdf")
        XCTAssertEqual(app.tabClosedToast?.action?.title, "Open")
        XCTAssertEqual(app.tabClosedToast?.action?.accessibilityLabel, "Open report.pdf")
        XCTAssertEqual(announcements, ["Downloading report.pdf", "Downloaded report.pdf"], "One announcement per toast")
        app.showDownloadToast(.failed(name: "big.zip"))
        XCTAssertEqual(app.tabClosedToast?.message, "Couldn't download big.zip")
        XCTAssertEqual(announcements.count, 3)
        XCTAssertEqual(app.tabClosedToast?.action?.title, "Downloads")
        app.tabClosedToast?.action?.run()
        XCTAssertEqual(app.router.item, .downloads)
    }

    func testDownloadToastsAndTheOtherToastsReplaceEachOther() async {
        app.showFeedbackToast(.local)
        XCTAssertNotNil(app.feedbackToast)
        app.showDownloadToast(.failed(name: "a.zip"))
        XCTAssertNil(app.feedbackToast, "The newest toast wins over the feedback toast")
        app.showFeedbackToast(.local)
        XCTAssertNil(app.tabClosedToast, "…and the feedback toast wins over a download toast")
        await app.addBookmark(url: URL(string: "https://example.com")!, title: "x")
        app.showDownloadToast(.started(name: "b.zip"))
        XCTAssertEqual(app.tabClosedToast?.message, "Downloading b.zip")
    }

    func testStartedToastLeavesAfterThreeSeconds() async throws {
        app.showDownloadToast(.started(name: "a.zip"))
        XCTAssertNotNil(app.tabClosedToast)
        try await Task.sleep(for: .seconds(3.5))
        XCTAssertNil(app.tabClosedToast)
    }

    func testDoneToastOpenOpensTheFile() throws {
        let file = directory.appendingPathComponent("note.txt")
        try Data("hi".utf8).write(to: file)
        app.showDownloadToast(.finished(record("note.txt"), file: file))
        app.tabClosedToast?.action?.run()
        XCTAssertEqual(app.router.item, .download(.quickLook(file)))
    }

    func testOpenOfAMissingFileDoesNothing() {
        app.openDownload(directory.appendingPathComponent("gone.pdf"))
        XCTAssertNil(app.router.item)
    }

    func testOpenPicksQuickLookOrTheShareSheetByType() {
        func kind(_ name: String, canPreview: Bool = true) -> DownloadPresentation {
            DownloadOpen.presentation(for: URL(fileURLWithPath: "/tmp/\(name)"), canPreview: { _ in canPreview })
        }
        XCTAssertEqual(kind("a.pdf"), .quickLook(URL(fileURLWithPath: "/tmp/a.pdf")))
        XCTAssertEqual(kind("a.zip", canPreview: false), .share(URL(fileURLWithPath: "/tmp/a.zip")))
        for name in ["a.ipa", "a.mobileconfig", "a.html", "a.HTM", "a.js", "a.sh", "a.py", "a.command", "a.pkg"] {
            XCTAssertEqual(kind(name), .share(URL(fileURLWithPath: "/tmp/\(name)")), "\(name) is never shown by the app")
        }
    }

    func testQuickLookItselfDecidesForARealFile() throws {
        let text = directory.appendingPathComponent("note.txt")
        try Data("hi".utf8).write(to: text)
        XCTAssertEqual(DownloadOpen.presentation(for: text), .quickLook(text))
        let script = directory.appendingPathComponent("run.sh")
        try Data("echo hi".utf8).write(to: script)
        XCTAssertEqual(DownloadOpen.presentation(for: script), .share(script))
    }

    /// Renders the real toast view (started, done, failed; light and dark) for the boards comparison; the PNGs are
    /// attached to the test result.
    func testToastFramesRenderForTheBoards() throws {
        let states: [(String, TabClosedToastState)] = [
            ("started", TabClosedToastState(message: "Downloading report.pdf", symbol: "arrow.down.circle", accentSymbol: true)),
            ("done", TabClosedToastState(message: "Downloaded report.pdf", action: .init(title: "Open", run: {}), symbol: "checkmark.circle")),
            ("failed", TabClosedToastState(message: "Couldn't download report.pdf", symbol: "exclamationmark.triangle"))
        ]
        // iPhone: the window's width minus the toast margins; iPad: the 460 pt toast the layouts cap it at.
        for (device, width) in [("iphone", CGFloat(358)), ("ipad", 460)] {
          for scheme in [ColorScheme.light, .dark] {
            for (name, state) in states {
                let view = TabClosedUndoToast(message: state.message, action: state.action, symbol: state.symbol, accentSymbol: state.accentSymbol)
                    .frame(width: width)
                    .padding(16)
                    .background(scheme == .dark ? Color.black : Color.white)
                    .environment(\.colorScheme, scheme)
                let renderer = ImageRenderer(content: view)
                renderer.scale = 3
                let png = try XCTUnwrap(renderer.uiImage?.pngData())
                let attachment = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
                attachment.name = "toast-\(device)-\(name)-\(scheme == .dark ? "dark" : "light")"
                attachment.lifetime = .keepAlways
                add(attachment)
            }
          }
        }
    }

    /// Show in Files is the system picker: the Files app's URL scheme is undocumented (guideline 2.5.1).
    func testNoSourceUsesTheFilesURLScheme() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        var scanned = 0
        for folder in ["WukongMind", "WukongMindShare"] {
            let files = try XCTUnwrap(FileManager.default.enumerator(at: root.appendingPathComponent(folder), includingPropertiesForKeys: nil))
            for case let file as URL in files where file.pathExtension == "swift" {
                scanned += 1
                XCTAssertFalse(try String(contentsOf: file, encoding: .utf8).contains("shared" + "documents"), file.lastPathComponent)
            }
        }
        XCTAssertGreaterThan(scanned, 100, "The sources were not found.")
    }
}
