import WebKit
import XCTest
@testable import WukongMind

/// The extension's page actions in the app: the real tools in a real WKWebView on local pages.
@MainActor
final class PageActionsTests: XCTestCase {
    private func scroll(_ page: PageActionPage, _ arguments: [String: JSONValue]) async throws -> ToolDispatchResult {
        try await ToolRegistry(tools: [ToolRegistry.makeScrollTool(bridge: page.bridge)]).dispatch(toolName: "scroll", arguments: arguments)
    }

    // MARK: The shared table

    func testToolsAreDeclaredAsInTheExtension() async throws {
        let page = try await PageActionPage("")
        defer { page.close() }
        let built = (ToolRegistry.pageTools(bridge: page.bridge, workspace: nil) + ToolRegistry.pageActionTools()).map(\.definition)
        for row in try PageActionCases.load().tools {
            let tool = try XCTUnwrap(built.first { $0.name == row.name }, row.name)
            let expected = row.appLeavesOut.reduce(row.description) { $0.replacingOccurrences(of: $1, with: "") }
            XCTAssertEqual(tool.description, expected, row.name)
            if let schema = row.inputSchema { XCTAssertEqual(JSONValue.object(tool.inputSchema), .object(schema), row.name) }
        }
    }

    func testInteractiveReadRows() async throws {
        for row in try PageActionCases.load().reads {
            let page = try await PageActionPage(row.html)
            let content = try await page.read()
            page.close()
            for text in row.shows { XCTAssertTrue(content.contains(text), "\(row.name): no \(text) in\n\(content)") }
            for text in row.hides { XCTAssertFalse(content.contains(text), "\(row.name): \(text) in\n\(content)") }
        }
    }

    // MARK: Who can reach the script

    func testNeitherThePageNorRunJSSeesTheScriptOrItsRefs() async throws {
        let page = try await PageActionPage("<button>Save</button>")
        defer { page.close() }
        _ = try await page.read()
        let look = """
        const names = Object.getOwnPropertySymbols(globalThis).concat(Object.getOwnPropertySymbols(document)).map(String);
        return names.filter(n => n.includes("wukongmind.page")).length + "/" + typeof globalThis[Symbol.for("wukongmind.pageActions.v1")];
        """
        let fromPage = try await page.page(look) as? String
        XCTAssertEqual(fromPage, "0/undefined")
        let fromRunJS = try await page.bridge.runAgentJS(code: look, environment: .isolated, timeout: 5)
        XCTAssertEqual(fromRunJS.valueJSON, "\"0/undefined\"")
    }

    func testAPageCannotStandInForTheScriptOrTheDocument() async throws {
        let page = try await PageActionPage("""
        <img name="body" alt=""><form id="chrome"></form><button>Real button</button>
        <script>
        globalThis[Symbol.for("wukongmind.pageActions.v1")] = () => JSON.stringify({ content: "FAKE", summary: "FAKE" });
        Document.prototype.querySelector = () => null;
        JSON.parse = () => ({}); JSON.stringify = () => "FAKE";
        </script>
        """)
        defer { page.close() }
        let content = try await page.read()
        XCTAssertFalse(content.contains("FAKE"))
        XCTAssertTrue(content.contains("Real button"), content)
    }

    // MARK: scroll

    private static let long = (1...80).map { "<p style=\"height:60px\">Row \($0)</p>" }.joined()

    func testScrollMovesThePageAndSaysWhere() async throws {
        let page = try await PageActionPage(Self.long)
        defer { page.close() }
        let down = try await scroll(page, ["direction": .string("down")])
        XCTAssertFalse(down.isError, down.output)
        XCTAssertTrue(down.output.hasPrefix("scrolled: down "), down.output)
        XCTAssertTrue(down.output.contains("reached the end: no"), down.output)
        let y = try await page.page("return window.scrollY") as? Double ?? 0
        XCTAssertGreaterThan(y, 300)
        let end = try await scroll(page, ["direction": .string("down"), "amount": .string("to_end")])
        XCTAssertTrue(end.output.contains("reached the end: yes"), end.output)
        let top = try await scroll(page, ["direction": .string("up"), "amount": .string("to_top")])
        XCTAssertTrue(top.output.contains("reached the top: yes"), top.output)
    }

    func testScrollMovesAContainerByItsRefAndSeesNewContent() async throws {
        let page = try await PageActionPage("""
        <div id="list" style="height:200px;overflow-y:auto">\(Self.long)</div>
        <script>
        const list = document.getElementById("list");
        list.addEventListener("scroll", () => list.insertAdjacentHTML("beforeend", "<p>More</p>"), { once: true });
        </script>
        """)
        defer { page.close() }
        let ref = try await page.ref("scrolls:")
        let result = try await scroll(page, ["direction": .string("down"), "ref": .int(Int64(ref))])
        XCTAssertTrue(result.output.contains("on the container (ref \(ref))"), result.output)
        XCTAssertTrue(result.output.contains("new content: yes"), result.output)
        let top = try await page.page("return window.scrollY") as? Double
        XCTAssertEqual(top, 0)
    }

    func testARefNeedsAReadOfThisDocument() async throws {
        let box = "<div style=\"height:200px;overflow-y:auto\">\(Self.long)</div>"
        let page = try await PageActionPage(box)
        defer { page.close() }
        let early = try await scroll(page, ["direction": .string("down"), "ref": .int(1)])
        XCTAssertTrue(early.isError)
        XCTAssertTrue(early.output.contains("UNKNOWN_REF"), early.output)
        let ref = try await page.ref("scrolls:")
        try await page.load(box)
        let stale = try await scroll(page, ["direction": .string("down"), "ref": .int(Int64(ref))])
        XCTAssertTrue(stale.isError)
        XCTAssertTrue(stale.output.contains("STALE_REF"), stale.output)
    }

    func testTheModelCannotNameTheDocumentItself() async throws {
        let page = try await PageActionPage(Self.long)
        defer { page.close() }
        let result = try await scroll(page, ["direction": .string("down"), "scope": .string("made-up")])
        XCTAssertTrue(result.isError)
        XCTAssertTrue(result.output.contains("unknown parameter 'scope'"), result.output)
    }

    func testOtherTabsAreNotReadWithRefs() {
        XCTAssertFalse(PageReadMode.forOtherTabs.contains(.interactive))
        XCTAssertTrue(PageReadMode.allCases.contains(.interactive))
    }

    // MARK: Asks nothing

    func testScrollIsAReadForEverySafetyCheck() {
        XCTAssertTrue(YourStep.exempt.contains("scroll"))
        let context = CrossSiteJudge.Context(pageURL: "https://shop.example/a", readBeyondPage: true)
        XCTAssertFalse(CrossSiteJudge.leavesPageSite(
            tool: "scroll", args: ["direction": .string("down")], targets: ["https://shop.example/a"], context: context
        ))
    }
}
