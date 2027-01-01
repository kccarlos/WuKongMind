import Foundation

enum AIProvider: String, Codable, CaseIterable, Identifiable, Sendable {
    /// Apple Foundation Models: Private Cloud Compute when available, else
    /// on-device. Listed first so pickers show it first. No key, no base URL.
    case appleIntelligence = "appleintelligence"
    case openRouter = "openrouter"
    case openAI = "openai"
    case anthropic
    case groq
    case gemini
    /// Gemini on Google Cloud Vertex AI with an API key (express mode, or a
    /// project and location in the base URL). Same wire format as `gemini`.
    case vertexAI = "vertexai"
    case ollama
    case xAI = "xai"
    case deepSeek = "deepseek"
    case lmStudio = "lmstudio"
    case nvidia

    var id: String { rawValue }

    var displayName: String {
        switch self {
        // Apple's own name per language ("Apple 智能" in Simplified Chinese).
        case .appleIntelligence: String(localized: "Apple Intelligence", comment: "AI provider name. Use Apple's official name for Apple Intelligence in this language.")
        case .openRouter: "OpenRouter"
        case .openAI: "OpenAI"
        case .anthropic: "Anthropic"
        case .groq: "Groq"
        case .gemini: "Google Gemini"
        case .vertexAI: "Google Vertex AI"
        case .ollama: String(localized: "Ollama (Local)", comment: "AI provider name: Ollama running on the user's own computer. Keep \"Ollama\".")
        case .xAI: "xAI Grok"
        case .deepSeek: "DeepSeek"
        case .lmStudio: String(localized: "LM Studio (Local)", comment: "AI provider name: LM Studio running on the user's own computer. Keep \"LM Studio\".")
        case .nvidia: "NVIDIA NIM"
        }
    }

    /// Each maker's current small or cheap model, checked against its own documentation on 2027-01-01. A request to one
    /// of them must fit `AIService.chatSettings` and `outputLimit`.
    var defaultModel: String {
        switch self {
        // The backend is chosen at run time; records store "On-device" or
        // "Private Cloud Compute" (`RunSettings.resolvingAppleIntelligence`).
        case .appleIntelligence: "Automatic"
        case .openRouter: "moonshotai/kimi-k3.2-flash"
        case .openAI: "gpt-6-luna"
        case .anthropic: "claude-haiku-5-5"
        case .groq: "openai/gpt-oss-20b"
        case .gemini: "gemini-3.5-flash-lite"
        case .vertexAI: "gemini-3.5-flash-lite"
        case .ollama: "llama3.2"
        case .xAI: "grok-4.3"
        case .deepSeek: "deepseek-flash"
        case .lmStudio: "local-model"
        case .nvidia: "deepseek-ai/deepseek-v4-flash-0731"
        }
    }

    var defaultBaseURL: String {
        switch self {
        case .appleIntelligence: ""
        case .openRouter: "https://openrouter.ai/api/v1"
        case .openAI: "https://api.openai.com/v1"
        case .anthropic: "https://api.anthropic.com/v1"
        case .groq: "https://api.groq.com/openai/v1"
        case .gemini: "https://generativelanguage.googleapis.com/v1beta"
        // Express mode's global host. A project key can use
        // https://aiplatform.googleapis.com/v1/projects/<id>/locations/global.
        case .vertexAI: "https://aiplatform.googleapis.com/v1"
        case .ollama: "http://localhost:11434"
        case .xAI: "https://api.x.ai/v1"
        case .deepSeek: "https://api.deepseek.com/v1"
        case .lmStudio: "http://localhost:1234/v1"
        // OpenAI-compatible: /models, /chat/completions, SSE streaming.
        case .nvidia: "https://integrate.api.nvidia.com/v1"
        }
    }

    var requiresAPIKey: Bool {
        self != .ollama && self != .lmStudio && self != .appleIntelligence
    }

    /// Built into the OS (no key, no server address, no model list).
    var isAppleIntelligence: Bool { self == .appleIntelligence }

    /// A model server on the user's own computer (needs a server address).
    var isLocalServer: Bool { self == .ollama || self == .lmStudio }

    /// Native tool calling in `AIService.completeToolTurn` (browser agent).
    var supportsToolCalling: Bool { !isAppleIntelligence }

    /// Multimodal image input capability for future screenshot/vision tools.
    var supportsImageInput: Bool {
        switch self {
        case .anthropic, .openAI, .openRouter, .gemini, .vertexAI, .xAI, .ollama, .lmStudio:
            true
        case .appleIntelligence, .groq, .deepSeek, .nvidia:
            false
        }
    }

    /// The model the Agent gets when it switches to Vertex AI: `gemini-4-argon`
    /// passed Learn on ask 3/3 (WUKO-147), whereas `gemini-3.8-flash` failed
    /// 3/4 on first ask. Requires a project `locations/global` base URL;
    /// express-mode users can pick `gemini-3.8-flash` from the list.
    static let vertexAIDefaultAgentModel = "gemini-4-argon"

    /// Vertex AI has no model list an API key can read, so the picker offers
    /// these Gemini models; any other model ID can still be typed.
    ///
    /// Refresh with `scripts/vertex-models.sh` (see docs/DEVELOPMENT.md), then
    /// verify each new model answers `generateContent` and a tool call with
    /// the real key. Checked 2026-11-17: the `gemini-4-*` models answer (and
    /// call tools; `gemini-4-carbon` is slow) only through a project path with
    /// `locations/global` as the base URL; the express host
    /// (`aiplatform.googleapis.com/v1`) returns 404 for them. Every other
    /// model here works on the express host. `gemini-3-pro-preview` is listed
    /// by gcloud but 404s for this key, so it is left out.
    static let vertexAIModels = [
        "gemini-4-argon",
        "gemini-4-carbon",
        "gemini-4-hydrogen",
        "gemini-3.8-flash",
        "gemini-3.7-flash",
        "gemini-3.6-flash",
        "gemini-3.5-flash",
        "gemini-3.5-flash-lite",
        "gemini-3.1-pro-preview",
        "gemini-3.1-flash-lite",
        "gemini-3-flash-preview",
        "gemini-2.5-pro",
        "gemini-2.5-flash",
        "gemini-2.5-flash-lite"
    ]
}

/// A provider's connection (address and key). `model` is not stored: each
/// role's `ModelSelection` is the only model setting, and
/// `AppSettings.configuration(for: ModelRole)` fills it in for a request;
/// a provider's own configuration carries its default model.
struct ProviderConfiguration: Codable, Equatable, Sendable {
    var model: String
    var baseURL: String
    var apiKey: String

    private enum CodingKeys: String, CodingKey { case baseURL, apiKey }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        model = ""
        baseURL = try container.decode(String.self, forKey: .baseURL)
        apiKey = try container.decodeIfPresent(String.self, forKey: .apiKey) ?? ""
    }

    init(model: String, baseURL: String, apiKey: String) {
        self.model = model
        self.baseURL = baseURL
        self.apiKey = apiKey
    }

    init(provider: AIProvider) {
        model = provider.defaultModel
        baseURL = provider.defaultBaseURL
        apiKey = ""
    }
}

/// Which job a model is chosen for: summaries and watched-topic refreshes use
/// the assistant model; the Agent uses `browserAgent` (with no preset model).
/// A saved `agent` selection from before One loop is not a role any more and
/// is dropped when settings decode. See `AppModel+Models.swift`.
enum ModelRole: String, Codable, CaseIterable, Identifiable, Sendable {
    case assistant
    case browserAgent
    case scripts

    /// The two roles shown in the Assistant panel: Agent and Summaries.
    static let uiRoles: [ModelRole] = [.browserAgent, .assistant]
    /// All roles shown in Settings › Models: Agent, Summaries and Scripts.
    static let settingsRoles: [ModelRole] = [.browserAgent, .assistant, .scripts]

    var id: String { rawValue }
}

/// What a role runs with: nothing yet, or a provider with a model. A provider
/// without a model is `.none`, never an empty model string.
enum ModelChoice: Hashable, Sendable {
    case none
    case model(AIProvider, String)

    /// Trims `model`; an empty one is `.none`.
    init(provider: AIProvider, model: String) {
        let trimmed = model.trimmingCharacters(in: .whitespacesAndNewlines)
        self = trimmed.isEmpty ? .none : .model(provider, trimmed)
    }

    var provider: AIProvider? {
        if case .model(let provider, _) = self { provider } else { nil }
    }

    var model: String? {
        if case .model(_, let model) = self { model } else { nil }
    }
}

/// A provider and one of its models: what a role runs with. The saved form is
/// `{provider, model}` (unchanged since 1.5.0); `choice` is the typed view of it.
struct ModelSelection: Codable, Hashable, Sendable {
    var provider: AIProvider
    var model: String

    /// `.none` while the model is empty or blank.
    var choice: ModelChoice { ModelChoice(provider: provider, model: model) }
    var hasModel: Bool { choice != .none }

    var supportsToolCalling: Bool { provider.supportsToolCalling && hasModel }

    var supportsImageInput: Bool { provider.supportsImageInput && hasModel }
}

struct FavoriteModel: Codable, Hashable, Identifiable, Sendable {
    var provider: AIProvider
    var model: String

    var id: String { "\(provider.rawValue):\(model)" }
}

/// One model from a provider's model list (or its built-in list), in the
/// provider's order with its display name and creation timestamp when given.
struct DiscoveredModel: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var displayName: String?
    var createdAt: Date?
    /// True when the provider's list leaves open that the model holds live conversations (`VoiceModelCheck` asks).
    var mayBeLive: Bool?

    init(id: String, displayName: String? = nil, createdAt: Date? = nil, mayBeLive: Bool? = nil) {
        self.id = id
        self.mayBeLive = mayBeLive
        let trimmed = displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.displayName = if let trimmed, !trimmed.isEmpty { trimmed } else { nil }
        self.createdAt = createdAt
    }

    /// Display name when present and distinct from `id`.
    var distinctDisplayName: String? {
        guard let displayName, displayName != id else { return nil }
        return displayName
    }

    /// Primary row title: `displayName` when distinct, otherwise `id`.
    var title: String { distinctDisplayName ?? id }
}

/// Budget and output truncation defaults for the page browser agent (`WukongMind` M1).
enum BrowserAgentLimits {
    static let defaultMaxSteps = 30
    static let stepRange = 1...200
    static let defaultTruncationLimit = 20_000
    static let truncationRange = 500...500_000

    static func clampSteps(_ value: Int) -> Int {
        min(stepRange.upperBound, max(stepRange.lowerBound, value))
    }

    static func clampTruncationLimit(_ value: Int) -> Int {
        min(truncationRange.upperBound, max(truncationRange.lowerBound, value))
    }
}
