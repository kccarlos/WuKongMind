import SwiftUI
import XCTest
@testable import WukongMind

/// Measures the speed gates of docs/wukongmind/design-scripts-page.md ("speed gates") on the seeded fixture
/// (`ScriptSeedGenerator`: 100 sites, 300 scripts, 5 old versions each).
///
/// Every number is printed as a `PERF<tab>case<tab>metric<tab>value` line. A gate today's code misses is wrapped
/// in a strict `XCTExpectFailure`: the test passes while the number is over the gate and fails once a later task
/// meets it, so that task removes the wrapper. A gate with nothing to measure yet is measure-only.
/// Time limits live only here. CI skips this suite (scripts/ci/run-tests.sh): run it on a quiet Mac mini (load under 8) with
/// `scripts/remote-test.sh -only-testing:WukongMindTests/ScriptsSpeedTests`.
@MainActor
final class ScriptsSpeedTests: XCTestCase {
    private var root: URL!
    private var windows: [UIWindow] = []
    private var apps: [AppModel] = []

    override func setUpWithError() throws {
        try super.setUpWithError()
        root = FileManager.default.temporaryDirectory
            .appendingPathComponent("ScriptsSpeedTests-\(UUID().uuidString)", isDirectory: true)
    }

    override func tearDownWithError() throws {
        windows.forEach { $0.isHidden = true; $0.rootViewController = nil }
        windows.removeAll()
        apps.removeAll()
        try? FileManager.default.removeItem(at: root)
        try super.tearDownWithError()
    }

    // MARK: Fixture

    /// An app whose script store opens `<root>/<name>/Scripts`, as the app does beside its state file, with the
    /// browser showing a page of site 7 (so every all-site script and the scripts of that site match it).
    private func makeApp(_ spec: ScriptSeedGenerator.Spec, name: String) throws -> AppModel {
        let base = root.appendingPathComponent(name, isDirectory: true)
        try ScriptSeedGenerator.build(into: base.appendingPathComponent("Scripts", isDirectory: true), spec: spec, seed: 42)
        // A browser that starts unloaded already shows the URL and allocates no web view.
        let browser = ForumBrowserModel(
            startsUnloaded: true,
            restoredURL: URL(string: "https://\(ScriptSeedGenerator.host(7))/t/1")!,
            restoredTitle: "Seed page"
        )
        let app = AppModel(store: PersistentStore(fileURL: base.appendingPathComponent("state.json")), browser: browser)
        app.suppressesPersistence = true
        apps.append(app)
        return app
    }

    private func medianMilliseconds(runs: Int, _ body: () -> Void) -> Double {
        body()
        let samples = (0..<runs).map { _ -> Double in
            let start = DispatchTime.now().uptimeNanoseconds
            body()
            return Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000
        }
        return samples.sorted()[samples.count / 2]
    }

    private func record(_ name: String, _ metric: String, _ value: Double) {
        print("PERF\t\(name)\t\(metric)\t\(String(format: "%.3f", value))")
    }

    // MARK: Gates

    /// Gate: the toolbar badge costs 0.1 ms or less with 300 scripts, near what it costs with 10.
    func testToolbarBadgeCostWithThreeHundredScripts() throws {
        let small = try makeApp(.small, name: "small")
        let full = try makeApp(.full, name: "full")
        XCTAssertGreaterThan(full.toolbarScriptBadgeSummary.count, small.toolbarScriptBadgeSummary.count)
        // The 10-script number is context only: it sits on the gate's own noise floor, so it is not asserted.
        let smallMs = medianMilliseconds(runs: 50) { _ = small.toolbarScriptBadgeSummary }
        let fullMs = medianMilliseconds(runs: 50) { _ = full.toolbarScriptBadgeSummary }
        record("badge", "scripts_10_median_ms", smallMs)
        record("badge", "scripts_300_median_ms", fullMs)
        XCTExpectFailure("Gate not met yet: every @match is recompiled on each call (design 'rules compiled once')") {
            XCTAssertLessThanOrEqual(fullMs, 0.1)
        }
    }

    /// Gate: ScriptStore takes 1 ms or less of the main thread at launch (today it reads every file and old version).
    func testScriptStoreLaunchTimeOnTheMainThread() throws {
        let scripts = root.appendingPathComponent("launch/Scripts", isDirectory: true)
        try ScriptSeedGenerator.build(into: scripts, spec: .full, seed: 42)
        let ms = medianMilliseconds(runs: 5) { _ = ScriptStore(directoryURL: scripts) }
        record("launch", "script_store_init_300_median_ms", ms)
        XCTExpectFailure("Gate not met yet: init reads all 300 scripts, 1,500 old versions and hashes the libraries") {
            XCTAssertLessThanOrEqual(ms, 1)
        }
    }

    /// Gate: the scripts page shows its first rows within 100 ms (`-dc-perf-probe` standard of the history page).
    /// Today: `ScriptManagerView` builds the page from the full list, to the first layout pass.
    func testScriptsPageTimeToFirstRows() throws {
        let app = try makeApp(.full, name: "page")
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        // A fresh window and hosting controller each time; the first (warm-up) run pays SwiftUI's one-time costs.
        func openPage() -> Double {
            let window = scene.map(UIWindow.init(windowScene:)) ?? UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
            window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
            windows.append(window)
            let start = DispatchTime.now().uptimeNanoseconds
            let host = UIHostingController(rootView: NavigationStack { ScriptManagerView(app: app) })
            window.rootViewController = host
            window.isHidden = false
            host.view.layoutIfNeeded()
            let ms = Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000
            let rows = DrawerPerformanceTests.descendants(of: host.view, as: UICollectionView.self).first?.visibleCells.count ?? 0
            XCTAssertGreaterThan(rows, 0, "no row was laid out")
            return ms
        }
        _ = openPage()
        let ms = (0..<5).map { _ in openPage() }.sorted()[2]
        record("page", "first_rows_300_median_ms", ms)
        XCTExpectFailure("Gate not met yet: the page lays out all 300 scripts under 100 site headers on open") {
            XCTAssertLessThanOrEqual(ms, 100)
        }
    }

    /// Gate: a search keystroke costs 4 ms or less of the main thread: the page's layout for the applied text,
    /// as it recomputes them when the debounced text lands (and in the worst case, the Needs attention filter).
    func testSearchKeystrokeCostWithThreeHundredScripts() throws {
        let app = try makeApp(.full, name: "search")
        let importer = app.scriptImporter
        // As the page builds it: with the browser's page, so Current site is matched against all 300 scripts.
        let model = ScriptsPageModel(store: app.scriptStore, hasUpdate: { importer.availableUpdate(for: $0) != nil }, currentURL: { app.currentBrowserScriptURL })
        XCTAssertEqual(model.layout.sites.count, 101)
        XCTAssertNotNil(model.layout.currentSite, "the seeded page matches scripts, so the match pass runs")
        var typed = ""
        var samples: [Double] = []
        for key in "seed script quote" {
            typed.append(key)
            model.query = typed
            let start = DispatchTime.now().uptimeNanoseconds
            _ = model.layout
            samples.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
        }
        let keystrokeMs = samples.sorted()[samples.count / 2]
        model.query = ""
        model.filter = .needsAttention
        let filterMs = medianMilliseconds(runs: 20) { _ = model.layout }
        record("search", "keystroke_300_median_ms", keystrokeMs)
        model.filter = .all
        let openMs = medianMilliseconds(runs: 20) { _ = model.layout }
        record("search", "needs_attention_300_median_ms", filterMs)
        record("page", "unfiltered_layout_300_median_ms", openMs)
        XCTAssertLessThanOrEqual(keystrokeMs, 4)
        XCTAssertLessThanOrEqual(filterMs, 4)
    }
}
