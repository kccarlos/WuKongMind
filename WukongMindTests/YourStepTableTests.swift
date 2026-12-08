import Foundation
import WebKit
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// The shared Your step table (Extension/test/fixtures/your-step-cases.json, the file the extension's vitest reads too)
/// run through the Swift port: the http_request, navigate, page_tool_call, link (open_link) and page-free rows, and the
/// run_js rows that do not depend on the code check (that comes with codeStep and the plain-read allowlist).
@MainActor
final class YourStepTableTests: XCTestCase {
    #if canImport(WukongMind)
    private struct Row: Decodable {
        struct Context: Decodable {
            let pageUrl: String
            let liveUrls: [String]?
            let target: String?
            let readBeyondPage: Bool?
        }

        let label: String
        let tool: String
        let args: [String: JSONValue]
        let context: Context
        let kind: String?
    }

    private struct Table: Decodable {
        let ordinary: [Row]
        let onPage: [Row]
    }

    private func loadTable() throws -> Table {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: root.appendingPathComponent("Extension/test/fixtures/your-step-cases.json"))
        return try JSONDecoder().decode(Table.self, from: data)
    }

    /// The extension's click rows are the iOS link rows: open_link follows a link by its words and href.
    private func tool(of row: Row) -> String { row.tool == "click" ? BrowseToolName.openLink : row.tool }

    private func kind(of row: Row) -> YourStepKind? {
        YourStep.of(
            tool: tool(of: row),
            args: row.args,
            context: YourStepContext(
                pageURL: row.context.pageUrl,
                liveURLs: row.context.liveUrls ?? [],
                target: row.context.target,
                readBeyondPage: row.context.readBeyondPage ?? false
            )
        )
    }

    /// The run_js rows that wait for the code check (every "ordinary" run_js row) and for the plain-read allowlist
    /// (these four reads on a checkout page: until it lands, run_js on such a page is handed over).
    private static let waitForPlainReadAllowlist: Set<String> = [
        "read a checkout page", "read the total on a checkout page", "read item names on a checkout page", "a commented read on a checkout page"
    ]

    func testTheSharedTableRowsPassInSwift() throws {
        let table = try loadTable()
        var ran: [String: Int] = [:]
        var skipped = 0
        for (row, isOrdinary) in table.ordinary.map({ ($0, true) }) + table.onPage.map({ ($0, false) }) {
            if row.tool == "run_js", isOrdinary || Self.waitForPlainReadAllowlist.contains(row.label) {
                skipped += 1
                continue
            }
            let expected = try row.kind.map { try XCTUnwrap(YourStepKind(rawValue: $0), "\(row.label): unknown kind \($0)") }
            XCTAssertEqual(kind(of: row), expected, "\(row.tool): \(row.label)")
            ran[tool(of: row), default: 0] += 1
        }
        for name in ["http_request", "navigate", "page_tool_call", BrowseToolName.openLink, "tabs", "read_page", "run_js"] {
            XCTAssertGreaterThan(ran[name] ?? 0, 0, "no \(name) rows ran")
        }
        XCTAssertGreaterThan(ran[BrowseToolName.openLink] ?? 0, 40)
        XCTAssertEqual(skipped, table.ordinary.filter { $0.tool == "run_js" }.count + Self.waitForPlainReadAllowlist.count)
    }

    func testALinkIsJudgedByItsWordsAndItsAddress() {
        let context = { (words: String, href: String) in
            YourStepContext(pageURL: "https://shop.example.com/products", target: YourStep.linkTarget(words: words, href: href))
        }
        let step = { (words: String, href: String) in YourStep.of(tool: BrowseToolName.openLink, args: [:], context: context(words, href)) }
        XCTAssertEqual(step("Agree and continue", "https://shop.example.com/next"), .permission)
        XCTAssertEqual(step("Go on", "/checkout/confirm"), .payment)
        XCTAssertEqual(step("Forgot password", "/help"), .password)
        XCTAssertNil(step("Read the article", "https://shop.example.com/a/1"))
        // The same link on a checkout page is the person's step; open_page and the other browse tools are not.
        let onCheckout = YourStepContext(pageURL: "https://shop.example.com/checkout", target: YourStep.linkTarget(words: "Terms", href: "/terms"))
        XCTAssertEqual(YourStep.of(tool: BrowseToolName.openLink, args: [:], context: onCheckout), .payment)
        for name in [BrowseToolName.openPage, BrowseToolName.open, BrowseToolName.move, BrowseToolName.focus, BrowseToolName.readPost] {
            XCTAssertNil(YourStep.of(tool: name, args: [:], context: onCheckout), name)
        }
    }

    // MARK: Every tool that acts on a page

    /// Why a tool in the registry has no table rows: it never acts on a page, or it is judged elsewhere.
    private static let neverActs: [String: String] = [
        "inject_css": "Local styling the person can undo by reloading; nothing leaves the browser.",
        "reload_page": "Reloads the page like the reload button; nothing is sent that the page did not already send.",
        "wait_for": "Waits for a selector or a delay; reads the page.",
        "screenshot": "Reads the page as an image.",
        "network_log": "Reads the requests the page made.",
        "file_read": "The Agent's own workspace, not a site.",
        "file_write": "The Agent's own workspace, not a site.",
        "file_list": "The Agent's own workspace, not a site.",
        "cookies_get": "Reads cookies and asks on its own every time.",
        "script_save": "Saves a userscript for later; the shared review sheet asks first. The script runs on pages the person visits.",
        "script_update": "Changes a saved userscript; the review sheet asks first.",
        "script_delete": "Deletes a saved userscript.",
        "script_list": "Lists saved userscripts.",
        "script_read": "Reads a saved userscript.",
        "search_forum": "Reads a forum through its API or a learned reader.",
        "search_comments": "Reads a forum through its API or a learned reader.",
        "list_latest": "Reads a forum through its API or a learned reader.",
        "read_topic": "Reads a forum thread.",
        "summarize_topic": "Reads and summarizes a thread.",
        "read_aloud": "Speaks a thread.",
        "watch_topic": "Follows a thread in the app.",
        "notify": "A local notification; asks on its own.",
        "page_tools_list": "Lists the page's tools; reads.",
        "site_learning_report": "Reports what the Agent learned about a site; reads.",
        BrowseToolName.openPage: "Opens or searches in the reader's page like navigate; nothing on a page is pressed.",
        BrowseToolName.open: "Opens a forum topic like navigate.",
        BrowseToolName.move: "Moves the reader between posts.",
        BrowseToolName.focus: "Narrows which posts show.",
        BrowseToolName.readPost: "Reads a post."
    ]

    /// The text Agent's and the voice session's tools that act on a page (or open one).
    private static let pageActing: Set<String> = [
        "run_js", "page_tool_call", "http_request", "navigate",
        BrowseToolName.openPage, BrowseToolName.openLink, BrowseToolName.open, BrowseToolName.move, BrowseToolName.focus, BrowseToolName.readPost
    ]

    func testEveryToolTheAppRegistersHasTableRowsOrAReasonItNeverActs() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("YourStepCoverage-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let store = PersistentStore(fileURL: dir.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        let app = AppModel(store: store, forumService: WordPressFixtureSite(commentCount: 1).service(), sites: SiteRegistry.standard, aiService: StateAIStub())
        let tab = app.tabs.currentTab
        let text = ToolRegistry.m3(context: AgentToolContext(
            bridge: tab.browser.agentBridge,
            workspace: app.agentWorkspace,
            scriptStore: app.scriptStore,
            settings: AgentToolSettings(supportsImageInput: true),
            network: tab.httpClient,
            confirmations: tab.confirmations,
            capabilities: app.capabilityToolContext,
            pageTools: PageToolContext(bridge: PageToolBridge(webView: WKWebView(frame: .zero), isEnabled: true), scriptStore: app.scriptStore),
            tabs: TabsToolContext(tabs: app.tabs, sourceTabID: tab.id)
        ))
        let voice = app.voiceToolRegistry(browse: BrowseToolContext(navigator: nil, site: VoiceSite(adapter: DiscourseAdapter())))
        let registered = Set((text.definitions + voice.definitions).map(\.name))

        // Non-vacuous: the registries really declare every page-acting tool, so a dropped context cannot hide one.
        XCTAssertEqual(Self.pageActing.subtracting(registered), [], "page-acting tools missing from the registries")

        let table = try loadTable()
        let withRows = Set((table.ordinary + table.onPage).map(tool(of:)))
        let unaccounted = registered.subtracting(withRows).subtracting(Self.neverActs.keys)
        XCTAssertEqual(unaccounted, [], "a tool that may act on a page needs rows in your-step-cases.json or a written reason in neverActs")
        XCTAssertEqual(Set(Self.neverActs.keys).subtracting(registered), [], "neverActs lists a tool the app no longer registers")
        XCTAssertTrue(Self.neverActs.values.allSatisfy { $0.count > 10 })
        // A tool with a written reason is never handed over, even on a checkout page.
        let checkout = YourStepContext(pageURL: "https://shop.example.com/checkout")
        for name in Self.neverActs.keys {
            XCTAssertNil(YourStep.of(tool: name, args: [:], context: checkout), "\(name) is handed over on a checkout page")
        }
    }
    #endif
}
