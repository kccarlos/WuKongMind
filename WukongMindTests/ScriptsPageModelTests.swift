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
    private func makeModel(scripts: Int, updated: Set<String> = [], currentURL: URL? = nil) throws -> (ScriptsPageModel, ScriptStore) {
        let spec = ScriptSeedGenerator.Spec(sites: scripts, scripts: scripts, allSites: 1, withTools: 2, failing: 2, oldVersions: 0, withRequire: 0)
        let url = directory.appendingPathComponent("Scripts", isDirectory: true)
        try ScriptSeedGenerator.build(into: url, spec: spec, seed: 1)
        let store = ScriptStore(directoryURL: url)
        return (ScriptsPageModel(store: store, hasUpdate: { updated.contains($0) }, currentURL: { currentURL }), store)
    }

    private func ids(_ model: ScriptsPageModel) -> [String] {
        Set(model.layout.sites.flatMap(\.scripts).map(\.id)).sorted()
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
        XCTAssertTrue(model.layout.isEmpty)
    }

    func testFilterIsHiddenAndIgnoredUnderEightScripts() throws {
        let (few, _) = try makeModel(scripts: 7)
        few.filter = .needsAttention
        XCTAssertFalse(few.showsFilter)
        XCTAssertEqual(ids(few).count, 7)
    }

    /// A script is listed under every site it matches; All sites comes first; the order is recently used or A-Z.
    func testSitesListEveryMatchedSiteAllSitesFirstRecentlyUsedOrAlphabetical() throws {
        let store = ScriptStore(directoryURL: directory)
        try store.create(id: "everywhere", name: "Readable spacing", matchRules: ["*://*/*"], css: "body { line-height: 1.6; }")
        try store.create(id: "two-sites", name: "Zebra quotes", matchRules: ["https://b.example.org/*", "https://a.example.org/t/*", "https://b.example.org/u/*"], js: "void 0;")
        try store.create(id: "wildcard", name: "Alpha helper", matchRules: ["*://*.example.net/*"], js: "void 0;")
        try store.create(id: "b-only", name: "Alpha quotes", matchRules: ["https://b.example.org/*"], js: "void 0;")
        let model = ScriptsPageModel(store: store, hasUpdate: { _ in false })

        model.siteOrder = .alphabetical
        XCTAssertEqual(model.layout.sites.map(\.host), [nil, "*.example.net", "a.example.org", "b.example.org"])
        XCTAssertEqual(model.layout.sites.map { $0.scripts.map(\.id) }, [["everywhere"], ["wildcard"], ["two-sites"], ["b-only", "two-sites"]])

        store.noteExecuted(scriptID: "wildcard", at: Date(timeIntervalSince1970: 100))
        store.noteExecuted(scriptID: "two-sites", at: Date(timeIntervalSince1970: 200))
        model.siteOrder = .recentlyUsed
        XCTAssertEqual(model.layout.sites.map(\.host), [nil, "a.example.org", "b.example.org", "*.example.net"])
    }

    /// Current site (the scripts matching the page, on or off) and Needs attention are pinned above the sites, and
    /// leave while searching or filtering and when the home page is shown; on an unrelated page only all-sites scripts match.
    func testCurrentSiteAndNeedsAttentionArePinnedOnTop() throws {
        let page = URL(string: "https://\(ScriptSeedGenerator.host(5))/t/1")!
        let (model, store) = try makeModel(scripts: 12, updated: ["seed-0009"], currentURL: page)
        store.recordError(scriptID: "seed-0007", message: "boom")

        let layout = model.layout
        XCTAssertEqual(layout.currentSite?.host, ScriptSeedGenerator.host(5))
        XCTAssertEqual(layout.currentSite?.scripts.map(\.id), store.sortedMatchingScripts(for: page).map(\.id))
        XCTAssertTrue(layout.currentSite?.scripts.contains { $0.id == "seed-0000" } == true, "an all-sites script matches the page")
        XCTAssertEqual(layout.needsAttention.map(\.id), ["seed-0003", "seed-0004", "seed-0007", "seed-0009"])
        XCTAssertFalse(layout.sites.isEmpty)

        model.query = "seed"
        XCTAssertNil(model.layout.currentSite)
        XCTAssertTrue(model.layout.needsAttention.isEmpty)

        let (home, _) = try makeModel(scripts: 12)
        XCTAssertNil(home.layout.currentSite)
        let (none, _) = try makeModel(scripts: 12, currentURL: URL(string: "https://unrelated.example.net/")!)
        XCTAssertEqual(none.layout.currentSite?.scripts.map(\.id), ["seed-0000"])
    }
}
