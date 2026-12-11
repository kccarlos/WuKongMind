import Foundation
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// Which suggestions a page shows, and that each one sends its text to the
/// Agent (One loop 9).
@MainActor
final class SuggestionRoutingTests: XCTestCase {
    private let site = "https://forum.example.org"

    // MARK: Selection

    private let web = URL(string: "https://example.org/story")!
    private let all: [PageSuggestion] = [.summarize, .readAloud, .followReplies, .searchForum, .makeDark, .removeDistractions]

    func testEveryWebPageOffersTheSameRow() {
        func row(
            _ state: PageContext.State, _ url: URL?, topic: Bool = false, following: Bool = false, summarizing: Bool = false
        ) -> [PageSuggestion] {
            PageSuggestions.suggestions(state: state, pageURL: url, hasCurrentTopic: topic, isFollowing: following, isSummarizing: summarizing)
        }
        for state in [PageContext.State.topic, .forumHome, .notForum, .maybe] {
            XCTAssertEqual(row(state, web), all, "\(state)")
        }
        XCTAssertEqual(row(.notForum, URL(string: "http://example.org/")), all)
        XCTAssertEqual(row(.topic, nil, topic: true), all, "A current topic without a page URL keeps its row.")
        // No row while the page loads, without a page, or on another scheme.
        XCTAssertEqual(row(.loading, web), [])
        XCTAssertEqual(row(.notForum, nil), [])
        XCTAssertEqual(row(.notForum, URL(fileURLWithPath: "/tmp/page.html")), [])
        XCTAssertEqual(row(.notForum, URL(string: "data:text/html,hi")), [])
        // State, not page kind, takes a suggestion out.
        XCTAssertEqual(row(.topic, web, following: true), all.filter { $0 != .followReplies })
        XCTAssertEqual(row(.topic, web, summarizing: true), all.filter { $0 != .summarize })
    }

    func testOnlySearchFillsTheBoxWithItsStart() {
        XCTAssertEqual(PageSuggestion.allCases.filter(\.fillsComposer), [.searchForum])
        XCTAssertEqual(PageSuggestion.searchForum.composerText, "Search this site ")
        XCTAssertEqual(PageSuggestion.summarize.text, "Summarize this page")
        // The person's own text: "..." or a run of "…" is one "…", stripped whole.
        for text in ["Translate to…", "Translate to...", "Translate to ……", "Translate to...…", "Translate to....."] {
            XCTAssertTrue(SuggestionList.fills(text), text)
            XCTAssertEqual(SuggestionList.composerText(text), "Translate to ", text)
        }
        for text in ["Translate to Chinese", "Translate it.", "Wait.. then go", "… and more"] {
            XCTAssertFalse(SuggestionList.fills(text), text)
        }
    }

    // MARK: The person's list

    func testTheRowIsThePersonsList() {
        func row(_ list: [SuggestionEntry]?, following: Bool = false, summarizing: Bool = false, scripts: Bool = false, errors: Bool = false, state: PageContext.State = .notForum) -> [RowSuggestion] {
            PageSuggestions.chips(list: list, available: PageSuggestions.suggestions(
                state: state, pageURL: web, isFollowing: following, isSummarizing: summarizing,
                hasActiveScripts: scripts, hasScriptErrors: errors
            ))
        }
        XCTAssertEqual(row(nil), all.map(RowSuggestion.page), "never customized: the built-ins")
        XCTAssertEqual(row(SuggestionList.defaults), all.map(RowSuggestion.page), "restored: the same row")

        let mine = RowSuggestion.custom(id: "u1", text: "Translate to Chinese")
        let edited = RowSuggestion.custom(id: "summarize", text: "Summarize in French")
        let list = [
            SuggestionEntry(id: "u1", text: "Translate to Chinese"), SuggestionEntry(id: "makeDark"),
            SuggestionEntry(id: "fromANewerVersion"), SuggestionEntry(id: "pageBroken"),
            SuggestionEntry(id: "summarize", text: "Summarize in French"), SuggestionEntry(id: "followReplies"),
            SuggestionEntry(id: "u1", text: "a repeated id"),
        ]
        XCTAssertEqual(row(list), [mine, .page(.makeDark), edited, .page(.followReplies)], "the person's order; unknown ids are not shown")
        XCTAssertEqual(row(list, following: true, summarizing: true), [mine, .page(.makeDark)], "an edited built-in hides in its state, their own never")
        XCTAssertEqual(row([SuggestionEntry(id: "summarize")], summarizing: true), [])
        XCTAssertEqual(row(list, state: .loading), [], "none while the page loads")
        XCTAssertEqual(row([mine].map { SuggestionEntry(id: $0.id, text: $0.text) }, scripts: true).last, .page(.pageBroken))
        XCTAssertEqual(row(nil, scripts: true, errors: true).first, .page(.pageBroken))
        XCTAssertEqual(row([]), [], "an empty list shows none of its own")
        XCTAssertEqual(row([], scripts: true, errors: true), [.page(.pageBroken)], "the broken-page offer is not in the list")
        // Next steps still show over an empty list.
        XCTAssertEqual(RowSuggestion.row(nextSteps: ["Go on"], page: row([])), [.next("Go on")])
    }

    func testListEdits() throws {
        let defaults = SuggestionList.defaults
        XCTAssertEqual(defaults.map(\.id), all.map(\.rawValue))
        XCTAssertTrue(defaults.allSatisfy { $0.text == nil }, "built-ins follow the app's language")

        // Add: trimmed, one line, 200 characters, no exact duplicate, 20 entries.
        let added = try SuggestionList.adding("  Translate\nto Chinese \r\n", to: nil).get()
        XCTAssertEqual(added.dropLast(), defaults[...])
        XCTAssertEqual(added.last?.text, "Translate to Chinese")
        XCTAssertEqual(try SuggestionList.adding(String(repeating: "a", count: 300), to: []).get().first?.text?.count, 200)
        for (text, list, refusal) in [
            ("  ", nil, SuggestionList.Refusal.empty), ("…", nil, .empty),
            ("Make it dark", nil, .duplicate), (" Translate to Chinese", added, .duplicate),
        ] as [(String, [SuggestionEntry]?, SuggestionList.Refusal)] {
            XCTAssertEqual(SuggestionList.adding(text, to: list), .failure(refusal), text)
        }
        XCTAssertNoThrow(try SuggestionList.adding("make it dark", to: nil).get(), "only an exact duplicate is refused")
        let full = (0..<20).map { SuggestionEntry(id: "u\($0)", text: "Mine \($0)") }
        XCTAssertEqual(SuggestionList.adding("One more", to: full), .failure(.full))

        // Edit: a built-in gets a text; no change writes nothing.
        XCTAssertNil(try SuggestionList.editing("makeDark", to: "Make it dark ", in: nil).get())
        let edited = try XCTUnwrap(SuggestionList.editing("makeDark", to: "Use a dark theme", in: nil).get())
        XCTAssertEqual(edited[4], SuggestionEntry(id: "makeDark", text: "Use a dark theme"))
        XCTAssertEqual(SuggestionList.editing("makeDark", to: "Read it to me", in: nil), .failure(.duplicate))
        XCTAssertEqual(SuggestionList.editing("makeDark", to: " ", in: nil), .failure(.empty))

        // Delete and move count the shown rows and keep a newer version's entry where it is.
        let newer = SuggestionEntry(id: "fromANewerVersion")
        let list = [SuggestionEntry(id: "summarize"), newer, SuggestionEntry(id: "makeDark"), SuggestionEntry(id: "u1", text: "Mine")]
        XCTAssertEqual(SuggestionList.shown(list).map(\.id), ["summarize", "makeDark", "u1"])
        XCTAssertEqual(SuggestionList.deleting([1], from: list).map(\.id), ["summarize", "fromANewerVersion", "u1"])
        XCTAssertEqual(SuggestionList.moving([2], to: 0, in: list)?.map(\.id), ["u1", "fromANewerVersion", "summarize", "makeDark"])
        XCTAssertNil(SuggestionList.moving([0], to: 1, in: nil), "a move that changes nothing writes nothing")

        // Restore Defaults asks only when there is text of the person's own.
        XCTAssertFalse(SuggestionList.hasOwnText(nil))
        XCTAssertFalse(SuggestionList.hasOwnText([newer, SuggestionEntry(id: "makeDark")]))
        XCTAssertTrue(SuggestionList.hasOwnText(edited))
    }

    // MARK: Learned readers

    private func readerScript(isEnabled: Bool = true) -> UserScript {
        var metadata = ScriptMetadata()
        metadata.setProvides(["read_topic"])
        return UserScript(id: "reader.1", name: "Thread reader", matchRules: ["*://bbs.example.net/*"], js: "1;", isEnabled: isEnabled, source: .agent(userPrompt: ""), metadata: metadata)
    }

    func testReadsSiteLineOnlyForAgentReaders() {
        XCTAssertTrue(readerScript().readsSite)
        var imported = readerScript()
        imported.source = .imported
        XCTAssertFalse(imported.readsSite)
        XCTAssertFalse(UserScript(id: "x", name: "Plain", matchRules: ["*://example.org/*"], js: "1;", source: .agent(userPrompt: "")).readsSite)
    }

    // MARK: Routing

    func testOnlySearchFillsTheBoxAndEveryOtherSuggestionSends() {
        for suggestion in PageSuggestion.allCases {
            XCTAssertEqual(
                PageSuggestions.route(forText: suggestion.text),
                suggestion == .searchForum ? .fill : .agent,
                "\(suggestion)"
            )
        }
    }

    // MARK: Tapped and typed parity (acceptance 2)

    /// Tapping a suggestion sends its text; the Agent's request is the same as
    /// typing that text, with no hand-off context.
    func testTappedAndTypedSuggestionsMakeTheSameAgentRequest() async throws {
        let sent = PageSuggestion.allCases.filter { PageSuggestions.route(forText: $0.text) == .agent && $0 != .pageBroken }
        XCTAssertTrue(sent.contains(.summarize) && sent.contains(.readAloud) && sent.contains(.followReplies))
        for suggestion in sent {
            let tapped = try await firstRequest(sending: suggestion.text)
            let typed = try await firstRequest(sending: "  \(suggestion.text)\n")
            XCTAssertEqual(tapped, typed, "\(suggestion)")
            XCTAssertTrue(Self.userText(tapped.messages.last).hasSuffix("</page_context>\n\nThe user's message:\n\(suggestion.text)"), "\(suggestion)")
        }
    }

    func testSearchThisForumSendsTheCompletedTextAsTyped() async throws {
        XCTAssertEqual(PageSuggestions.route(forText: PageSuggestion.searchForum.text), .fill)
        let completed = PageSuggestion.searchForum.composerText + "dark mode bugs"
        let request = try await firstRequest(sending: completed)
        XCTAssertTrue(Self.userText(request.messages.last).hasSuffix("\n\nThe user's message:\nSearch this site dark mode bugs"))
    }

    private static func userText(_ turn: AgentModelTurn?) -> String {
        if case .user(let text)? = turn { return text }
        return ""
    }

    /// What the model is sent for one turn: the system prompt, the tools, the messages.
    private struct AgentRequest: Equatable {
        let system: String
        let toolNames: [String]
        let messages: [AgentModelTurn]
    }

    private final class StubDriver: AgentPageDriving, @unchecked Sendable {
        func currentPageMetadata() async -> AgentPageMetadata {
            AgentPageMetadata(url: "https://forum.example.org/t/dark/7", title: "Dark mode")
        }
        func readPage(mode: PageReadMode, selector: String?, maxLength: Int?) async throws -> String { "" }
        func runJS(code: String, environment: AgentExecutionEnvironment, timeout: TimeInterval) async throws -> JSExecutionResult {
            JSExecutionResult(valueJSON: "true", consoleOutput: [], error: nil)
        }
        func injectCSS(css: String, id: String?) async throws -> CSSInjectionResult {
            CSSInjectionResult(sheetID: id ?? "s", appliedRootCount: 1)
        }
        func waitFor(selector: String?, milliseconds: Int?) async throws -> WaitForResult {
            WaitForResult(mode: .delay, matched: true, elapsedMs: 0, selector: selector)
        }
    }

    private func firstRequest(sending text: String) async throws -> AgentRequest {
        let client = RecordedModelClient([
            .success(AgentModelTurnResponse(text: "ok", toolCalls: [], usage: AgentTokenUsage(inputTokens: 1, outputTokens: 1)))
        ])
        let session = BrowserAgentSession(
            pageDriver: StubDriver(),
            modelClient: client,
            configProvider: {
                BrowserAgentRuntimeConfig(
                    selection: ModelSelection(provider: .anthropic, model: "claude-haiku-5-5"),
                    configuration: ProviderConfiguration(model: "claude-haiku-5-5", baseURL: AIProvider.anthropic.defaultBaseURL, apiKey: "fake-key"),
                    maxSteps: 3,
                    truncationLimit: 20_000,
                    customInstructions: "",
                    redactedSecrets: []
                )
            }
        )
        await session.sendAndWait(text)
        let request = try XCTUnwrap(client.recordedRequests.first)
        return AgentRequest(system: request.system, toolNames: request.tools.map(\.name), messages: request.messages)
    }

    func testModelPromptPutsContextBeforeTheQuestion() {
        XCTAssertEqual(BrowserAgentSession.modelPrompt("Why?", context: nil), "Why?")
        XCTAssertEqual(BrowserAgentSession.modelPrompt("Why?", context: ""), "Why?")
        let prompt = BrowserAgentSession.modelPrompt("Why?", context: "Summary text")
        XCTAssertTrue(prompt.hasPrefix("Context from earlier"))
        XCTAssertTrue(prompt.hasSuffix("The user's message:\nWhy?"))
    }

    // MARK: - M3 Broken-page suggestion & script fix context

    func testBrokenPageSuggestionPlacementAndRouting() {
        XCTAssertEqual(PageSuggestion.pageBroken.text, "This page looks broken")
        XCTAssertEqual(PageSuggestion.pageBroken.accessibilityIdentifier, "suggestionPageBroken")
        XCTAssertFalse(PageSuggestion.pageBroken.fillsComposer)
        XCTAssertEqual(PageSuggestions.route(forText: PageSuggestion.pageBroken.text), .agent)

        func broken(_ state: PageContext.State, _ url: URL?, active: Bool, errors: Bool) -> [PageSuggestion] {
            PageSuggestions.suggestions(state: state, pageURL: url, hasActiveScripts: active, hasScriptErrors: errors)
        }
        // Absent when no active scripts run on the page (even if hasScriptErrors is true).
        XCTAssertEqual(broken(.notForum, web, active: false, errors: true), all)
        XCTAssertEqual(broken(.notForum, nil, active: true, errors: true), [])

        // Last when active scripts have no recorded errors, first only when they have.
        XCTAssertEqual(broken(.notForum, web, active: true, errors: false), all + [.pageBroken])
        XCTAssertEqual(broken(.notForum, web, active: true, errors: true), [.pageBroken] + all)
    }

    func testBrokenPageAndFixScriptAttachedBlocksCarrySnapshotScriptsAndErrors() {
        let snapshot = PageStateSnapshot(
            url: "https://news.example.org/story",
            textLength: 42,
            documentHeight: 844,
            isScrollable: false,
            linkCount: 1,
            formControlCount: 0,
            visibleImageCount: 0,
            pageErrorCount: 2
        )
        let cleanScript = UserScript(
            id: "reader-layout",
            name: "Reader Layout",
            matchRules: ["*://news.example.org/*"],
            css: "article { max-width: 65ch; }"
        )
        let brokenScript = UserScript(
            id: "comment-hider",
            name: "Comment Hider",
            matchRules: ["*://news.example.org/*"],
            js: "document.querySelector('.missing').remove();"
        )
        let runtimeError = ScriptRuntimeError(
            scriptID: "comment-hider",
            scriptName: "Comment Hider",
            message: "TypeError: null is not an object",
            line: 4,
            url: "https://news.example.org/story",
            occurredAt: Date(),
            count: 2
        )

        let brokenBlock = PageFeedbackContext.brokenPageBlock(
            snapshot: snapshot,
            activeScripts: [cleanScript, brokenScript],
            errorsByScriptID: ["comment-hider": runtimeError]
        )
        let brokenPrompt = BrowserAgentSession.modelPrompt(
            PageSuggestion.pageBroken.text,
            context: nil,
            attachedBlock: brokenBlock
        )
        XCTAssertTrue(brokenPrompt.contains("https://news.example.org/story"), brokenPrompt)
        XCTAssertTrue(brokenPrompt.contains("text 42 chars"), brokenPrompt)
        XCTAssertTrue(brokenPrompt.contains("Reader Layout (id: reader-layout) — latest error: none"), brokenPrompt)
        XCTAssertTrue(brokenPrompt.contains("Comment Hider (id: comment-hider) — latest error: TypeError: null is not an object (line 4)"), brokenPrompt)
        XCTAssertTrue(brokenPrompt.hasSuffix("The user's message:\nThis page looks broken"), brokenPrompt)

        var disabledScript = brokenScript
        disabledScript.isEnabled = false
        disabledScript.disabledReason = "Turned off after errors on 3 page loads in a row: TypeError: null is not an object"

        let fixBlock = PageFeedbackContext.fixScriptBlock(
            script: disabledScript,
            latestError: runtimeError
        )
        let fixPrompt = BrowserAgentSession.modelPrompt(
            "Fix the script \(disabledScript.name)",
            context: nil,
            attachedBlock: fixBlock
        )
        XCTAssertTrue(fixPrompt.contains("Comment Hider (id: comment-hider)"), fixPrompt)
        XCTAssertTrue(fixPrompt.contains("TypeError: null is not an object (line 4)"), fixPrompt)
        XCTAssertTrue(fixPrompt.contains("enabled: true"), fixPrompt)
        XCTAssertTrue(fixPrompt.hasSuffix("The user's message:\nFix the script Comment Hider"), fixPrompt)
    }

    private func makeApp(sessions: [TopicSession], runs: [AgentRun]) -> AppModel {
        let fileURL = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
            .appendingPathComponent("state.json")
        let store = PersistentStore(fileURL: fileURL)
        try? store.save(AppSnapshot(sessions: sessions, agentRuns: runs))
        return AppModel(store: store)
    }
}
