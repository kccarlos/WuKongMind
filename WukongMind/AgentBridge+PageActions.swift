import Foundation
import WebKit

/// One fact the app reads from the page itself. `notFound` is an answer of its own: never treat it as empty text.
enum PageFact: Codable, Equatable, Sendable {
    case found(String)
    case notFound

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        self = value.decodeNil() ? .notFound : .found(try value.decode(String.self))
    }

    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .found(let text): try value.encode(text)
        case .notFound: try value.encodeNil()
        }
    }
}

/// What a send or delete button would do, read from the page next to the button, never from the model's arguments
/// (`SendFacts` in Extension/src/content/send-facts.ts).
struct PageSendFacts: Codable, Equatable, Sendable {
    /// The page's live host, with a port that is not the scheme's own.
    var host: String
    /// Who receives it, or the thing deleted.
    var target: PageFact
    /// All the words that would go out, uncut, or the text of the thing deleted.
    var text: PageFact
}

/// What must happen before an action may run (`Judgement` in Extension/src/content/ios-page-actions.ts).
struct PageActionJudgement: Decodable, Equatable, Sendable {
    enum Sends: String, Decodable, Sendable { case send, delete }

    struct Label: Decodable, Equatable, Sendable {
        var role: String
        var name: String?
        /// What the page calls the element when that is not what it draws.
        var alias: String?
        /// Nothing is drawn: `name` is only the page's word.
        var unseen: Bool?
    }

    /// The person does this themselves: the call never runs.
    var step: String?
    /// The call could send data to another site: it asks, whatever the settings say.
    var leaves: Bool
    /// It would send what was written, or delete something. The reply then holds the facts as well.
    var sends: Sends?
    var receivers: [String]
    /// What "Allow for this task" is kept under; empty when it can't be offered.
    var grantSite: String
    var plaintext: Bool
    var label: Label
    /// The element as it was judged, and its page. The act names both, and the page script checks them again.
    var target: String
    var pageUrl: String
}

/// What the page script answers: `AppReply` in Extension/src/content/ios-page-actions.ts.
struct PageActionReply: Decodable, Equatable, Sendable {
    var content: String
    var summary: String
    var isError: Bool?
    /// Why an action was refused, for example `FACTS_CHANGED`.
    var code: String?
    /// The page's address after the action.
    var url: String?
    /// After an interactive read: the document its refs belong to.
    var refScope: String?
    var judgement: PageActionJudgement?
    var facts: PageSendFacts?
    /// The tabs the page opened during the action.
    var openedTabs: [OpenedBrowserTab] = []

    private enum CodingKeys: String, CodingKey { case content, summary, isError, code, url, refScope, judgement, facts }

    /// An error's text without the "Error: " the model gets.
    var message: String { content.replacingOccurrences(of: "Error: ", with: "", options: .anchored) }
}

/// Runs the extension's own page actions in the app's page. `PageActions/page-actions.js` is built from the extension's
/// sources (`pnpm build:ios-page-actions` in Extension/) and committed, so both apps act and refuse by the same code.
extension AgentBridge {
    /// A world of its own: the page, saved scripts and the model's `run_js` code (`isolatedWorld`) can't see the script
    /// or its refs, and it has no message handler, so nothing there can reach the app.
    static let pageActionsWorld: WKContentWorld = {
        guard #available(iOS 27.0, *) else { return .world(name: "WukongPageActions") }
        // Without a name no other code can ask for this world, and an element named "body" can't pass for the real one.
        let configuration = WKContentWorld.Configuration()
        configuration.legacyBuiltinOverridesEnabled = false
        // The checks must see a link or button in a closed shadow root that would receive the click instead.
        configuration.allowAccessingClosedShadowRoots = true
        return WKContentWorld(configuration: configuration)
    }()

    private static let pageActionsSource: String? = Bundle.main
        .url(forResource: "page-actions", withExtension: "js", subdirectory: "PageActions")
        .flatMap { try? String(contentsOf: $0, encoding: .utf8) }

    /// `nil` when the page went away before it answered; "missing" when this document has no script yet.
    private func askPageScript(_ action: String, _ arguments: [String: JSONValue], timeout: TimeInterval = defaultJSTimeout) async throws -> String? {
        do {
            return try await callAsyncJS(
                script: """
                const run = globalThis[Symbol.for('wukongmind.pageActions.v1')];
                return run ? await run(action, JSON.parse(args)) : 'missing';
                """,
                arguments: ["action": action, "args": JSONValue.encodeCompactJSON(arguments)],
                world: Self.pageActionsWorld, timeout: timeout, endsWithPage: true
            ) as? String
        } catch AgentBridgeError.pageReplaced {
            return nil
        }
    }

    /// The web view shows a new document: a call whose document is gone ends here (`callAsyncJS`, `endsWithPage`). A call
    /// that was sent into the new document goes on.
    func documentCommitted() {
        forgetPDF()
        translation?.pageCommitted()
        for (call, (world, end)) in pageCalls {
            Task {
                let isHere = try? await callAsyncJS(
                    script: "return Symbol.for(call) in globalThis;", arguments: ["call": call],
                    world: world, timeout: Self.defaultJSTimeout
                )
                if isHere as? Bool == false { end() }
            }
        }
    }

    func pageTranslation() async -> PageTranslation.Pair? { translation?.shownPair }

    /// On a translated page, what judges an element, reads its facts or acts on it sees the page's own words.
    func pageAction(_ action: String, arguments: [String: JSONValue], expecting: PageSendFacts?) async throws -> PageActionReply {
        guard let translation, PageActionGate.tools.contains(action) || ["judge", "facts"].contains(action) else {
            return try await askForPageAction(action, arguments: arguments, expecting: expecting)
        }
        return try await translation.withOriginalText {
            try await askForPageAction(action, arguments: arguments, expecting: expecting)
        }
    }

    private func askForPageAction(
        _ action: String, arguments: [String: JSONValue], expecting: PageSendFacts?
    ) async throws -> PageActionReply {
        var arguments = arguments
        arguments["scope"] = pageRefScope.map(JSONValue.string)
        arguments["tabUrl"] = webView?.url.map { .string($0.absoluteString) }
        arguments["expecting"] = expecting.flatMap(JSONValue.encoding)
        let acts = PageActionGate.tools.contains(action)
        // "judge" comes before an approval card: the person must see what it is about.
        if acts || action == "judge" { onPageInFront?() }
        var tabs: [OpenedBrowserTab] = []
        func ask() async throws -> String? {
            guard acts else { return try await askPageScript(action, arguments) }
            let (answer, opened) = try await collectingPopups { [arguments] in
                try await withTaskCancellationHandler {
                    try await askPageScript(action, arguments)
                } onCancel: {
                    // The page still slides the pointer to its target: it must not click after Stop.
                    Task { @MainActor in await self.endPageActions() }
                }
            }
            tabs = opened
            return answer
        }
        var answer: String?
        do {
            answer = try await ask()
            if answer == "missing" {
                // A new document has no script yet, and nothing ran in it.
                guard let source = Self.pageActionsSource else {
                    throw AgentBridgeError.javaScriptFailed("The page script is missing from the app.")
                }
                _ = try await callAsyncJS(script: source, arguments: [:], world: Self.pageActionsWorld, timeout: Self.defaultJSTimeout)
                answer = try await ask()
            }
        } catch AgentBridgeError.javaScriptFailed(let message) {
            // A click that takes the page away ends its own call: not a failure, and not known to have worked.
            guard acts, Self.pageActionsSource != nil else { throw AgentBridgeError.javaScriptFailed(message) }
        } catch AgentBridgeError.timedOut(let seconds) {
            guard acts else { throw AgentBridgeError.timedOut(seconds: seconds) }
            return Self.unknownOutcome("the page did not answer", url: webView?.url)
        }
        if acts, answer == nil || answer == "missing" {
            var reply = await lostReply(action, arguments)
            reply.openedTabs = tabs
            return reply
        }
        guard let answer, var reply = try? JSONDecoder().decode(PageActionReply.self, from: Data(answer.utf8)) else {
            throw AgentBridgeError.javaScriptFailed("The page changed before it could answer. Read it again.")
        }
        reply.openedTabs = tabs
        if let scope = reply.refScope { pageRefScope = scope }
        return reply
    }

    /// The receipt for an action whose page went away: read from the page it led to, once that has loaded.
    private func lostReply(_ action: String, _ arguments: [String: JSONValue]) async -> PageActionReply {
        await waitForLoad()
        var facts: [String: JSONValue] = ["act": .string(action)]
        facts["expect"] = arguments["expect"]
        if let reply = try? await pageAction("lost", arguments: facts) { return reply }
        return Self.unknownOutcome("the page navigated away before the receipt came back", url: webView?.url)
    }

    /// Waits until the new page has loaded, for 5 s at most.
    func waitForLoad() async {
        let deadline = ContinuousClock.now + .seconds(5)
        while webView?.isLoading == true, ContinuousClock.now < deadline {
            do { try await Task.sleep(for: .milliseconds(50)) } catch { break }
        }
    }

    private static func unknownOutcome(_ why: String, url: URL?) -> PageActionReply {
        let address = url?.absoluteString ?? ""
        return PageActionReply(content: "dispatched: unknown (\(why)); read the page before acting again\nurl: \(address)", summary: "No answer from the page", url: address)
    }

    /// Tells a page that has the script something, without waiting on one that is frozen or has none.
    func tellPageScript(_ action: String) async {
        _ = try? await askPageScript(action, [:], timeout: 1)
    }

    func endPageActions() async {
        // The run's own task may be the one that was cancelled: the page is told all the same.
        await Task { await tellPageScript("stop") }.value
    }

    func readInteractive(selector: String?, maxLength: Int?) async throws -> String {
        var arguments: [String: JSONValue] = [:]
        arguments["selector"] = selector.map(JSONValue.string)
        arguments["max_length"] = maxLength.map { .int(Int64($0)) }
        let reply = try await pageAction("read", arguments: arguments)
        if reply.isError == true { throw AgentBridgeError.javaScriptFailed(reply.message) }
        return reply.content
    }
}
