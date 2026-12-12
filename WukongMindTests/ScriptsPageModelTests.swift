import XCTest
@testable import WukongMind

/// The scripts page's search and All / On / Needs attention filter (docs/wukongmind/design-scripts-page.md).
@MainActor
final class ScriptsPageModelTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("ScriptsPageModelTests-\(UUID().uuidString)", isDirectory: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    /// Seed ids: 0 runs on all sites, 1 and 2 provide tools, 3 and 4 were turned off after errors, the rest are plain.
    private func makeModel(scripts: Int, updated: Set<String> = []) throws -> (ScriptsPageModel, ScriptStore) {
        let spec = ScriptSeedGenerator.Spec(sites: scripts, scripts: scripts, allSites: 1, withTools: 2, failing: 2, oldVersions: 0, withRequire: 0)
        let url = directory.appendingPathComponent("Scripts", isDirectory: true)
        try ScriptSeedGenerator.build(into: url, spec: spec, seed: 1)
        let store = ScriptStore(directoryURL: url)
        return (ScriptsPageModel(store: store, hasUpdate: { updated.contains($0) }), store)
    }

    private func ids(_ model: ScriptsPageModel) -> [String] {
        model.groups.flatMap(\.scripts).map(\.id).sorted()
    }

    func testSearchFindsNameRuleDescriptionAndToolName() {
        var script = UserScript(id: "s", name: "Fold Quotes", matchRules: ["https://Forum.example.org/t/*"])
        script.metadata.lines.append(.init(key: "@description", value: "Collapses long replies"))
        script.metadata.setProvides(["read_topic"])
        let rows: [(text: String, found: Bool)] = [
            ("fold", true), ("QUOTES", true), ("forum.example.org", true), ("replies", true), ("read_topic", true),
            ("fóld", true), ("dark", false), ("example.com", false),
        ]
        for row in rows {
            XCTAssertEqual(ScriptsPageModel.matches(script, text: row.text), row.found, row.text)
        }
    }

    func testFilterKeepsOnAndNeedsAttentionScriptsAndCombinesWithSearch() throws {
        let (model, store) = try makeModel(scripts: 12, updated: ["seed-0009"])
        store.recordError(scriptID: "seed-0007", message: "boom")
        XCTAssertEqual(ids(model).count, 12)

        model.filter = .on
        XCTAssertEqual(ids(model), (0..<12).map(ScriptSeedGenerator.scriptID).filter { !["seed-0003", "seed-0004"].contains($0) })

        model.filter = .needsAttention
        XCTAssertEqual(ids(model), ["seed-0003", "seed-0004", "seed-0007", "seed-0009"])
        XCTAssertEqual(model.needsAttentionCount, 4)

        model.query = " script 7 "
        XCTAssertEqual(ids(model), ["seed-0007"])
        model.filter = .all
        model.query = "list_latest"
        XCTAssertEqual(ids(model), ["seed-0001", "seed-0002"])
        model.query = "nothing like this"
        XCTAssertTrue(model.groups.isEmpty)
    }

    func testFilterIsHiddenAndIgnoredUnderEightScripts() throws {
        let (few, _) = try makeModel(scripts: 7)
        few.filter = .needsAttention
        XCTAssertFalse(few.showsFilter)
        XCTAssertEqual(ids(few).count, 7)
    }
}
