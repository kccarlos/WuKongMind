import XCTest
@testable import WukongMind

/// Proves the seeded scripts fixture: the design's counts load through the real `ScriptStore`, and the
/// same seed gives the same files.
@MainActor
final class ScriptSeedGeneratorTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("ScriptSeedGeneratorTests-\(UUID().uuidString)", isDirectory: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    func testFullSeedLoadsWithTheDesignCounts() throws {
        try ScriptSeedGenerator.build(into: directory.appendingPathComponent("Scripts"), spec: .full, seed: 1)
        let store = ScriptStore(directoryURL: directory.appendingPathComponent("Scripts"))
        let scripts = store.scripts
        XCTAssertEqual(scripts.count, 300)
        XCTAssertEqual(scripts.filter(\.isAllSitesRule).count, 20)
        XCTAssertEqual(scripts.filter { !$0.metadata.provides.isEmpty }.count, 30)
        XCTAssertEqual(scripts.filter { !$0.isEnabled }.count, 10)
        XCTAssertEqual(scripts.filter { !$0.metadata.requireURLs.isEmpty }.count, 10)
        XCTAssertTrue(scripts.allSatisfy { $0.versions.count == 5 && $0.version == 6 })
        let hosts = Set(scripts.flatMap(\.matchRules).compactMap { try? MatchPattern.parse($0).managerHostLabel })
        XCTAssertEqual(hosts.count, 100)
        // The pinned libraries verify on load, so only the 10 failing scripts are off.
        XCTAssertEqual(scripts.filter(\.isEnabled).count, 290)
    }

    func testSameSeedGivesSameFilesAndAnotherSeedDoesNot() throws {
        func dump(_ name: String, seed: UInt64) throws -> [String: String] {
            let url = directory.appendingPathComponent(name)
            try ScriptSeedGenerator.build(into: url, spec: .small, seed: seed)
            let files = try FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: nil)
            return Dictionary(uniqueKeysWithValues: try files.map { ($0.lastPathComponent, try String(contentsOf: $0, encoding: .utf8)) })
        }
        let a = try dump("a", seed: 7)
        XCTAssertEqual(a, try dump("b", seed: 7))
        XCTAssertNotEqual(a, try dump("c", seed: 8))
    }
}
