import Foundation

extension AIService {
    /// What a chat-completions request says besides the model and the messages: the output limit, the temperature and
    /// how much the model thinks, in the words its maker accepts. Sources are in the pull request that added this.
    static func chatSettings(maxTokens: Int, model: String, provider: AIProvider, hasTools: Bool) -> [String: Any] {
        let limit = outputLimit(maxTokens, model: model, provider: provider)
        let name = model.lowercased()
        switch provider {
        case .openAI where name.range(of: #"^(o\d|gpt-([5-9]|\d\d))"#, options: .regularExpression) != nil && !name.contains("-chat"):
            // These take no `max_tokens` and no temperature. GPT-6 calls tools here only without thinking.
            var settings: [String: Any] = ["max_completion_tokens": limit]
            if hasTools, name.hasPrefix("gpt-6") { settings["reasoning_effort"] = "none" }
            return settings
        case .deepSeek where hasTools || name == AIProvider.deepSeek.defaultModel:
            // It thinks unless told not to, and with tools it then wants its thoughts sent back, which the app does not
            // do. The default stands in for `deepseek-chat`, which did not think.
            return ["max_tokens": limit, "temperature": 0.2, "thinking": ["type": "disabled"]]
        case .openRouter where name == AIProvider.openRouter.defaultModel:
            // It always thinks, and at the most when nothing is said. Its maker fixes the temperature.
            return ["max_tokens": limit, "reasoning": ["effort": "low"]]
        default:
            return ["max_tokens": limit, "temperature": 0.2]
        }
    }

    /// The same for Gemini, on both of its services.
    static func geminiSettings(maxTokens: Int, model: String, provider: AIProvider) -> [String: Any] {
        let limit = outputLimit(maxTokens, model: model, provider: provider)
        // Google asks to send this model no temperature, and says later ones may refuse it.
        return model.lowercased() == AIProvider.gemini.defaultModel
            ? ["maxOutputTokens": limit] : ["temperature": 0.2, "maxOutputTokens": limit]
    }
}
