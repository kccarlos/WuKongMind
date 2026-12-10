import Foundation
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// DL1 of design-downloads.md: the filename rules and `downloads.json`.
final class DownloadStoreTests: XCTestCase {
    private var folder: URL!

    override func setUpWithError() throws {
        folder = FileManager.default.temporaryDirectory
            .appendingPathComponent("DownloadStoreTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: folder)
    }

    private func destination(_ name: String) -> URL {
        DownloadFileName.destination(for: name, in: folder)
    }

    private func record(_ name: String, state: DownloadRecord.State = .finished, age: TimeInterval = 0) -> DownloadRecord {
        DownloadRecord(
            id: UUID(), name: name, sourceURL: URL(string: "https://example.com/\(name)?token=1"),
            size: 10, date: Date(timeIntervalSince1970: 1_000_000 - age), state: state)
    }

    // MARK: Names

    /// A running download's path has no file yet; the next one of that name must not get it.
    func testATakenDestinationIsNotGivenAgain() {
        let first = destination("invoice.pdf")
        let second = DownloadFileName.destination(for: "invoice.pdf", in: folder, taken: [first])
        XCTAssertEqual(second.lastPathComponent, "invoice 2.pdf")
    }

    func testPathTraversalKeepsOnlyTheLastComponent() {
        XCTAssertEqual(destination("../../state.json").lastPathComponent, "state.json")
        XCTAssertEqual(destination("..\\..\\state.json").lastPathComponent, "state.json")
        XCTAssertEqual(destination("a/b/").lastPathComponent, "b")
        XCTAssertEqual(destination("../../state.json").deletingLastPathComponent().standardizedFileURL, folder.standardizedFileURL)
    }

    func testLeadingDotsControlCharactersAndEmptyNames() {
        XCTAssertEqual(destination(".hidden").lastPathComponent, "hidden")
        XCTAssertEqual(destination("..").lastPathComponent, "download")
        XCTAssertEqual(destination("").lastPathComponent, "download")
        XCTAssertEqual(destination("  \n").lastPathComponent, "download")
        XCTAssertEqual(destination("a\u{0}b\u{7}.txt").lastPathComponent, "ab.txt")
    }

    func testLongNamesKeepTheExtensionAndFitTheFileSystem() {
        let long = String(repeating: "a", count: 300) + ".pdf"
        let name = destination(long).lastPathComponent
        XCTAssertTrue(name.hasSuffix(".pdf"))
        XCTAssertLessThanOrEqual(name.count, 120)
        let emoji = destination(String(repeating: "😀", count: 300) + ".zip").lastPathComponent
        XCTAssertTrue(emoji.hasSuffix(".zip"))
        XCTAssertLessThanOrEqual(emoji.utf8.count, 200)
        let longExtension = destination("a." + String(repeating: "b", count: 300)).lastPathComponent
        XCTAssertLessThanOrEqual(longExtension.count, 120)
    }

    func testEmojiAndNoExtensionSurvive() {
        XCTAssertEqual(destination("📄 notes.txt").lastPathComponent, "📄 notes.txt")
        XCTAssertEqual(destination("README").lastPathComponent, "README")
    }

    func testEqualNamesGetANumber() throws {
        for expected in ["report.pdf", "report 2.pdf", "report 3.pdf"] {
            let url = destination("report.pdf")
            XCTAssertEqual(url.lastPathComponent, expected)
            try Data().write(to: url)
        }
        try Data().write(to: destination("README"))
        XCTAssertEqual(destination("README").lastPathComponent, "README 2")
    }

    // MARK: Store

    func testRoundTripKeepsRecordsAndDropsTheSourceOfFinishedOnes() async throws {
        let store = DownloadStore(fileURL: folder.appendingPathComponent("downloads.json"))
        let finished = record("a.pdf"), failed = record("b.zip", state: .failed)
        try await store.save([finished, failed])
        let loaded = await store.load()
        XCTAssertEqual(loaded.map(\.id), [finished.id, failed.id])
        XCTAssertNil(loaded[0].sourceURL, "a finished download keeps no URL (it may hold a token)")
        XCTAssertEqual(loaded[1].sourceURL, failed.sourceURL)
        XCTAssertEqual(loaded[0].name, "a.pdf")
        XCTAssertEqual(loaded[0].date, finished.date)
    }

    func testCapDropsTheOldestFinishedRowsButNeverActiveOnes() async throws {
        let store = DownloadStore(fileURL: folder.appendingPathComponent("downloads.json"))
        let active = record("active.bin", state: .downloading, age: 10_000)
        let rows = (0..<205).map { record("f\($0).txt", age: Double($0)) } + [active]
        try await store.save(rows)
        let loaded = await store.load()
        XCTAssertEqual(loaded.count, DownloadStore.maxRows)
        XCTAssertTrue(loaded.contains { $0.id == active.id })
        XCTAssertFalse(loaded.contains { $0.name == "f204.txt" })
        XCTAssertTrue(loaded.contains { $0.name == "f0.txt" })
    }

    func testMissingAndCorruptFilesLoadEmpty() async throws {
        let url = folder.appendingPathComponent("downloads.json")
        let store = DownloadStore(fileURL: url)
        let missing = await store.load()
        XCTAssertEqual(missing, [])
        try Data("{not json".utf8).write(to: url)
        let corrupt = await store.load()
        XCTAssertEqual(corrupt, [])
    }

    func testSaveCreatesTheFolder() async throws {
        let url = folder.appendingPathComponent("a/b/downloads.json")
        try await DownloadStore(fileURL: url).save([record("a.pdf")])
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
    }
}
