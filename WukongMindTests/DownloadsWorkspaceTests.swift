import Foundation
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// DL1 of design-downloads.md, section 7: the Agent workspace never reads,
/// writes, lists or counts `Downloads/`.
final class DownloadsWorkspaceTests: XCTestCase {
    private var sandbox: URL!
    private var root: URL!
    private var downloads: URL { root.appendingPathComponent("Downloads", isDirectory: true) }

    override func setUpWithError() throws {
        sandbox = FileManager.default.temporaryDirectory
            .appendingPathComponent("DownloadsWorkspaceTests-\(UUID().uuidString)", isDirectory: true)
        root = sandbox.appendingPathComponent("Documents", isDirectory: true)
        try FileManager.default.createDirectory(at: downloads, withIntermediateDirectories: true)
        try Data("secret".utf8).write(to: downloads.appendingPathComponent("secret.txt"))
        try Data("ok".utf8).write(to: root.appendingPathComponent("note.txt"))
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: sandbox)
    }

    private func assertRefused(_ body: () async throws -> some Any, _ what: String, file: StaticString = #filePath, line: UInt = #line) async {
        do {
            _ = try await body()
            XCTFail("\(what) should be refused", file: file, line: line)
        } catch let error as AgentWorkspaceError {
            XCTAssertTrue(error.message.contains("Downloads") || error.message.contains(".."), "\(what): \(error.message)", file: file, line: line)
        } catch {
            XCTFail("\(what): unexpected \(error)", file: file, line: line)
        }
    }

    func testEveryOperationIsRefusedForDownloads() async throws {
        let workspace = AgentWorkspace(root: root)
        for path in ["Downloads/secret.txt", "downloads/secret.txt", "DOWNLOADS/new.txt", "./Downloads/secret.txt", "Downloads", "downloads/../Downloads/secret.txt", "note.txt/../Downloads/secret.txt"] {
            await assertRefused({ try await workspace.read(path: path, length: 10) }, "read \(path)")
            await assertRefused({ try await workspace.write(path: path, content: "x") }, "write \(path)")
            await assertRefused({ try await workspace.write(path: path, content: "x", append: true) }, "append \(path)")
            await assertRefused({ try await workspace.list(path: path) }, "list \(path)")
        }
        let planted = downloads.appendingPathComponent("new.txt")
        XCTAssertFalse(FileManager.default.fileExists(atPath: planted.path))
    }

    func testSymlinkToDownloadsIsRefused() async throws {
        try FileManager.default.createSymbolicLink(at: root.appendingPathComponent("link"), withDestinationURL: downloads)
        try FileManager.default.createSymbolicLink(
            at: root.appendingPathComponent("filelink.txt"),
            withDestinationURL: downloads.appendingPathComponent("secret.txt"))
        let workspace = AgentWorkspace(root: root)
        await assertRefused({ try await workspace.read(path: "link/secret.txt", length: 10) }, "read via link")
        await assertRefused({ try await workspace.list(path: "link") }, "list via link")
        await assertRefused({ try await workspace.write(path: "link/x.txt", content: "x") }, "write via link")
        await assertRefused({ try await workspace.read(path: "filelink.txt", length: 10) }, "read via file link")
    }

    func testListNeverShowsDownloads() async throws {
        try FileManager.default.createDirectory(at: root.appendingPathComponent("results"), withIntermediateDirectories: true)
        try Data("r".utf8).write(to: root.appendingPathComponent("results/r.txt"))
        try FileManager.default.createSymbolicLink(at: root.appendingPathComponent("link"), withDestinationURL: downloads)
        let workspace = AgentWorkspace(root: root)
        let flat = try await workspace.list().entries.map(\.path)
        let deep = try await workspace.list(recursive: true).entries.map(\.path)
        for paths in [flat, deep] {
            XCTAssertFalse(paths.contains { $0.lowercased().hasPrefix("downloads") }, "\(paths)")
            XCTAssertTrue(paths.contains("note.txt"))
        }
        XCTAssertTrue(deep.contains("results/r.txt"))
    }

    func testWriteSucceedsWithDownloadsOverTheCapAndFolderSizeSkipsIt() async throws {
        let big = Data(count: 600)
        try big.write(to: downloads.appendingPathComponent("big.bin"))
        let workspace = AgentWorkspace(root: root, limits: .init(maxTotalBytes: 100))
        _ = try await workspace.write(path: "fits.txt", content: "hello")
        let total = await workspace.totalSize()
        XCTAssertEqual(total, 2 + 5)
        XCTAssertEqual(SettingsWorkspaceRow.folderSize(root), 2 + 5)
    }
}
