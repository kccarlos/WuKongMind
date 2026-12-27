import Foundation

/// The extension's page actions as tools. Names, texts and parameters are the extension's
/// (Extension/src/shared/tools/tool-definitions.ts), without the clauses on tools the app does not have;
/// docs/wukongmind/page-action-cases.json holds them for the tests of both sides.
extension ToolRegistry {
    static let refParameter = ToolParameterSchema(
        name: "ref",
        type: .integer,
        description: "The number in [ref] from your latest read_page mode 'interactive' output.",
        minimum: 1
    )

    /// A read: it changes nothing and sends nothing, so it asks nothing.
    static func makeScrollTool(bridge: AgentPageDriving) -> AgentTool {
        var container = refParameter
        container.description = "Optional: a scrolling container. \(refParameter.description) Leave out to scroll the page."
        return AgentTool(
            definition: AgentToolDefinition(
                name: "scroll",
                description: """
                Scroll the page, or a scrolling container by its ref from read_page mode 'interactive' (lines marked 'scrolls:'; \
                a ref inside one scrolls that container). It waits up to 1 s for content the scroll loads. The receipt says how far \
                it moved, what is above and below, whether the end was reached and whether new content appeared: on lazy-loading \
                lists, repeat until the end is reached with no new content, then read the page.
                """,
                parameters: [
                    ToolParameterSchema(name: "direction", type: .string, description: "down or up.", enumValues: ["down", "up"]),
                    ToolParameterSchema(
                        name: "amount",
                        type: .string,
                        description: "page (most of a screen, the default), half, or to_end / to_top (all the way, whatever direction says).",
                        enumValues: ["page", "half", "to_end", "to_top"]
                    ),
                    container
                ],
                required: ["direction"]
            ),
            summarizeArguments: { args in
                [args["direction"]?.stringValue, args["amount"]?.stringValue, args["ref"]?.strictIntValue.map { "[\($0)]" }]
                    .compactMap { $0 }.joined(separator: " · ")
            },
            execute: { try await runPageAction("scroll", arguments: $0, bridge: bridge) }
        )
    }

    static func runPageAction(
        _ action: String, arguments: [String: JSONValue], bridge: AgentPageDriving
    ) async throws -> ToolExecutionOutput {
        let reply = try await bridge.pageAction(action, arguments: arguments)
        return ToolExecutionOutput(
            content: reply.content, summary: reply.summary, isError: reply.isError == true,
            touchedURLs: reply.url.map { [$0] } ?? []
        )
    }
}
