import Foundation

/// The Agent's tools for a research (`ResearchDesk` does the work). Registered only when `ResearchFeature.isOn`.
extension ToolRegistry {
    private static let most = 5

    static func researchTools(desk: ResearchDesk, gate: CrossSiteGate) -> [AgentTool] { [researchPlanTool(desk: desk), researchReadTool(desk: desk, gate: gate)] }

    private static func list(_ args: [String: JSONValue], _ key: String) -> [String] {
        (args[key]?.arrayValue ?? []).compactMap { $0.stringValue?.split(whereSeparator: \.isNewline).joined(separator: " ").trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }.reduce(into: []) { if !$0.contains($1) { $0.append($1) } }
    }

    private static func researchPlanTool(desk: ResearchDesk) -> AgentTool {
        AgentTool(
            definition: AgentToolDefinition(
                name: ResearchTool.plan,
                description: "Start a research on the web over many pages: shows the user a card with the question and the searches, and waits for Start. Nothing is searched before that.",
                parameters: [
                    ToolParameterSchema(name: "question", type: .string, description: "What the user wants to know, as one question, in the user's language.", minLength: 1),
                    ToolParameterSchema(name: "searches", type: .array, description: "3 to 6 short web searches that together answer it, each of a different side. No private detail the user did not ask to search for."),
                    ToolParameterSchema(name: "pages", type: .integer, description: "How many pages to open at most (default \(ResearchFeature.pageLimit)).", minimum: 1, maximum: Double(ResearchFeature.pageLimit))
                ],
                required: ["question", "searches"]
            ),
            customValidate: { args in
                guard (1...6).contains(list(args, "searches").count) else {
                    throw ToolValidationError("Invalid arguments for '\(ResearchTool.plan)': 'searches' needs 3 to 6 short texts.")
                }
            },
            summarizeArguments: { ToolExecutionOutput.defaultSummary(for: $0["question"]?.stringValue ?? "", maxChars: 56) },
            execute: { args in
                try await desk.plan(
                    question: String((args["question"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(500)),
                    searches: list(args, "searches").map { String($0.prefix(200)) }, pages: args["pages"]?.strictIntValue
                )
            }
        )
    }

    private static func researchReadTool(desk: ResearchDesk, gate: CrossSiteGate) -> AgentTool {
        AgentTool(
            definition: AgentToolDefinition(
                name: ResearchTool.read,
                description: "The work of a research: with 'searches' it searches the web and gives the results' addresses; with 'urls' it opens those pages and gives short notes and quotes of each on the question. Give one of the two.",
                parameters: [
                    ToolParameterSchema(name: "searches", type: .array, description: "Up to \(most) searches, first those of the plan, word for word."),
                    ToolParameterSchema(name: "urls", type: .array, description: "Up to \(most) addresses, copied whole from search results.")
                ]
            ),
            customValidate: { args in
                let searches = list(args, "searches"), urls = list(args, "urls")
                guard searches.isEmpty != urls.isEmpty, searches.count + urls.count <= most else {
                    throw ToolValidationError("Invalid arguments for '\(ResearchTool.read)': give 'searches' or 'urls', 1 to \(most) of them.")
                }
            },
            summarizeArguments: { args in
                let searches = list(args, "searches")
                let shown = searches.isEmpty ? list(args, "urls").map { compactTabTargetDisplay($0, maxChars: 32) } : searches
                return ToolExecutionOutput.defaultSummary(for: shown.joined(separator: " · "), maxChars: 72)
            },
            execute: { args in
                try await desk.read(searches: list(args, "searches").map { String($0.prefix(200)) }, urls: list(args, "urls"), gate: gate)
            }
        )
    }
}
