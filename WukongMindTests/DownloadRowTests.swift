import Foundation
import XCTest
@testable import WukongMind

/// DL3 of design-downloads.md: what each Downloads row says and offers, and the list operations on real files.
@MainActor
final class DownloadRowTests: XCTestCase {
    private func record(
        _ name: String = "report.pdf", state: DownloadRecord.State = .finished, size: Int64? = 2_400_000,
        url: String? = "https://example.com/report.pdf", host: String? = "example.com", outOfSpace: Bool? = nil
    ) -> DownloadRecord {
        DownloadRecord(
            id: UUID(), name: name, sourceURL: url.flatMap(URL.init(string:)), size: size,
            date: Date(timeIntervalSinceNow: -60), state: state, host: host, outOfSpace: outOfSpace)
    }

    private func bytes(_ count: Int64) -> String { ByteCountFormatter.string(fromByteCount: count, countStyle: .file) }

    // MARK: Row states

    func testDownloadingWithKnownTotalShowsProgressAndCancel() {
        let row = DownloadRow(record: record(state: .downloading, size: nil), received: 1_100_000, total: 2_400_000)
        XCTAssertEqual(row.status, .downloading)
        XCTAssertEqual(try XCTUnwrap(row.fraction), 1_100_000.0 / 2_400_000.0, accuracy: 0.001)
        XCTAssertTrue(row.caption.contains(" of ") && row.caption.hasSuffix(bytes(2_400_000)), row.caption)
        XCTAssertEqual(row.actions, [.cancel])
        XCTAssertEqual(row.accessibilityLabel, "report.pdf, Downloading, 45 percent")
    }

    func testDownloadingWithUnknownTotalIsIndeterminate() {
        let row = DownloadRow(record: record(state: .downloading, size: nil), received: 1_100_000, total: -1)
        XCTAssertNil(row.fraction)
        XCTAssertTrue(row.caption.contains(bytes(1_100_000)), row.caption)
        XCTAssertEqual(row.accessibilityLabel, "report.pdf, Downloading")
    }

    func testDoneRowShowsSizeHostAndWhen() {
        let row = DownloadRow(record: record())
        XCTAssertEqual(row.status, .done)
        XCTAssertTrue(row.caption.hasPrefix("\(bytes(2_400_000)) · example.com · "), row.caption)
        XCTAssertEqual(row.actions, [.open, .share, .showInFiles, .delete], "Delete is last")
        XCTAssertFalse(row.canRetry)
        XCTAssertTrue(row.accessibilityLabel.hasPrefix("report.pdf, "), "The label starts with the full name")
        XCTAssertFalse(row.isError)
    }

    func testDoneRowWithoutAHostOrSizeKeepsTheRest() {
        let row = DownloadRow(record: record(size: nil, host: nil))
        XCTAssertFalse(row.caption.contains("·"), row.caption)
        XCTAssertFalse(row.caption.isEmpty)
    }

    func testFailedStoppedAndNoSpaceRowsRetryOnlyWithAURL() {
        let failed = DownloadRow(record: record(state: .failed))
        XCTAssertEqual(failed.caption, "Couldn't download. Tap to try again.")
        XCTAssertEqual(failed.actions, [.retry, .delete])
        XCTAssertTrue(failed.isError && failed.canRetry)
        XCTAssertEqual(failed.accessibilityLabel, "report.pdf, Failed")

        let stopped = DownloadRow(record: record(state: .stopped))
        XCTAssertEqual(stopped.caption, "Stopped. Tap to try again.")
        XCTAssertEqual(stopped.accessibilityLabel, "report.pdf, Stopped")

        let noSpace = DownloadRow(record: record(state: .failed, outOfSpace: true))
        XCTAssertEqual(noSpace.status, .noSpace)
        XCTAssertTrue(noSpace.caption.hasPrefix("Not enough space on this"), noSpace.caption)
        XCTAssertEqual(noSpace.actions, [.retry, .delete])

        // A POST download keeps no URL, so its row has no retry.
        let post = DownloadRow(record: record(state: .failed, url: nil))
        XCTAssertEqual(post.actions, [.delete])
        XCTAssertFalse(post.canRetry)
    }

    func testMissingFileRowOnlyOffersDelete() {
        let row = DownloadRow(record: record(), fileExists: false)
        XCTAssertEqual(row.status, .missing)
        XCTAssertEqual(row.caption, "File no longer in Downloads")
        XCTAssertEqual(row.actions, [.delete])
        XCTAssertEqual(row.accessibilityLabel, "report.pdf, File no longer in Downloads")
    }

    func testGlyphFollowsTheFileType() {
        XCTAssertEqual(DownloadRow(record: record("a.jpg")).glyph, "photo")
        XCTAssertEqual(DownloadRow(record: record("a.zip")).glyph, "doc.zipper")
        XCTAssertEqual(DownloadRow(record: record("a.pdf")).glyph, "doc")
        XCTAssertEqual(DownloadRow(record: record("noextension")).glyph, "doc")
    }

    func testLongNamesAreNeverTruncatedInTheLabel() {
        let name = String(repeating: "long-name-", count: 11) + ".pdf"
        XCTAssertTrue(DownloadRow(record: record(name)).accessibilityLabel.hasPrefix(name + ", "))
    }

    func testProgressMovesOnlyItsOwnRow() {
        let first = record("a.zip", state: .downloading, size: nil)
        let other = record("b.zip", state: .downloading, size: nil)
        var rows = [DownloadRow(record: first), DownloadRow(record: other)]
        rows.apply(progressOf: first.id, received: 1_200_000, total: 2_400_000)
        XCTAssertEqual(rows.map(\.fraction), [0.5, nil])
        rows.apply(progressOf: first.id, received: 1_300_000, total: nil)
        XCTAssertNil(rows[0].fraction, "An unknown total is indeterminate")
        XCTAssertEqual(rows[0].received, 1_300_000)
        rows.apply(progressOf: UUID(), received: 5, total: 10)
        XCTAssertEqual(rows.map(\.received), [1_300_000, 0])
    }

    // MARK: List operations

    private var directory: URL!
    private var browser: ForumBrowserModel!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("DL3-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory.appendingPathComponent("Downloads"), withIntermediateDirectories: true)
        browser = ForumBrowserModel(
            contentRules: ContentRuleLibrary(store: nil, directory: nil), websiteDataStore: .nonPersistent())
        browser.downloadFolder = directory.appendingPathComponent("Downloads")
        browser.downloadStore = DownloadStore(fileURL: directory.appendingPathComponent("downloads.json"))
    }

    override func tearDown() async throws {
        browser = nil
        try? FileManager.default.removeItem(at: directory)
    }

    private func stored(_ name: String, state: DownloadRecord.State = .finished, age: TimeInterval = 0, withFile: Bool = true) async throws -> DownloadRecord {
        var made = record(name, state: state)
        made.date = Date(timeIntervalSinceNow: -age)
        if withFile {
            let file = browser.downloadFolder.appendingPathComponent(name)
            try Data("x".utf8).write(to: file)
            made.fileCreated = try file.resourceValues(forKeys: [.creationDateKey]).creationDate
        }
        try await browser.downloadStore.upsert(made)
        return made
    }

    func testRowsAreNewestFirstAndFlagAFileDeletedInFiles() async throws {
        _ = try await stored("old.pdf", age: 300)
        _ = try await stored("gone.pdf", age: 200, withFile: false)
        _ = try await stored("new.pdf", age: 100)
        let rows = await browser.downloadRows()
        XCTAssertEqual(rows.map(\.record.name), ["new.pdf", "gone.pdf", "old.pdf"])
        XCTAssertEqual(rows.map(\.status), [.done, .missing, .done])
    }

    func testDeleteRemovesTheRowAndTheFile() async throws {
        let doomed = try await stored("a.pdf")
        _ = try await stored("b.pdf")
        let revision = browser.downloadsRevision
        await browser.deleteDownload(doomed)
        let remaining = await browser.downloadRows().map(\.record.name)
        XCTAssertEqual(remaining, ["b.pdf"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: browser.downloadFolder.appendingPathComponent("a.pdf").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: browser.downloadFolder.appendingPathComponent("b.pdf").path))
        XCTAssertGreaterThan(browser.downloadsRevision, revision, "An open sheet reloads")
    }

    func testDeleteNeverLeavesTheDownloadsFolder() async throws {
        let outside = directory.appendingPathComponent("state.json")
        try Data("x".utf8).write(to: outside)
        var sneaky = record("../state.json")
        sneaky.sourceURL = nil
        // A date that matches: only the name check protects the file here.
        sneaky.fileCreated = try outside.resourceValues(forKeys: [.creationDateKey]).creationDate
        try await browser.downloadStore.upsert(sneaky)
        await browser.deleteDownload(sneaky)
        XCTAssertTrue(FileManager.default.fileExists(atPath: outside.path))
    }

    func testClearListKeepsFilesAndUnfinishedRows() async throws {
        _ = try await stored("done.pdf")
        _ = try await stored("failed.pdf", state: .failed, withFile: false)
        await browser.clearFinishedDownloads()
        let remaining = await browser.downloadRows().map(\.record.name)
        XCTAssertEqual(remaining, ["failed.pdf"])
        XCTAssertTrue(FileManager.default.fileExists(atPath: browser.downloadFolder.appendingPathComponent("done.pdf").path))
    }
}
