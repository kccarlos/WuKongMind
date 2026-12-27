import Foundation
import WebKit

/// What the page script answers: `AppReply` in Extension/src/content/ios-page-actions.ts.
struct PageActionReply: Decodable, Equatable, Sendable {
    var content: String
    var summary: String
    var isError: Bool?
    /// The page's address after the action.
    var url: String?
    /// After an interactive read: the document its refs belong to.
    var refScope: String?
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
        return WKContentWorld(configuration: configuration)
    }()

    private static let pageActionsSource: String? = Bundle.main
        .url(forResource: "page-actions", withExtension: "js", subdirectory: "PageActions")
        .flatMap { try? String(contentsOf: $0, encoding: .utf8) }

    func pageAction(_ action: String, arguments: [String: JSONValue]) async throws -> PageActionReply {
        var arguments = arguments
        arguments["scope"] = pageRefScope.map(JSONValue.string)
        let call: [String: Any] = ["action": action, "args": JSONValue.encodeCompactJSON(arguments)]
        func run() async throws -> String? {
            try await callAsyncJS(
                script: "const run = globalThis[Symbol.for('wukongmind.pageActions.v1')]; return run ? run(action, JSON.parse(args)) : 'missing';",
                arguments: call, world: Self.pageActionsWorld, timeout: Self.defaultJSTimeout
            ) as? String
        }
        var answer = try await run()
        if answer == "missing" {
            // A new document has no script yet.
            guard let source = Self.pageActionsSource else {
                throw AgentBridgeError.javaScriptFailed("The page script is missing from the app.")
            }
            _ = try await callAsyncJS(script: source, arguments: [:], world: Self.pageActionsWorld, timeout: Self.defaultJSTimeout)
            answer = try await run()
        }
        guard let answer, let reply = try? JSONDecoder().decode(PageActionReply.self, from: Data(answer.utf8)) else {
            throw AgentBridgeError.javaScriptFailed("The page changed before it could answer. Read it again.")
        }
        if let scope = reply.refScope { pageRefScope = scope }
        return reply
    }

    func readInteractive(selector: String?, maxLength: Int?) async throws -> String {
        var arguments: [String: JSONValue] = [:]
        arguments["selector"] = selector.map(JSONValue.string)
        arguments["max_length"] = maxLength.map { .int(Int64($0)) }
        let reply = try await pageAction("read", arguments: arguments)
        if reply.isError == true { throw AgentBridgeError.javaScriptFailed(reply.content.replacingOccurrences(of: "Error: ", with: "", options: .anchored)) }
        return reply.content
    }
}
