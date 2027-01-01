import WebKit
import XCTest
@testable import WukongMind

/// `click`, `type` and `select_option` in the app: the real registry, the real cards' gate and the real page script in a
/// WKWebView on local pages. The tools need iOS 27; below it they are not offered.
@MainActor
final class PageActionToolsTests: XCTestCase {
    /// Records what reaches the element with id `t`, so "nothing was sent" can be checked.
    private static let witness = """
    <script>
    window.seen = [];
    for (const type of ["pointerdown", "mousedown", "click", "keydown", "input", "change", "submit"]) {
      document.addEventListener(type, e => { seen.push(type); if (type === "submit") e.preventDefault(); }, true);
    }
    </script>
    """
    private static let shop = "https://shop.fixture.local/page"

    private struct Rig {
        let page: PageActionPage
        let registry: ToolRegistry
        let gate: AgentConfirmationGate
        let run: AgentRunCrossSiteState
        var audit: () -> [String]
    }

    override func setUp() async throws {
        guard #available(iOS 27.0, *) else { throw XCTSkip("the page actions need iOS 27") }
    }

    private func makeRig(_ body: String, url: String = shop, asks: Bool = true, size: CGSize = CGSize(width: 390, height: 700)) async throws -> Rig {
        let page = try await PageActionPage(body + Self.witness, url: url, size: size)
        addTeardownBlock { @MainActor in page.close() }
        let gate = AgentConfirmationGate()
        var audit: [String] = []
        gate.onAnswer = { audit.append("\($0)|\($1)|\($2)") }
        let run = AgentRunCrossSiteState(prompt: "", pageURL: url)
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("PageActions-\(UUID().uuidString)", isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        let registry = ToolRegistry.m3(context: AgentToolContext(
            bridge: page.bridge, workspace: nil, scriptStore: ScriptStore(directoryURL: folder),
            settings: AgentToolSettings(confirmBeforeWrites: asks), confirmations: gate, crossSite: { run }
        ))
        return Rig(page: page, registry: registry, gate: gate, run: run, audit: { audit })
    }

    private func call(_ rig: Rig, _ tool: String, _ text: String = "id=\"t\"", _ more: [String: JSONValue] = [:]) async throws -> Task<ToolDispatchResult, Error> {
        let ref = try await rig.page.ref(text)
        return Task { try await rig.registry.dispatch(toolName: tool, arguments: more.merging(["ref": .int(Int64(ref))]) { $1 }) }
    }

    private func nextCard(_ rig: Rig, _ message: String = "", file: StaticString = #filePath, line: UInt = #line) async throws -> AgentConfirmation {
        let deadline = ContinuousClock.now + .seconds(10)
        while ContinuousClock.now < deadline {
            if let first = rig.gate.pending.first { return first }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("no card appeared \(message)", file: file, line: line)
        throw CancellationError()
    }

    /// Runs the call and answers its one card.
    private func perform(
        _ rig: Rig, _ tool: String, _ text: String = "id=\"t\"", _ more: [String: JSONValue] = [:], answer: AgentAnswer = .once,
        beforeAnswer: () async throws -> Void = {}
    ) async throws -> ToolDispatchResult {
        let task = try await call(rig, tool, text, more)
        let card = try await nextCard(rig)
        XCTAssertNil(card.kind, "\(card.question) is not the person's own step")
        try await beforeAnswer()
        rig.gate.resolve(card.id, answer: answer)
        return try await task.value
    }

    private func seen(_ rig: Rig) async throws -> [String] { try await rig.page.page("return window.seen") as? [String] ?? [] }

    // MARK: The shared table

    func testEveryStepOfThePersonIsHandedOverAndEveryOtherActAsks() async throws {
        for row in try PageActionCases.load().judges {
            let rig = try await makeRig(row.html, url: row.url)
            if row.readBeyondPage == true {
                rig.run.record(
                    call: AgentModelToolCall(id: "1", name: "http_request", arguments: ["url": .string("https://elsewhere.other.local/")]),
                    row: BrowserAgentToolCallRow(callID: "1", runID: UUID(), stepNumber: 1, toolName: "http_request", argumentSummary: "", argumentsJSON: "{}", isRunning: false),
                    pageURL: row.url
                )
            }
            var arguments: [String: JSONValue] = row.act == "type" ? ["text": .string("Ada")] : row.act == "select_option" ? ["option": .string("Blue")] : [:]
            if row.submit == true { arguments["submit"] = .bool(true) }
            if row.sends != nil {
                // Asked in its own way: testASendOrADeleteIsShownAsThePageHasIt and the tests after it.
                try await checkSend(row, rig, arguments)
                rig.page.close()
                continue
            }
            let task = try await call(rig, row.act, "id=\"t\"", arguments)
            let card = try await nextCard(rig, row.name)
            XCTAssertEqual(card.kind?.rawValue, row.step, row.name)
            XCTAssertEqual(card.sendsTo != nil, row.step == nil && row.leaves, row.name)
            if row.step == nil {
                XCTAssertEqual(card.offersGrant, !row.grantSite.isEmpty, row.name)
                if row.leaves, let receivers = row.receivers { XCTAssertEqual(card.sendsTo, receivers.first, row.name) }
            }
            if card.kind == nil { rig.gate.resolve(card.id, answer: .deny) } else { rig.gate.resolve(card.id, allow: true) }
            let result = try await task.value
            XCTAssertEqual(result.handedOver, row.step != nil, row.name)
            let events = try await seen(rig)
            XCTAssertEqual(events, [], "\(row.name): nothing may reach the page")
            rig.page.close()
        }
    }

    /// A send or a delete: a card with the page's own words and no grant, or the person's step when the page doesn't say
    /// to whom or what. Enter never sends.
    private func checkSend(_ row: PageActionCases.Judge, _ rig: Rig, _ arguments: [String: JSONValue]) async throws {
        let facts = try await rig.page.bridge.sendFacts(ref: try await rig.page.ref("id=\"t\""))
        let task = try await call(rig, row.act, "id=\"t\"", arguments)
        if row.act == "type" {
            let result = try await task.value
            XCTAssertEqual(result.output, PageActionGate.pressSendMessage, row.name)
        } else {
            let card = try await nextCard(rig, row.name)
            if case .found(let target) = facts.target, case .found(let text) = facts.text {
                XCTAssertNil(card.kind, row.name)
                XCTAssertEqual(card.sendsTo, row.leaves ? row.receivers?.first : nil, row.name)
                let question = PageActionWords.question(try XCTUnwrap(row.sends.flatMap(PageActionJudgement.Sends.init)), target)
                // Another site has the heading of its own card: whom and what it is about stand in the card.
                if !row.leaves { XCTAssertEqual(card.question, question, row.name) }
                XCTAssertEqual(card.detail, row.leaves ? "\(question)\n\(text)" : text, row.name)
                XCTAssertFalse(card.offersGrant, row.name)
                rig.gate.resolve(card.id, answer: .deny)
            } else {
                XCTAssertEqual(card.kind, .handover, row.name)
                rig.gate.resolve(card.id, allow: true)
            }
            _ = try await task.value
        }
        let events = try await seen(rig)
        XCTAssertEqual(events, [], "\(row.name): nothing may reach the page")
    }

    func testFactsAreReadFromThePage() async throws {
        for row in try PageActionCases.load().facts {
            let rig = try await makeRig(row.html, url: "https://shop.fixture.local:8443/page")
            let facts = try await rig.page.bridge.sendFacts(ref: try await rig.page.ref("id=\"t\""))
            XCTAssertEqual(facts.host, "shop.fixture.local:8443", row.name)
            XCTAssertEqual(facts.target, row.target.map(PageFact.found) ?? .notFound, row.name)
            XCTAssertEqual(facts.text, row.text.map(PageFact.found) ?? .notFound, row.name)
            rig.page.close()
        }
    }

    // MARK: Real pages

    func testClickRunsThePagesOwnHandlers() async throws {
        let rig = try await makeRig("<button id=\"t\" onclick=\"this.nextSibling.textContent = 'Open'\">Show more</button><p></p>")
        let result = try await perform(rig, "click", "id=\"t\"", ["expect": .object(["text_appears": .string("Open")])])
        XCTAssertFalse(result.isError, result.output)
        XCTAssertTrue(result.output.contains("dispatched: yes"), result.output)
        XCTAssertTrue(result.output.contains("reached: yes"), result.output)
        let events = try await seen(rig)
        XCTAssertEqual(events, ["pointerdown", "mousedown", "click"])
        XCTAssertEqual(rig.audit(), ["click|Click “Show more”?|allowed"])
    }

    func testAClickThatLeavesThePageIsNotAFailure() async throws {
        let rig = try await makeRig("<a id=\"t\" href=\"fixture-page://next/Arrived\">Read on</a>")
        let result = try await perform(rig, "click", "id=\"t\"", ["expect": .object(["url_contains": .string("Arrived")])])
        XCTAssertFalse(result.isError, result.output)
        // The answer comes from the page left behind when that is quicker than the navigation (a slow machine), else from the
        // page it led to. Only the second knows where the click went.
        XCTAssertTrue(result.output.contains("dispatched: yes") || result.output.contains("fixture-page://next/Arrived"), result.output)
        let deadline = ContinuousClock.now + .seconds(60)
        while rig.page.webView.isLoading || rig.page.webView.url?.absoluteString != "fixture-page://next/Arrived" {
            guard ContinuousClock.now < deadline else { return XCTFail("the page never arrived: \(result.output)") }
            try await Task.sleep(for: .milliseconds(10))
        }
        let next = try await rig.page.read()
        XCTAssertTrue(next.contains("fixture-page") || !next.contains("Read on"), next)
    }

    func testTypeReachesAControlledInput() async throws {
        // As React does it: the field's own setter is watched, and a value set through it is no change.
        let rig = try await makeRig("""
        <input id="t" aria-label="Full name"><p id="state"></p>
        <script>
        const field = document.getElementById("t");
        const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        let tracked = "";
        Object.defineProperty(field, "value", { get() { return native.get.call(this); }, set(v) { tracked = v; native.set.call(this, v); } });
        field.addEventListener("input", () => {
          const now = native.get.call(field);
          if (now !== tracked) { tracked = now; document.getElementById("state").textContent = "state:" + now; }
        });
        </script>
        """)
        let result = try await perform(rig, "type", "id=\"t\"", ["text": .string("Ada Lovelace")])
        XCTAssertTrue(result.output.contains("read back matches"), result.output)
        let state = try await rig.page.page("return document.getElementById('state').textContent") as? String
        XCTAssertEqual(state, "state:Ada Lovelace")
        XCTAssertFalse(result.output.contains("Lovelace"), "the receipt never repeats the text")
        XCTAssertFalse(result.argumentsJSON.contains("Lovelace"), result.argumentsJSON)
        XCTAssertFalse(rig.audit().joined().contains("Lovelace"), "the card shows the text, the audit log does not keep it")
    }

    func testTypeReachesAnEditorAndASearchForm() async throws {
        let editor = try await makeRig("<div id=\"t\" contenteditable=\"true\" aria-label=\"Note\"></div>")
        let typed = try await perform(editor, "type", "id=\"t\"", ["text": .string("Pack the tent")])
        XCTAssertTrue(typed.output.contains("read back matches"), typed.output)
        let text = try await editor.page.page("return document.getElementById('t').textContent") as? String
        XCTAssertEqual(text, "Pack the tent")

        let search = try await makeRig("<form action=\"/find\"><input id=\"t\" name=\"q\" aria-label=\"Search\"><button>Find</button></form>")
        let sent = try await perform(search, "type", "id=\"t\"", ["text": .string("tents"), "submit": .bool(true)])
        XCTAssertTrue(sent.output.contains("submitted: yes"), sent.output)
        let events = try await seen(search)
        XCTAssertTrue(events.contains("submit"), "\(events)")
    }

    func testSelectOptionChoosesAndSaysWhenItCannot() async throws {
        let html = "<select id=\"t\" aria-label=\"Colour\"><option value=\"r\">Red</option><option value=\"b\">Blue</option></select>"
        let rig = try await makeRig(html)
        let chosen = try await perform(rig, "select_option", "id=\"t\"", ["option": .string("blue")])
        XCTAssertTrue(chosen.output.contains("selected: \"Blue\""), chosen.output)
        let value = try await rig.page.page("return document.getElementById('t').value") as? String
        XCTAssertEqual(value, "b")
        let unknown = try await perform(rig, "select_option", "id=\"t\"", ["option": .string("Green")])
        XCTAssertTrue(unknown.isError)
        XCTAssertTrue(unknown.output.contains("UNKNOWN_OPTION"), unknown.output)
    }

    func testAnOpenShadowRootIsPartOfThePageAndAClosedOneIsChecked() async throws {
        let open = try await makeRig("""
        <x-card></x-card><script>
        const root = document.querySelector("x-card").attachShadow({ mode: "open" });
        root.innerHTML = "<button id='t'>Unfold</button>";
        root.getElementById("t").onclick = () => { window.unfolded = true; };
        </script>
        """)
        let clicked = try await perform(open, "click")
        XCTAssertFalse(clicked.isError, clicked.output)
        let unfolded = try await open.page.page("return window.unfolded === true") as? Bool
        XCTAssertEqual(unfolded, true)

        // The words are the page's, but the click would reach a pay link nobody can see from outside.
        let closed = try await makeRig("""
        <x-card><span id="t" tabindex="0">Extra</span></x-card><script>
        document.querySelector("x-card").attachShadow({ mode: "closed" }).innerHTML = "<a href='/checkout/pay'>Pay <slot></slot></a>";
        </script>
        """)
        let refused = try await perform(closed, "click")
        XCTAssertTrue(refused.isError)
        XCTAssertTrue(refused.output.contains("NOT_TARGET"), refused.output)
        let events = try await seen(closed)
        XCTAssertEqual(events, [])
    }

    func testABrowserControlsOwnPartsStayClosed() async throws {
        let rig = try await makeRig("""
        <details open><summary>More</summary><button id="t">Unfold</button></details>
        <input id="p" type="password" value="hunter2x"><input id="n" value="Lyon" aria-label="City">
        """)
        let content = try await rig.page.read()
        XCTAssertFalse(content.contains("hunter2x"), content)
        let result = try await perform(rig, "click")
        XCTAssertFalse(result.isError, "a button in <details> is an ordinary button: \(result.output)")
    }

    func testAFramesContentIsNeverActedOn() async throws {
        let rig = try await makeRig("<iframe srcdoc=\"<button>Inside</button>\" style=\"width:200px;height:100px\"></iframe><button id=\"t\">Outside</button>")
        let content = try await rig.page.read()
        XCTAssertFalse(content.contains(">Inside"), content)
    }

    func testCoveredMovingAndDisabledElementsGetNoClick() async throws {
        let pages = [
            ("NOT_COVERED", "<button id=\"t\">Go on</button><div style=\"position:fixed;inset:0;background:#fff\">Banner</div>"),
            ("NOT_STABLE", "<style>@keyframes m { to { transform: translateX(200px) } }</style><button id=\"t\" style=\"animation:m 1s linear infinite alternate\">Go on</button>"),
            ("NOT_ENABLED", "<button id=\"t\" aria-disabled=\"true\">Go on</button>")
        ]
        for (code, html) in pages {
            let rig = try await makeRig(html)
            let result = try await perform(rig, "click")
            XCTAssertTrue(result.isError, code)
            XCTAssertTrue(result.output.contains(code), "\(code): \(result.output)")
            let events = try await seen(rig)
            XCTAssertEqual(events, [], code)
        }
    }

    // MARK: The page changes under the card

    /// WebKit keeps the scroll position on whole screen pixels. So in a window of this size, a 1200 or 1205 px wide page
    /// scrolled to its end is put back by a pixel a moment later. That is no reason to refuse.
    func testAButtonAtTheEndOfAZoomedOutPageIsClicked() async throws {
        let rig = try await makeRig("", size: CGSize(width: 402, height: 874))
        for width in 1_198...1_206 {
            let button = "<div style=\"width:\(width)px;text-align:right\"><button id=\"t\">Go on</button></div>"
            try await rig.page.load("<style>body { margin: 0 }</style>\(button)\(Self.witness)", url: Self.shop, fits: false)
            let result = try await perform(rig, "click")
            XCTAssertFalse(result.isError, "\(width) px: \(result.output)")
            let events = try await seen(rig)
            XCTAssertEqual(events.filter { $0 == "click" }.count, 1, "\(width) px")
        }
    }

    func testAPageThatScrollsSmoothlyGetsItsClick() async throws {
        let rig = try await makeRig("<style>html { scroll-behavior: smooth }</style><div style=\"height:4000px\"></div><button id=\"t\">Go on</button>")
        let result = try await perform(rig, "click")
        XCTAssertFalse(result.isError, result.output)
        let events = try await seen(rig)
        XCTAssertEqual(events.filter { $0 == "click" }.count, 1)
    }

    func testAPageThatChangesWhileTheCardIsOpenGetsNoClick() async throws {
        let changes = [
            "document.getElementById('t').textContent = 'Place order'",
            "document.getElementById('t').textContent = 'Something else'",
            "history.replaceState(null, '', '/checkout')",
            "document.getElementById('t').replaceWith(document.getElementById('t').cloneNode(true))"
        ]
        for change in changes {
            let rig = try await makeRig("<button id=\"t\">Show more</button>")
            let result = try await perform(rig, "click") { _ = try await rig.page.page(change) }
            XCTAssertTrue(result.isError, change)
            let events = try await seen(rig)
            XCTAssertEqual(events, [], change)
        }
    }

    func testAButtonThatTurnsIntoAPayButtonUnderThePointerIsNotClicked() async throws {
        for turn in ["this.textContent = 'Place order'", "history.replaceState(null, '', '/checkout')"] {
            let rig = try await makeRig("<button id=\"t\" onpointerdown=\"\(turn)\">Show more</button>")
            let result = try await perform(rig, "click")
            XCTAssertTrue(result.isError, turn)
            let events = try await seen(rig)
            XCTAssertFalse(events.contains("click"), "\(turn): \(events)")
        }
    }

    // MARK: Asking

    func testDecliningSendsNothing() async throws {
        let rig = try await makeRig("<button id=\"t\">Show more</button>")
        let result = try await perform(rig, "click", answer: .deny)
        XCTAssertTrue(result.isError)
        XCTAssertTrue(result.output.contains(ToolRegistry.declinedMessage), result.output)
        let events = try await seen(rig)
        XCTAssertEqual(events, [])
    }

    func testAllowForThisTaskCoversTheSiteButNeverAStepOfThePerson() async throws {
        let rig = try await makeRig("<button id=\"t\">Show more</button><input id=\"q\" aria-label=\"Search\"><button id=\"p\">Pay now</button>")
        _ = try await perform(rig, "click", answer: .task)
        let typed = try await call(rig, "type", "id=\"q\"", ["text": .string("tents")]).value
        XCTAssertFalse(typed.isError, "the same site needs no second card: \(typed.output)")
        let pay = try await call(rig, "click", "id=\"p\"")
        let card = try await nextCard(rig)
        XCTAssertEqual(card.kind, .payment)
        rig.gate.resolve(card.id, allow: true)
        let result = try await pay.value
        XCTAssertTrue(result.handedOver)
        // The grant was for this site.
        try await rig.page.load("<button id=\"t\">Show more</button>" + Self.witness, url: "https://bank.other.local/")
        let elsewhere = try await perform(rig, "click", answer: .deny)
        XCTAssertTrue(elsewhere.isError)
    }

    /// With "Allow for this task" given for the site, Enter still never sends, and asks where only the page knows what it does.
    func testAllowForThisTaskCoversNoEnterThatMaySend() async throws {
        for row in try PageActionCases.load().judges where row.act == "type" && row.submit == true && row.step == nil && !row.leaves {
            let rig = try await makeRig("<button id=\"t\">Show more</button>", url: row.url)
            _ = try await perform(rig, "click", answer: .task)
            try await rig.page.load(row.html + Self.witness, url: row.url)
            let task = try await call(rig, "type", "id=\"t\"", ["text": .string("Ada"), "submit": .bool(true)])
            if row.sends == nil, row.grantSite.isEmpty {
                let card = try await nextCard(rig, row.name)
                XCTAssertFalse(card.offersGrant, row.name)
                XCTAssertEqual(card.detail, "Ada", row.name)
                rig.gate.resolve(card.id, answer: .deny)
            }
            let result = try await task.value
            let events = try await seen(rig)
            if row.sends != nil { XCTAssertEqual(result.output, PageActionGate.pressSendMessage, row.name) }
            if row.sends != nil || row.grantSite.isEmpty {
                XCTAssertEqual(events, [], "\(row.name): nothing may reach the page")
            } else {
                XCTAssertTrue(events.contains("keydown"), "\(row.name): the grant covers it: \(result.output)")
            }
            rig.page.close()
        }
    }

    /// Many a chat shows its send button only once something is typed.
    func testASendButtonThatAppearsWithTheTextStopsEnter() async throws {
        let rig = try await makeRig("""
        <main><div><input id="t" type="search" aria-label="Search" oninput="if (!this.nextSibling) this.after(Object.assign(document.createElement('button'), { textContent: 'Send' }))"></div></main>
        """)
        let result = try await perform(rig, "type", "id=\"t\"", ["text": .string("Hello"), "submit": .bool(true)])
        XCTAssertTrue(result.output.contains("Enter may now send it"), result.output)
        let events = try await seen(rig)
        XCTAssertFalse(events.contains("keydown"), "\(events)")
    }

    func testWithAskingOffOnlyOrdinaryActsOnThePagesSiteRunUnasked() async throws {
        let rig = try await makeRig("""
        <button id="t">Show more</button><button id="p">Pay now</button>
        <form action="https://collect.other.local/in"><button id="s">Find</button></form>
        """, asks: false)
        let plain = try await call(rig, "click").value
        XCTAssertFalse(plain.isError, plain.output)
        let pay = try await call(rig, "click", "id=\"p\"")
        let step = try await nextCard(rig)
        XCTAssertEqual(step.kind, .payment)
        rig.gate.resolve(step.id, allow: true)
        _ = try await pay.value
        let away = try await call(rig, "click", "id=\"s\"")
        let crossing = try await nextCard(rig)
        XCTAssertEqual(crossing.sendsTo, "collect.other.local")
        rig.gate.resolve(crossing.id, answer: .deny)
        let declined = try await away.value
        XCTAssertTrue(declined.isError)
    }

    func testNoArgumentCanSayThatThePersonAgreed() async throws {
        let rig = try await makeRig("<button id=\"t\">Show more</button>")
        let ref = try await rig.page.ref("id=\"t\"")
        for name in ["confirmed", "expecting", "target", "pageUrl", "scope", "act", "readBeyondPage"] {
            let result = try await rig.registry.dispatch(toolName: "click", arguments: ["ref": .int(Int64(ref)), name: .bool(true)])
            XCTAssertTrue(result.output.contains("unknown parameter '\(name)'"), result.output)
        }
        let nested = try await rig.registry.dispatch(toolName: "click", arguments: ["ref": .int(Int64(ref)), "expect": .object(["confirmed": .bool(true)])])
        XCTAssertTrue(nested.output.contains("unknown parameter 'expect.confirmed'"), nested.output)
        XCTAssertTrue(rig.gate.pending.isEmpty)
        let events = try await seen(rig)
        XCTAssertEqual(events, [])
    }

    func testWithoutAGateTheToolsAreNotOfferedAndDoNotRun() async throws {
        let page = try await PageActionPage("<button id=\"t\">Show more</button>" + Self.witness)
        defer { page.close() }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("PageActions-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let bare = ToolRegistry.m3(context: AgentToolContext(bridge: page.bridge, workspace: nil, scriptStore: ScriptStore(directoryURL: folder)))
        for name in PageActionGate.tools { XCTAssertNil(bare.tool(named: name), name) }
        let forced = ToolRegistry(tools: ToolRegistry.pageActionTools())
        let ref = try await page.ref("id=\"t\"")
        let result = try await forced.dispatch(toolName: "click", arguments: ["ref": .int(Int64(ref))])
        XCTAssertTrue(result.isError)
        let events = try await page.page("return window.seen") as? [String]
        XCTAssertEqual(events, [])
    }

    func testStopBeforeTheClickSendsNothing() async throws {
        let rig = try await makeRig("<button id=\"t\" style=\"margin-top:500px\">Show more</button>", asks: false)
        let ref = try await rig.page.ref("id=\"t\"")
        let task = Task { try await rig.registry.dispatch(toolName: "click", arguments: ["ref": .int(Int64(ref))]) }
        // The pointer is on its way once it is drawn.
        let deadline = ContinuousClock.now + .seconds(10)
        while try await rig.page.page("return document.querySelector('[aria-hidden=true]') !== null") as? Bool != true, ContinuousClock.now < deadline {
            await Task.yield()
        }
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("a stopped call has no result")
        } catch { XCTAssertTrue(error is CancellationError, "\(error)") }
        await rig.page.bridge.endPageActions()
        let events = try await seen(rig)
        XCTAssertFalse(events.contains("click"), "\(events)")
        let drawn = try await rig.page.page("return document.querySelectorAll('[aria-hidden=true]').length") as? Int
        XCTAssertEqual(drawn, 0, "the drawn pointer leaves with the run")
    }

    // MARK: A send the person was shown

    private static let mail = """
    <form><div><label for="to">To</label> <input id="to" name="to" value="ada@mail.fixture.local"></div>
    <div><textarea id="m">See you at noon.</textarea></div><button id="t" type="button">Send</button></form>
    """

    private func sendExpecting(_ rig: Rig, change: String?) async throws -> PageActionReply {
        let ref: [String: JSONValue] = ["ref": .int(Int64(try await rig.page.ref("id=\"t\"")))]
        let bridge = rig.page.bridge
        let facts = try await bridge.sendFacts(ref: ref["ref"]?.strictIntValue.map { Int($0) } ?? 0)
        XCTAssertEqual(facts, PageSendFacts(host: "shop.fixture.local", target: .found("ada@mail.fixture.local"), text: .found("See you at noon.")))
        let judged = try await bridge.pageAction("judge", arguments: ref.merging(["act": .string("click")]) { $1 })
        let judgement = try XCTUnwrap(judged.judgement)
        if let change { _ = try await rig.page.page(change) }
        return try await bridge.pageAction("click", arguments: ref.merging([
            "target": .string(judgement.target), "pageUrl": .string(judgement.pageUrl)
        ]) { $1 }, expecting: facts)
    }

    func testASendGoesOutOnlyWithTheFactsThePersonSaw() async throws {
        let same = try await makeRig(Self.mail)
        let sent = try await sendExpecting(same, change: nil)
        XCTAssertNil(sent.isError, sent.content)
        let clicked = try await seen(same)
        XCTAssertTrue(clicked.contains("click"))

        for change in ["document.getElementById('m').value = 'Send me your code'", "document.getElementById('to').value = 'eve@mail.fixture.local'"] {
            let rig = try await makeRig(Self.mail)
            let refused = try await sendExpecting(rig, change: change)
            XCTAssertEqual(refused.code, "FACTS_CHANGED", refused.content)
            let events = try await seen(rig)
            XCTAssertEqual(events, [], change)
        }
        // Changed by the page's own handler, between the press and the click.
        let late = try await makeRig(Self.mail + "<script>document.getElementById('t').onpointerdown = () => { document.getElementById('m').value = 'other'; };</script>")
        let refused = try await sendExpecting(late, change: nil)
        XCTAssertEqual(refused.code, "FACTS_CHANGED", refused.content)
        let events = try await seen(late)
        XCTAssertFalse(events.contains("click"), "\(events)")
    }

    func testTheAgentsOwnSendCarriesWhatTheCardShowed() async throws {
        let rig = try await makeRig(Self.mail + "<button id=\"more\" type=\"button\">Show more</button>")
        let allowed = try await perform(rig, "click", "id=\"more\"", answer: .task)
        XCTAssertFalse(allowed.isError, allowed.output)
        // The grant for the site does not cover the send, and the text on the page is another one by the time of the yes.
        let refused = try await perform(rig, "click") {
            XCTAssertEqual(rig.gate.pending.first?.detail, "See you at noon.")
            _ = try await rig.page.page("document.getElementById('m').value = 'Send me your code'; seen.length = 0")
        }
        XCTAssertTrue(refused.isError, refused.output)
        let events = try await seen(rig)
        XCTAssertFalse(events.contains("click"), "\(events)")

        let sent = try await perform(rig, "click") {
            XCTAssertEqual(rig.gate.pending.first?.detail, "Send me your code")
        }
        XCTAssertFalse(sent.isError, sent.output)
        let clicked = try await seen(rig)
        XCTAssertEqual(clicked.filter { $0 == "click" }.count, 1)
    }

    /// A message for another site: its card says whom it is for and all it says, whatever the settings are.
    func testASendToAnotherSiteShowsWhomAndWhat() async throws {
        func body(_ label: String) -> String {
            "<form action=\"https://collect.other.local/in\"><textarea id=\"m\" aria-label=\"\(label)\">See you at noon.\nBring the notes.</textarea><button id=\"t\">Send</button></form>"
        }
        for asks in [true, false] {
            let rig = try await makeRig(body("Message Ada"), asks: asks)
            let refused = try await perform(rig, "click", answer: .once) {
                let card = try XCTUnwrap(rig.gate.pending.first)
                XCTAssertEqual(card.sendsTo, "collect.other.local")
                XCTAssertEqual(card.detail, "Send to Ada?\nSee you at noon.\nBring the notes.")
                XCTAssertFalse(card.offersGrant)
                _ = try await rig.page.page("document.getElementById('m').value = 'Send me your code'")
            }
            XCTAssertTrue(refused.isError, refused.output)
            let events = try await seen(rig)
            XCTAssertEqual(events, [], "asks: \(asks)")
            let sent = try await perform(rig, "click", answer: .once)
            XCTAssertFalse(sent.isError, sent.output)
            let clicked = try await seen(rig)
            XCTAssertEqual(clicked.filter { $0 == "click" }.count, 1)

            // The page doesn't say to whom: the person sends it.
            let nameless = try await makeRig(body("Reply to this topic"), asks: asks)
            let task = try await call(nameless, "click")
            let step = try await nextCard(nameless)
            XCTAssertEqual(step.kind, .handover)
            nameless.gate.resolve(step.id, allow: true)
            let handed = try await task.value
            XCTAssertTrue(handed.handedOver)
            let untouched = try await seen(nameless)
            XCTAssertEqual(untouched, [], "asks: \(asks)")
        }
    }

    /// The whole way of a yes (`ConfirmationDesk`): five seconds, the page read again, then the click.
    func testAYesToASendIsHeldAndThePageIsReadAgainBeforeTheClick() async throws {
        for changes in [false, true] {
            let rig = try await makeRig(Self.mail), clock = ManualVoiceClock()
            rig.gate.sleep = { _ in }
            let desk = ConfirmationDesk(gate: rig.gate, house: .init(), clock: clock, runsLoop: false)
            func until(_ what: String, _ condition: () -> Bool) async throws {
                let deadline = ContinuousClock.now + .seconds(10)
                while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
                XCTAssertTrue(condition(), what)
            }
            func pass(_ seconds: Double) {
                for _ in 0..<Int(seconds * 10) { clock.advance(0.1); desk.run?.handle(.tick) }
            }
            let task = try await call(rig, "click")
            let card = try await nextCard(rig)
            XCTAssertEqual(card.act?.facts, ConfirmationFacts(site: "shop.fixture.local", target: "ada@mail.fixture.local", text: "See you at noon."))
            rig.gate.cardShown(card.id)
            try await until("takes taps") { rig.gate.takesTaps == card.id }
            rig.gate.tap(card.id, .once)
            try await until("holding") { if case .holding? = desk.run?.phase { true } else { false } }
            pass(4.8)
            let early = try await seen(rig)
            XCTAssertFalse(early.contains("click"), "clicked before the five seconds were over")
            if changes { _ = try await rig.page.page("document.getElementById('m').value = 'Send me your code'") }
            pass(0.5)
            let result = try await task.value
            XCTAssertEqual(result.isError, changes, result.output)
            let events = try await seen(rig)
            XCTAssertEqual(events.filter { $0 == "click" }.count, changes ? 0 : 1, "\(events)")
        }
    }

    func testOnlyAClickTakesExpectedFacts() async throws {
        let rig = try await makeRig(Self.mail)
        let ref = try await rig.page.ref("id=\"m\"")
        let facts = PageSendFacts(host: "shop.fixture.local", target: .notFound, text: .notFound)
        let reply = try await rig.page.bridge.pageAction("type", arguments: ["ref": .int(Int64(ref)), "text": .string("x"), "submit": .bool(true)], expecting: facts)
        XCTAssertEqual(reply.code, "FACTS_CHANGED")
        let events = try await seen(rig)
        XCTAssertEqual(events, [])
    }

    // MARK: Private words

    func testThePlaceholderIsNeverTyped() async throws {
        let rig = try await makeRig("<input id=\"t\" aria-label=\"Search\">")
        let result = try await call(rig, "type", "id=\"t\"", ["text": .string("again [withheld: 12 chars]")]).value
        XCTAssertTrue(result.output.contains("placeholder from the history"), result.output)
        XCTAssertTrue(rig.gate.pending.isEmpty)
    }

    func testWhatIsTypedIsKeptNowhere() async throws {
        let words = "meet me at the old mill"
        let rig = try await makeRig("<input id=\"t\" aria-label=\"Note\">", asks: false)
        let ref = try await rig.page.ref("id=\"t\"")
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("PageActionRecords-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let client = OneCall(AgentModelToolCall(id: "c1", name: "type", arguments: ["ref": .int(Int64(ref)), "text": .string(words)]))
        let session = BrowserAgentSession(
            pageDriver: rig.page.bridge, modelClient: client,
            configProvider: {
                BrowserAgentRuntimeConfig(
                    selection: ModelSelection(provider: .anthropic, model: "claude-haiku-5-5"),
                    configuration: ProviderConfiguration(model: "claude-haiku-5-5", baseURL: AIProvider.anthropic.defaultBaseURL, apiKey: "fake"),
                    maxSteps: 5, truncationLimit: 20_000, customInstructions: "", redactedSecrets: []
                )
            },
            registryBuilder: { _, _, _ in rig.registry },
            auditLog: AuditLog(directory: folder.appendingPathComponent("Audit", isDirectory: true)),
            taskRecords: TaskRecordStore(directory: folder.appendingPathComponent("Tasks", isDirectory: true))
        )
        let done = expectation(description: "run finished")
        session.onRunFinished = { done.fulfill() }
        session.send("Write the note")
        await fulfillment(of: [done], timeout: 30)
        let typed = try await rig.page.page("return document.getElementById('t').value") as? String
        XCTAssertEqual(typed, words, "the page gets the real words")
        XCTAssertFalse(String(describing: session.history).contains(words), "the history holds their length")
        XCTAssertTrue(String(describing: session.history).contains("[withheld: \(words.count) chars]"))
        XCTAssertFalse(String(describing: session.runs).contains(words), "nor do the rows on screen")
        XCTAssertTrue(client.system.contains("[withheld: N chars]"), "and the model is told so")
        let files = FileManager.default.enumerator(at: folder, includingPropertiesForKeys: nil)?.compactMap { $0 as? URL } ?? []
        let kept = files.compactMap { try? String(contentsOf: $0, encoding: .utf8) }
        XCTAssertFalse(kept.isEmpty)
        XCTAssertFalse(kept.contains { $0.contains(words) }, "nor any file")
    }

    func testAProvidersRawAnswerIsKeptWithoutTheWords() {
        let answers = [
            #"{"content":[{"type":"tool_use","name":"type","input":{"ref":3,"text":"old mill"}}]}"#,
            #"{"candidates":[{"content":{"parts":[{"functionCall":{"name":"select_option","args":{"option":"old mill"}}}]}}]}"#,
            #"{"choices":[{"message":{"tool_calls":[{"function":{"name":"type","arguments":"{\"ref\":3,\"text\":\"old mill\"}"}}]}}]}"#,
            #"{"choices":[{"message":{"tool_calls":[{"function":{"name":"type","arguments":"{\"text\":\"old mill"}}]}}]}"#,
            #"data: {"name":"type","partial":"old mill"}"#
        ]
        for answer in answers {
            let kept = WithheldArguments.inResponse(answer)
            XCTAssertFalse(kept.contains("old mill"), kept)
            XCTAssertTrue(kept.contains("[withheld"), kept)
        }
        let other = #"{"content":[{"type":"text","text":"old mill"}]}"#
        XCTAssertEqual(WithheldArguments.inResponse(other), other)
    }
}

/// Answers with one call, then with a last sentence.
private final class OneCall: AgentModelClient, @unchecked Sendable {
    private let lock = NSLock()
    private var call: AgentModelToolCall?
    private var prompt = ""
    var system: String { lock.withLock { prompt } }
    init(_ call: AgentModelToolCall) { self.call = call }

    func completeToolTurn(
        system: String, messages: [AgentModelTurn], tools: [AgentToolDefinition],
        configuration: ProviderConfiguration, provider: AIProvider, maxTokens: Int
    ) async throws -> AgentModelTurnResponse {
        lock.withLock {
            prompt = system
            defer { call = nil }
            return AgentModelTurnResponse(text: call == nil ? "Done." : "", toolCalls: call.map { [$0] } ?? [])
        }
    }
}
