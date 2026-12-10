import Foundation

/// `suggest_next`: the next requests the model offers under its answer. `AgentLoop` offers the tool
/// and answers it itself: it is never dispatched and never a step.
enum AgentNextSteps {
    static let toolName = "suggest_next"

    static func steps(in call: AgentModelToolCall) -> [String] { [] }

    static func filter(_ items: [String]) -> [String] { items }
}
