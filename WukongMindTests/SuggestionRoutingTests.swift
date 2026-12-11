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

    private func row(
        _ state: PageContext.State, _ url: URL?, topic: Bool = false, following: Bool = false, summarizing: Bool = false
    ) -> [PageSuggestion] {
        PageSuggestions.suggestions(state: state, pageURL: url, hasCurrentTopic: topic, isFollowing: following, isSummarizing: summarizing)
    }

    func testEveryWebPageOffersTheSameRow() {
        for state in [PageContext.State.topic, .forumHome, .notForum, .maybe] {
            XCTAssertEqual(row(state, web), all, "\(state)")
        }
        XCTAssertEqual(row(.notForum, URL(string: "http://example.org/")), all)
        // A current topic without a page URL keeps its row.
        XCTAssertEqual(row(.topic, nil, topic: true), all)
    }

    func testNoRowWithoutAWebPageOrWhileItLoads() {
        XCTAssertEqual(row(.loading, web), [])
        XCTAssertEqual(row(.notForum, nil), [])
        XCTAssertEqual(row(.notForum, URL(fileURLWithPath: "/tmp/page.html")), [])
        XCTAssertEqual(row(.notForum, URL(string: "data:text/html,hi")), [])
    }

    func testAFollowedThreadDropsFollowAndARunningSummaryDropsSummarize() {
        XCTAssertEqual(row(.topic, web, following: true), all.filter { $0 != .followReplies })
        XCTAssertEqual(row(.topic, web, summarizing: true), all.filter { $0 != .summarize })
    }

    func testOnlySearchFillsTheBoxWithItsStart() {
        XCTAssertEqual(PageSuggestion.allCases.filter(\.fillsComposer), [.searchForum])
        XCTAssertEqual(PageSuggestion.searchForum.composerText, "Search this site ")
        XCTAssertEqual(PageSuggestion.summarize.text, "Summarize this page")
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
                PageSuggestions.route(for: suggestion),
                suggestion == .searchForum ? .fill : .agent,
                "\(suggestion)"
            )
        }
    }

    // MARK: Tapped and typed parity (acceptance 2)

    /// Tapping a suggestion sends its text; the Agent's request is the same as
    /// typing that text, with no hand-off context.
    func testTappedAndTypedSuggestionsMakeTheSameAgentRequest() async throws {
        let sent = PageSuggestion.allCases.filter { PageSuggestions.route(for: $0) == .agent && $0 != .pageBroken }
        XCTAssertTrue(sent.contains(.summarize) && sent.contains(.readAloud) && sent.contains(.followReplies))
        for suggestion in sent {
            let tapped = try await firstRequest(sending: suggestion.text)
            let typed = try await firstRequest(sending: "  \(suggestion.text)\n")
            XCTAssertEqual(tapped, typed, "\(suggestion)")
            XCTAssertTrue(Self.userText(tapped.messages.last).hasSuffix("</page_context>\n\nThe user's message:\n\(suggestion.text)"), "\(suggestion)")
        }
    }

    func testSearchThisForumSendsTheCompletedTextAsTyped() async throws {
        XCTAssertEqual(PageSuggestions.route(for: .searchForum), .fill)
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
        XCTAssertEqual(PageSuggestions.route(for: .pageBroken), .agent)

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
