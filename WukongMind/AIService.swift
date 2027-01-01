import CryptoKit
import Foundation
import UIKit

/// Token use of streamed completions (`streamText`, so `complete` and `generateSummary`), for the
/// One loop comparison's report (design-one-loop.md "Token reporting"). Only one provider family
/// reports into it: the comparison's Agent model's (`coveredFamily`). A call from any other family
/// is counted as uncovered, so the totals read "n/a" rather than a false 0.
/// Set it for a block of work with `TokenUsageSink.$current.withValue(sink) { … }`.
final class TokenUsageSink: @unchecked Sendable {
    /// The comparison's Agent model family. Anthropic streams report usage with no request option.
    static let coveredFamily: AIProvider = .anthropic
    @TaskLocal static var current: TokenUsageSink?

    private let lock = NSLock()
    private var input = 0
    private var output = 0
    private var uncovered = 0
    private var calls = 0

    static func covers(_ provider: AIProvider) -> Bool { provider == coveredFamily }

    /// One finished call: its usage, or nil when its family doesn't report here.
    func record(_ usage: AgentTokenUsage?) {
        lock.withLock {
            calls += 1
            if let usage {
                input += usage.inputTokens
                output += usage.outputTokens
            } else {
                uncovered += 1
            }
        }
    }

    var callCount: Int { lock.withLock { calls } }
    /// The summed usage, or nil ("n/a") when any call was uncovered. No calls is a true zero.
    var usage: AgentTokenUsage? {
        lock.withLock { uncovered > 0 ? nil : AgentTokenUsage(inputTokens: input, outputTokens: output) }
    }
}

/// Finished section texts of long summaries, in memory only (gone on quit), so that a summary made
/// again after a pause or a failure does not ask for them again. `AppModel` drops a topic's sections
/// when its summary completes, is cancelled or is deleted.
final class SummarySectionCache {
    /// The topic whose summary is being made; nil keeps and reuses nothing.
    @TaskLocal static var job: String?
    static let maxSections = 60
    static let maxBytes = 1_000_000

    /// Oldest first.
    @MainActor private var kept: [(key: SHA256.Digest, job: String, text: String)] = []

    static func key(provider: AIProvider, model: String, prompt: String, section: String) -> SHA256.Digest {
        SHA256.hash(data: Data([provider.rawValue, model, prompt, section].joined(separator: "\0").utf8))
    }

    @MainActor func text(for key: SHA256.Digest) -> String? {
        kept.first { $0.key == key }?.text
    }

    @MainActor func store(_ text: String, for key: SHA256.Digest, job: String) {
        // A cancelled or paused job's late (maybe cut off) answer is not a finished section.
        guard !Task.isCancelled else { return }
        kept.append((key, job, text))
        while kept.count > Self.maxSections || kept.reduce(0, { $0 + $1.text.utf8.count }) > Self.maxBytes {
            kept.removeFirst()
        }
    }

    @MainActor func drop(job: String) { kept.removeAll { $0.job == job } }

    @MainActor func removeAll() { kept = [] }
}

/// A failed request that another try may fix, carrying the error to show if retrying ends.
struct RetryableFailure: Error {
    let error: any Error
    /// The server's `Retry-After` in seconds, when it gave one.
    var retryAfter: TimeInterval?

    /// A request that never got an answer: row (e) applies.
    var transport: URLError? { error as? URLError }

    /// A tool turn's request that got no answer; nil once it was cancelled.
    init?(transport error: URLError) {
        guard error.code != .cancelled else { return nil }
        self.error = error
    }

    /// Row (c)'s statuses, for a tool turn.
    init?(status: Int, detail: String, retryAfterHeader: String?) {
        guard [429, 500, 502, 503, 504, 529].contains(status) else { return nil }
        error = AssistantError.http(status, detail)
        retryAfter = retryAfterHeader.flatMap { Double($0.trimmingCharacters(in: .whitespaces)) }.map { max(0, $0) }
    }

    /// A stream retries overload only: 529, or 503 whose body says "overloaded".
    init?(overloaded status: Int, detail: String, retryAfterHeader: String?) {
        guard status == 529 || (status == 503 && detail.localizedCaseInsensitiveContains("overloaded")) else { return nil }
        self.init(status: status, detail: detail, retryAfterHeader: retryAfterHeader)
    }

    /// An error event in the stream, `{"type":"error","error":{"type":"overloaded_error",…}}`.
    init?(streamLine line: String) {
        guard line.hasPrefix("data:"),
              let data = line.dropFirst(5).trimmingCharacters(in: .whitespaces).data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              json["type"] as? String == "error",
              let failure = json["error"] as? [String: Any],
              failure["type"] as? String == "overloaded_error"
        else { return nil }
        error = AssistantError.http(529, (failure["message"] as? String) ?? "Overloaded")
    }
}

/// The requests one model turn has made (rows (c) to (f) of design-agent-recovery.md). The agent
/// loop shares one across its context-length resend; used by one request at a time.
final class ModelTurnTries: @unchecked Sendable {
    static let requestLimit = 5
    @TaskLocal static var current: ModelTurnTries?

    var requests = 0
    var retries = 0
    var retriedTimeout = false
    var resentAfterBackground = false
    let onRetry: @Sendable (ModelRetry) async -> Void

    init(onRetry: @escaping @Sendable (ModelRetry) async -> Void = { _ in }) {
        self.onRetry = onRetry
    }
}

/// Whether the app is in front, for row (e) of the recovery table; tests fake it.
@MainActor
protocol AppForeground: AnyObject, Sendable {
    /// How often the app has gone to the background.
    var departures: Int { get }
    var isInBackground: Bool { get }
}

@MainActor
private final class SystemForeground: AppForeground {
    static let shared = SystemForeground()
    private(set) var departures = 0
    var isInBackground: Bool { UIApplication.shared.applicationState == .background }

    private init() {
        _ = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.departures += 1 }
        }
    }
}

/// Not final so tests can stand in for the provider (streams, gated answers).
class AIService: @unchecked Sendable {
    private let session: URLSession
    /// Nil is the app itself; tests pass a fake.
    var foreground: AppForeground?
    let summarySections = SummarySectionCache()
    /// How the overload retry waits; tests pass a recorder. Cancelling the task ends the wait at once.
    var overloadWait: @Sendable (TimeInterval) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }

    @MainActor private var app: AppForeground { foreground ?? SystemForeground.shared }

    /// Sends `attempt` again while it throws `RetryableFailure` and the recovery table allows
    /// (design-agent-recovery.md, rows (c) to (f)), then rethrows the underlying error.
    /// A stream only throws it before anything of the turn has streamed; after a delta it throws a
    /// plain error, and the person's `retryLastTurn()` stays the way to retry. Stop cancels the
    /// task, which ends a wait with `CancellationError`.
    private func retrying<T>(_ attempt: () async throws -> T) async throws -> T {
        let delays: [TimeInterval] = [2, 6]
        let longestWait: TimeInterval = 20
        let turn = ModelTurnTries.current ?? ModelTurnTries()
        let app = await app
        while true {
            let departures = await app.departures
            let startedAway = await app.isInBackground
            turn.requests += 1
            do {
                return try await attempt()
            } catch let failed as RetryableFailure {
                guard turn.requests < ModelTurnTries.requestLimit else { throw failed.error }
                if let transport = failed.transport {
                    let left = await app.departures != departures
                    let away = await app.isInBackground
                    if startedAway || left || away, !turn.resentAfterBackground {
                        turn.resentAfterBackground = true
                        while await app.isInBackground { try await Task.sleep(for: .milliseconds(500)) }
                        continue
                    }
                    if transport.code == .timedOut {
                        guard !turn.retriedTimeout else { throw transport }
                        turn.retriedTimeout = true
                        await turn.onRetry(ModelRetry(attempt: 2, of: 2))
                        continue
                    }
                    guard NetworkFailure.classify(transport) != nil else { throw transport }
                }
                guard turn.retries < delays.count else { throw failed.error }
                let wait = failed.retryAfter ?? delays[turn.retries]
                guard wait <= longestWait else { throw failed.error }
                turn.retries += 1
                await turn.onRetry(ModelRetry(attempt: turn.retries + 1, of: delays.count + 1))
                try await overloadWait(wait)
            }
        }
    }

    private func overloaded(_ error: AssistantError, _ response: URLResponse) -> Error {
        guard case .http(let status, let detail) = error, let http = response as? HTTPURLResponse,
              let signal = RetryableFailure(overloaded: status, detail: detail, retryAfterHeader: http.value(forHTTPHeaderField: "Retry-After"))
        else { return error }
        return signal
    }
    /// The Apple Intelligence provider (FoundationModels); tests pass a fake.
    let appleIntelligence: AppleIntelligenceServing
    /// The AI data consent backstop (`AIDataConsent.swift`), checked before
    /// every request that sends content to a third-party provider (both
    /// `streamText` and `completeToolTurn`). Until `AppModel` installs its
    /// check, third-party requests are refused.
    var consentCheck: @MainActor (AIProvider, ProviderConfiguration) throws -> Void = { provider, configuration in
        if provider.requiresDataConsent(baseURL: configuration.baseURL) {
            throw AssistantError.aiConsentRequired(provider)
        }
    }

    /// Authorizes user-initiated requests via the task-local hook (if any), then
    /// enforces the non-asking backstop as the last line of defence.
    private func authorizeAndCheckConsent(provider: AIProvider, configuration: ProviderConfiguration) async throws {
        if let authorize = AIConsentAuthorization.authorize {
            try await authorize(provider, configuration.baseURL)
        }
        try await consentCheck(provider, configuration)
    }

    init(
        session: URLSession = .shared,
        appleIntelligence: AppleIntelligenceServing = AppleIntelligenceClient.shared
    ) {
        self.session = session
        self.appleIntelligence = appleIntelligence
    }

    func generateSummary(
        content: String,
        configuration: ProviderConfiguration,
        provider: AIProvider,
        customPrompt: String,
        discussion: DiscussionProfile,
        batchLimit: Int = SummaryBatchLimit.default,
        onDelta: @escaping @MainActor (String) -> Void,
        onProgress: @escaping @MainActor (SummaryProgressEvent) -> Void = { _ in }
    ) async throws -> String {
        if provider == .appleIntelligence {
            TokenUsageSink.current?.record(nil)
            return try await appleIntelligenceSummary(
                content: content,
                configuration: configuration,
                customPrompt: customPrompt,
                discussion: discussion,
                onDelta: onDelta,
                onProgress: onProgress
            )
        }
        return try await hierarchicalSummary(
            content: content,
            configuration: configuration,
            provider: provider,
            customPrompt: customPrompt,
            discussion: discussion,
            batchLimit: SummaryBatchLimit.normalized(batchLimit),
            maxLevel: 4,
            onDelta: onDelta,
            onProgress: onProgress
        )
    }

    /// Summarizes in one request, or in batches of `batchLimit` characters
    /// whose summaries are folded (up to `maxLevel` levels) and combined.
    func hierarchicalSummary(
        content: String,
        configuration: ProviderConfiguration,
        provider: AIProvider,
        customPrompt: String,
        discussion: DiscussionProfile,
        batchLimit: Int,
        maxLevel: Int,
        onDelta: @escaping @MainActor (String) -> Void,
        onProgress: @escaping @MainActor (SummaryProgressEvent) -> Void = { _ in }
    ) async throws -> String {
        let chunks = PromptBuilder.splitForHierarchicalSummary(content, limit: batchLimit)
        if chunks.count == 1 {
            await onProgress(.finalStarted(combining: false))
            return try await markedStreamText(
                system: PromptBuilder.summarySystem(custom: customPrompt, discussion: discussion),
                messages: [ChatMessage(role: .user, content: content)],
                configuration: configuration,
                provider: provider,
                onDelta: Self.counting(onDelta, onProgress: onProgress)
            )
        }

        // Summarize each batch, then keep folding the batch summaries until they
        // fit a single request; very long discussions need more than one level.
        var sectionWasCut = false
        var partials = try await summarizeBatches(
            chunks,
            wasCut: &sectionWasCut,
            level: 1,
            discussion: discussion,
            configuration: configuration,
            provider: provider,
            onDelta: onDelta,
            onProgress: onProgress
        )
        var level = 2
        // Bounded so a model that answers at length cannot fold indefinitely.
        while level <= maxLevel,
              partials.count > 1,
              partials.joined(separator: "\n\n---\n\n").count > batchLimit {
            let regrouped = PromptBuilder.splitForHierarchicalSummary(
                partials.joined(separator: "\n\n---\n\n"),
                limit: batchLimit
            )
            partials = try await summarizeBatches(
                regrouped,
                wasCut: &sectionWasCut,
                level: level,
                discussion: discussion,
                configuration: configuration,
                provider: provider,
                onDelta: onDelta,
                onProgress: onProgress
            )
            level += 1
        }

        let combining = String(localized: "Combining section summaries…", comment: "Shown in a long summary while the section summaries are merged")
        await onDelta("\n\n_\(combining)_\n")
        await onProgress(.finalStarted(combining: true))
        return try await markedStreamText(
            system: PromptBuilder.summarySystem(custom: customPrompt, discussion: discussion),
            messages: [
                ChatMessage(
                    role: .user,
                    content: "Create the final summary from these intermediate summaries:\n\n"
                        + partials.joined(separator: "\n\n---\n\n")
                )
            ],
            configuration: configuration,
            provider: provider,
            alreadyCut: sectionWasCut,
            onDelta: Self.counting(onDelta, onProgress: onProgress)
        )
    }

    /// Passes deltas through and reports how many characters have arrived.
    private static func counting(
        _ onDelta: @escaping @MainActor (String) -> Void,
        onProgress: @escaping @MainActor (SummaryProgressEvent) -> Void
    ) -> @MainActor (String) -> Void {
        let received = StreamedCharacters()
        return { delta in
            onDelta(delta)
            received.count += delta.count
            onProgress(.streamed(characters: received.count))
        }
    }

    private func summarizeBatches(
        _ chunks: [String],
        wasCut: inout Bool,
        level: Int,
        discussion: DiscussionProfile,
        configuration: ProviderConfiguration,
        provider: AIProvider,
        onDelta: @escaping @MainActor (String) -> Void,
        onProgress: @escaping @MainActor (SummaryProgressEvent) -> Void
    ) async throws -> [String] {
        await onProgress(.batchesPlanned(level: level, sizes: chunks.map(\.count)))
        var partials: [String] = []
        for (index, chunk) in chunks.enumerated() {
            try Task.checkCancellation()
            let reading = level == 1
                ? String(localized: "Reading section \(index + 1) of \(chunks.count)…", comment: "Shown in a long summary while each section of the discussion is summarized")
                : String(localized: "Reading level \(level) section \(index + 1) of \(chunks.count)…", comment: "Shown in a very long summary while section summaries are condensed again; level is 2, 3, …")
            await onDelta("\n\n_\(reading)_\n")
            await onProgress(.batchStarted(level: level, index: index, count: chunks.count))
            let system = PromptBuilder.chunkPrompt(discussion)
            let job = SummarySectionCache.job
            let key = SummarySectionCache.key(provider: provider, model: configuration.model, prompt: system, section: chunk)
            if job != nil, let kept = await summarySections.text(for: key) {
                partials.append(kept)
            } else {
                let partial = try await streamReply(
                    system: system,
                    messages: [ChatMessage(role: .user, content: chunk)],
                    configuration: configuration,
                    provider: provider,
                    // Batch text is not shown; its length still moves the bar.
                    onDelta: Self.counting({ _ in }, onProgress: onProgress)
                )
                // A cut section is not finished: it is asked for again.
                if let job, !partial.isCut { await summarySections.store(partial.text, for: key, job: job) }
                partials.append(partial.text)
                wasCut = wasCut || partial.isCut
            }
            await onProgress(.batchFinished(level: level, index: index, count: chunks.count))
        }
        return partials
    }

    func answer(
        source: String,
        summary: String,
        history: [ChatMessage],
        contextLimit: Int,
        customPrompt: String,
        discussion: DiscussionProfile,
        configuration: ProviderConfiguration,
        provider: AIProvider,
        onDelta: @escaping @MainActor (String) -> Void,
        summaryIsStale: Bool = false
    ) async throws -> String {
        if provider == .appleIntelligence {
            return try await appleIntelligenceAnswer(
                source: source,
                summary: summary,
                history: history,
                contextLimit: contextLimit,
                customPrompt: customPrompt,
                discussion: discussion,
                configuration: configuration,
                onDelta: onDelta,
                summaryIsStale: summaryIsStale
            )
        }
        let boundedSource = PromptBuilder.boundedForumContext(source, limit: contextLimit)
        return try await markedStreamText(
            system: PromptBuilder.chatSystem(
                custom: customPrompt,
                source: boundedSource,
                summary: summary,
                discussion: discussion,
                summaryIsStale: summaryIsStale
            ),
            messages: Array(history.suffix(24)),
            configuration: configuration,
            provider: provider,
            maxTokens: 4_096,
            onDelta: onDelta
        )
    }

    /// One non-streamed completion; used by the agent planner.
    func complete(
        system: String,
        messages: [ChatMessage],
        configuration: ProviderConfiguration,
        provider: AIProvider,
        maxTokens: Int = 4_096
    ) async throws -> String {
        try await streamText(
            system: system,
            messages: messages,
            configuration: configuration,
            provider: provider,
            maxTokens: maxTokens,
            onDelta: { _ in }
        )
    }

    func discoverModels(
        configuration: ProviderConfiguration,
        provider: AIProvider
    ) async throws -> [DiscoveredModel] {
        if provider == .appleIntelligence {
            // No model list: the system picks the backend.
            let backend = try appleIntelligence.requireBackend()
            return [DiscoveredModel(id: backend.label)]
        }
        if provider == .vertexAI {
            return AIProvider.vertexAIModels.map { DiscoveredModel(id: $0) }
        }
        let base = normalizedBaseURL(configuration.baseURL)
        var request: URLRequest

        switch provider {
        case .gemini:
            guard var components = URLComponents(string: "\(base)/models") else {
                throw AssistantError.invalidResponse
            }
            return try await discoverGeminiModels(components: &components, apiKey: configuration.apiKey)
        case .ollama:
            guard let url = URL(string: "\(base)/api/tags") else {
                throw AssistantError.invalidResponse
            }
            request = URLRequest(url: url)
        default:
            guard let url = URL(string: "\(base)/models") else {
                throw AssistantError.invalidResponse
            }
            request = URLRequest(url: url)
            applyAuthentication(
                to: &request,
                configuration: configuration,
                provider: provider
            )
        }

        let (data, response) = try await session.data(for: request)
        try validate(response: response, data: data)
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            throw AssistantError.invalidResponse
        }

        return Self.parseDiscoveredModels(json: json, provider: provider)
    }

    /// Google lists its models in pages.
    private func discoverGeminiModels(components: inout URLComponents, apiKey: String) async throws -> [DiscoveredModel] {
        var entries: [Any] = []
        var pageToken: String?
        for _ in 0..<10 {
            components.queryItems = [URLQueryItem(name: "key", value: apiKey), URLQueryItem(name: "pageSize", value: "1000")]
                + (pageToken.map { [URLQueryItem(name: "pageToken", value: $0)] } ?? [])
            guard let url = components.url else { throw AssistantError.invalidResponse }
            let (data, response) = try await session.data(for: URLRequest(url: url))
            try validate(response: response, data: data)
            guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                throw AssistantError.invalidResponse
            }
            entries += json["models"] as? [Any] ?? []
            pageToken = json["nextPageToken"] as? String
            if pageToken?.isEmpty ?? true { break }
        }
        return Self.parseDiscoveredModels(json: ["models": entries], provider: .gemini)
    }

    /// Google lists live models with `bidiGenerateContent`, or without any method (`gemini-live-1`, 2026-12-26).
    /// The 2.5 generation, with its 8,192 output tokens, accepts the app's silent notes but doesn't know what they
    /// said and reads tool calls out, which only a paid answer would show.
    private static func mayBeLive(methods: [String], outputTokenLimit: Int?) -> Bool {
        (methods.isEmpty || methods.contains("bidiGenerateContent")) && (outputTokenLimit ?? .max) > 8_192
    }

    static func parseDiscoveredModels(json: [String: Any], provider: AIProvider) -> [DiscoveredModel] {
        switch provider {
        case .gemini:
            let entries = json["models"] as? [[String: Any]] ?? []
            return deduplicatedModels(entries.compactMap { item in
                guard let rawName = item["name"] as? String else { return nil }
                let id = rawName.hasPrefix("models/")
                    ? String(rawName.dropFirst("models/".count))
                    : rawName
                let trimmedID = id.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmedID.isEmpty else { return nil }
                let displayName = (item["displayName"] as? String) ?? (item["display_name"] as? String)
                let methods = item["supportedGenerationMethods"] as? [String] ?? []
                return DiscoveredModel(
                    id: trimmedID, displayName: displayName,
                    mayBeLive: mayBeLive(methods: methods, outputTokenLimit: item["outputTokenLimit"] as? Int) ? true : nil
                )
            })

        case .ollama:
            let entries = json["models"] as? [[String: Any]] ?? []
            return deduplicatedModels(entries.compactMap { item in
                guard let rawName = item["name"] as? String else { return nil }
                let trimmedID = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmedID.isEmpty else { return nil }
                return DiscoveredModel(id: trimmedID)
            })

        case .anthropic:
            let entries = json["data"] as? [[String: Any]] ?? []
            return deduplicatedModels(entries.compactMap { item in
                guard let rawID = item["id"] as? String else { return nil }
                let trimmedID = rawID.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmedID.isEmpty else { return nil }
                let displayName = item["display_name"] as? String
                let createdAt = parseModelTimestamp(item["created_at"]) ?? parseModelTimestamp(item["created"])
                return DiscoveredModel(id: trimmedID, displayName: displayName, createdAt: createdAt)
            })

        default:
            let entries = json["data"] as? [[String: Any]] ?? []
            let unique = deduplicatedModels(entries.compactMap { item in
                guard let rawID = item["id"] as? String else { return nil }
                let trimmedID = rawID.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmedID.isEmpty else { return nil }
                let displayName = (item["display_name"] as? String) ?? (item["name"] as? String)
                let createdAt = parseModelTimestamp(item["created"]) ?? parseModelTimestamp(item["created_at"])
                return DiscoveredModel(id: trimmedID, displayName: displayName, createdAt: createdAt)
            })
            return unique.enumerated()
                .sorted { lhs, rhs in
                    switch (lhs.element.createdAt, rhs.element.createdAt) {
                    case let (leftDate?, rightDate?):
                        if leftDate != rightDate { return leftDate > rightDate }
                        return lhs.offset < rhs.offset
                    case (_?, nil):
                        return true
                    case (nil, _?):
                        return false
                    case (nil, nil):
                        return lhs.element.id < rhs.element.id
                    }
                }
                .map(\.element)
        }
    }

    private static func deduplicatedModels(_ models: [DiscoveredModel]) -> [DiscoveredModel] {
        var seen = Set<String>()
        return models.filter { seen.insert($0.id).inserted }
    }

    private static func parseModelTimestamp(_ raw: Any?) -> Date? {
        if let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() {
            let seconds = number.doubleValue
            guard seconds > 0 else { return nil }
            return Date(timeIntervalSince1970: seconds)
        }
        if let text = raw as? String {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(trimmed) {
                return date
            }
            if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: false).parse(trimmed) {
                return date
            }
            if let seconds = Double(trimmed), seconds > 0 {
                return Date(timeIntervalSince1970: seconds)
            }
        }
        return nil
    }

    func testConnection(
        configuration: ProviderConfiguration,
        provider: AIProvider
    ) async throws {
        if provider.requiresAPIKey && configuration.apiKey.isEmpty {
            throw AssistantError.missingConfiguration(String(localized: "\(provider.displayName) API key is required.", comment: "Error; the placeholder is the AI provider's name"))
        }
        if provider == .vertexAI {
            // The model list is built in, so check the key against the model
            // itself; counting tokens is free and spends no generation quota.
            try validate(configuration: configuration, provider: provider)
            var request = URLRequest(url: try vertexAIURL(configuration: configuration, method: "countTokens"))
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: [
                "contents": [["role": "user", "parts": [["text": "Hello"]]]]
            ])
            applyAuthentication(to: &request, configuration: configuration, provider: provider)
            let (data, response) = try await session.data(for: request)
            try validate(response: response, data: data)
            return
        }
        let models = try await discoverModels(configuration: configuration, provider: provider).map(\.id)
        let chosen = configuration.model.trimmingCharacters(in: .whitespacesAndNewlines)
        if provider != .appleIntelligence, !chosen.isEmpty, !models.isEmpty {
            let matches = models.contains(chosen)
                || (provider == .ollama && models.contains("\(chosen):latest"))
            if !matches {
                throw AssistantError.missingConfiguration(
                    String(
                        localized: "Model “\(chosen)” isn’t available from \(provider.displayName).",
                        comment: "Error when Test Connection finds the server reachable but the chosen model ID is not in its model list; arguments are model name and provider name"
                    )
                )
            }
        }
    }

    /// `{base}/publishers/google/models/{model}:{method}`; the base is the
    /// express-mode host or a project and location path.
    private func vertexAIURL(configuration: ProviderConfiguration, method: String) throws -> URL {
        let base = normalizedBaseURL(configuration.baseURL)
        let escapedModel = configuration.model.addingPercentEncoding(
            withAllowedCharacters: .urlPathAllowed
        ) ?? configuration.model
        guard let url = URL(string: "\(base)/publishers/google/models/\(escapedModel):\(method)")
        else {
            throw AssistantError.invalidResponse
        }
        return url
    }

    func streamText(
        system: String,
        messages: [ChatMessage],
        configuration: ProviderConfiguration,
        provider: AIProvider,
        maxTokens: Int = 16_384,
        onDelta: @escaping @MainActor (String) -> Void
    ) async throws -> String {
        try await streamReply(
            system: system, messages: messages, configuration: configuration,
            provider: provider, maxTokens: maxTokens, onDelta: onDelta
        ).text
    }

    /// `streamText` for text a person reads: a reply cut at the token limit says so.
    private func markedStreamText(
        system: String,
        messages: [ChatMessage],
        configuration: ProviderConfiguration,
        provider: AIProvider,
        maxTokens: Int = 16_384,
        alreadyCut: Bool = false,
        onDelta: @escaping @MainActor (String) -> Void
    ) async throws -> String {
        let reply = try await streamReply(
            system: system, messages: messages, configuration: configuration,
            provider: provider, maxTokens: maxTokens, onDelta: onDelta
        )
        guard reply.isCut || alreadyCut else { return reply.text }
        await onDelta(AgentModelTurnResponse.cutNotice)
        return reply.text + AgentModelTurnResponse.cutNotice
    }

    /// Not private so tests can stand in for the provider, cut replies included.
    func streamReply(
        system: String,
        messages: [ChatMessage],
        configuration: ProviderConfiguration,
        provider: AIProvider,
        maxTokens: Int = 16_384,
        onDelta: @escaping @MainActor (String) -> Void
    ) async throws -> (text: String, isCut: Bool) {
        if provider == .appleIntelligence {
            TokenUsageSink.current?.record(nil)
            let text = try await appleIntelligenceText(
                system: system,
                messages: messages,
                maxTokens: maxTokens,
                onDelta: onDelta
            )
            return (text, false)
        }
        // Every streamed/completed third-party request (summaries, GM_ai, podcast scripts) comes here.
        try await authorizeAndCheckConsent(provider: provider, configuration: configuration)
        try validate(configuration: configuration, provider: provider)
        var tokenBudgets: [Int] = [
            maxTokens,
            min(maxTokens, 4_096),
            min(maxTokens, 2_048),
            min(maxTokens, 1_024)
        ]
        tokenBudgets = tokenBudgets.reduce(into: []) { budgets, value in
            if !budgets.contains(value) { budgets.append(value) }
        }
        var budgetIndex = 0

        return try await retrying { () async throws -> (text: String, isCut: Bool) in
        while true {
            let requestedMaxTokens = tokenBudgets[budgetIndex]
            let request = try makeRequest(
                system: system,
                messages: messages,
                configuration: configuration,
                provider: provider,
                maxTokens: requestedMaxTokens
            )
            let (bytes, response) = try await session.bytes(for: request)
            guard let http = response as? HTTPURLResponse else {
                throw AssistantError.invalidResponse
            }
            guard (200..<300).contains(http.statusCode) else {
                var body = ""
                for try await line in bytes.lines {
                    body += line
                    if body.count > 1_000 { break }
                }
                let detail = body.isEmpty
                    ? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
                    : String(body.prefix(1_000))
                let indicatesTokenBudget = detail.localizedCaseInsensitiveContains("max_tokens")
                    || detail.localizedCaseInsensitiveContains("max output")
                if http.statusCode == 402,
                   budgetIndex + 1 < tokenBudgets.count,
                   indicatesTokenBudget
                {
                    budgetIndex += 1
                    continue
                }
                throw overloaded(.http(http.statusCode, detail), response)
            }

            var result = ""
            var isCut = false
            let sink = TokenUsageSink.current
            var usage = AgentTokenUsage.zero
            for try await line in bytes.lines {
                try Task.checkCancellation()
                if let signal = RetryableFailure(streamLine: line) {
                    throw result.isEmpty ? signal : signal.error
                }
                if sink != nil, TokenUsageSink.covers(provider) {
                    Self.parseStreamUsage(line: line, into: &usage)
                }
                let parsed = parseDelta(line: line, provider: provider)
                isCut = isCut || AgentModelTurnResponse.isCut(parsed.stopReason)
                guard let delta = parsed.text, !delta.isEmpty else {
                    continue
                }
                result += delta
                await onDelta(delta)
            }
            guard !result.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw AssistantError.emptyResponse
            }
            sink?.record(TokenUsageSink.covers(provider) ? usage : nil)
            return (result, isCut)
        }
        }
    }

    private static func coalesced(_ messages: [ChatMessage]) -> [ChatMessage] {
        var result: [ChatMessage] = []
        for message in messages {
            if let last = result.last, last.role == message.role {
                result[result.count - 1].content = last.content + "\n\n" + message.content
            } else {
                result.append(message)
            }
        }
        return result
    }

    /// Models that think before they answer count the thoughts against the output limit, so a limit
    /// sized for the answer alone can be spent before the first word of it. These get room on top.
    static let thinkingRoom = 16_384

    static func outputLimit(_ maxTokens: Int, model: String, provider: AIProvider) -> Int {
        // OpenRouter-style ids carry the vendor ("openai/o3").
        let model = (model.lowercased().split(separator: "/").last).map(String.init) ?? ""
        let thinks: Bool
        switch provider {
        case .gemini, .vertexAI:
            thinks = ["gemini-2.5", "gemini-3", "gemini-4"].contains { model.contains($0) }
        case .anthropic:
            // From Claude 5 on they think without being asked.
            thinks = ["-haiku-5", "-sonnet-5", "-opus-5", "-fable-5", "-mythos-5"].contains { model.contains($0) }
        case .ollama, .appleIntelligence:
            thinks = false
        default:
            thinks = ["o1", "o3", "o4", "gpt-5", "gpt-6", "gpt-oss", "grok-4", "kimi-k3"].contains { model.hasPrefix($0) }
                || ["reasoner", "-r1", "thinking"].contains { model.contains($0) }
        }
        return thinks ? maxTokens + thinkingRoom : maxTokens
    }

    func makeRequest(
        system: String,
        messages: [ChatMessage],
        configuration: ProviderConfiguration,
        provider: AIProvider,
        maxTokens: Int
    ) throws -> URLRequest {
        let messages = Self.coalesced(messages)
        let base = normalizedBaseURL(configuration.baseURL)
        let url: URL
        var body: [String: Any]

        switch provider {
        case .anthropic:
            guard let endpoint = URL(string: "\(base)/messages") else {
                throw AssistantError.invalidResponse
            }
            url = endpoint
            body = [
                "model": configuration.model,
                "max_tokens": Self.outputLimit(maxTokens, model: configuration.model, provider: provider),
                "system": system,
                "stream": true,
                "messages": messages.map {
                    ["role": $0.role.rawValue, "content": $0.content]
                }
            ]

        case .gemini, .vertexAI:
            let escapedModel = configuration.model.addingPercentEncoding(
                withAllowedCharacters: .urlPathAllowed
            ) ?? configuration.model
            let path = provider == .vertexAI ? "publishers/google/models" : "models"
            guard var components = URLComponents(
                string: "\(base)/\(path)/\(escapedModel):streamGenerateContent"
            ) else {
                throw AssistantError.invalidResponse
            }
            components.queryItems = [URLQueryItem(name: "alt", value: "sse")]
            // Vertex AI takes the key in a header (see applyAuthentication).
            if provider == .gemini {
                components.queryItems?.append(URLQueryItem(name: "key", value: configuration.apiKey))
            }
            guard let endpoint = components.url else { throw AssistantError.invalidResponse }
            url = endpoint
            body = [
                "systemInstruction": ["parts": [["text": system]]],
                "contents": messages.map {
                    [
                        "role": $0.role == .assistant ? "model" : "user",
                        "parts": [["text": $0.content]]
                    ]
                },
                "generationConfig": Self.geminiSettings(maxTokens: maxTokens, model: configuration.model, provider: provider)
            ]

        case .ollama:
            guard let endpoint = URL(string: "\(base)/api/chat") else {
                throw AssistantError.invalidResponse
            }
            url = endpoint
            body = [
                "model": configuration.model,
                "stream": true,
                "options": ["num_predict": maxTokens],
                "messages": [["role": "system", "content": system]]
                    + messages.map {
                        ["role": $0.role.rawValue, "content": $0.content]
                    }
            ]

        default:
            guard let endpoint = URL(string: "\(base)/chat/completions") else {
                throw AssistantError.invalidResponse
            }
            url = endpoint
            body = [
                "model": configuration.model,
                "stream": true,
                "messages": [["role": "system", "content": system]]
                    + messages.map {
                        ["role": $0.role.rawValue, "content": $0.content]
                    }
            ]
            let settings = Self.chatSettings(maxTokens: maxTokens, model: configuration.model, provider: provider, hasTools: false)
            body.merge(settings) { $1 }
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 300
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        // Some OpenAI-compatible hosts (NVIDIA NIM) buffer the whole reply
        // unless the client explicitly accepts server-sent events.
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        applyAuthentication(
            to: &request,
            configuration: configuration,
            provider: provider
        )
        return request
    }

    private func validate(
        configuration: ProviderConfiguration,
        provider: AIProvider
    ) throws {
        guard !configuration.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else {
            throw AssistantError.missingConfiguration(String(localized: "Choose a model in Settings."))
        }
        guard URL(string: configuration.baseURL) != nil else {
            throw AssistantError.missingConfiguration(String(localized: "Enter a valid provider URL."))
        }
        if provider.requiresAPIKey && configuration.apiKey.isEmpty {
            throw AssistantError.missingConfiguration(
                String(localized: "\(provider.displayName) API key is required. Add it in Settings › AI models.", comment: "Error; the placeholder is the AI provider's name. Settings › AI models names the app's own Settings pages.")
            )
        }
    }

    private func applyAuthentication(
        to request: inout URLRequest,
        configuration: ProviderConfiguration,
        provider: AIProvider
    ) {
        switch provider {
        case .anthropic:
            request.setValue(configuration.apiKey, forHTTPHeaderField: "x-api-key")
            request.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version")
        case .vertexAI:
            request.setValue(configuration.apiKey, forHTTPHeaderField: "x-goog-api-key")
        case .gemini, .ollama, .lmStudio:
            break
        default:
            request.setValue(
                "Bearer \(configuration.apiKey)",
                forHTTPHeaderField: "Authorization"
            )
        }
        if provider == .openRouter {
            request.setValue(
                "https://github.com/kccarlos/WuKongMind",
                forHTTPHeaderField: "HTTP-Referer"
            )
            request.setValue("WukongMind", forHTTPHeaderField: "X-Title")
        }
    }

    private func normalizedBaseURL(_ value: String) -> String {
        var result = value.trimmingCharacters(in: .whitespacesAndNewlines)
        while result.hasSuffix("/") { result.removeLast() }
        return result
    }

    private func parseDelta(line: String, provider: AIProvider) -> (text: String?, stopReason: String?) {
        var payload = line
        if payload.hasPrefix("data:") {
            payload = String(payload.dropFirst(5)).trimmingCharacters(in: .whitespaces)
        }
        guard !payload.isEmpty, payload != "[DONE]",
              let data = payload.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            return (nil, nil)
        }

        switch provider {
        case .anthropic:
            let delta = json["delta"] as? [String: Any]
            return (delta?["text"] as? String, delta?["stop_reason"] as? String)
        case .gemini, .vertexAI:
            let candidate = (json["candidates"] as? [[String: Any]])?.first
            let content = candidate?["content"] as? [String: Any]
            let parts = content?["parts"] as? [[String: Any]]
            return (parts?.compactMap { $0["text"] as? String }.joined(), candidate?["finishReason"] as? String)
        case .ollama:
            return ((json["message"] as? [String: Any])?["content"] as? String, json["done_reason"] as? String)
        default:
            let choice = (json["choices"] as? [[String: Any]])?.first
            let delta = choice?["delta"] as? [String: Any]
            return (delta?["content"] as? String, choice?["finish_reason"] as? String)
        }
    }

    /// Anthropic stream usage: `message_start` carries the input (cache reads and writes counted as
    /// `parseToolResponse` does), `message_delta` the output so far (cumulative, so the last wins).
    static func parseStreamUsage(line: String, into usage: inout AgentTokenUsage) {
        guard line.hasPrefix("data:"),
              let data = line.dropFirst(5).trimmingCharacters(in: .whitespaces).data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return }
        switch json["type"] as? String {
        case "message_start":
            guard let counts = (json["message"] as? [String: Any])?["usage"] as? [String: Any] else { return }
            usage.inputTokens = ((counts["input_tokens"] as? Int) ?? 0)
                + ((counts["cache_creation_input_tokens"] as? Int) ?? 0)
                + ((counts["cache_read_input_tokens"] as? Int) ?? 0)
            usage.outputTokens = (counts["output_tokens"] as? Int) ?? usage.outputTokens
        case "message_delta":
            if let output = (json["usage"] as? [String: Any])?["output_tokens"] as? Int { usage.outputTokens = output }
        default:
            break
        }
    }

    private func validate(response: URLResponse, data: Data) throws {
        guard let http = response as? HTTPURLResponse else {
            throw AssistantError.invalidResponse
        }
        guard (200..<300).contains(http.statusCode) else {
            let detail = String(data: data, encoding: .utf8)
                ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
            throw AssistantError.http(http.statusCode, String(detail.prefix(500)))
        }
    }

    // MARK: - Native Tool Calling (Browser Agent)

    func completeToolTurn(
        system: String,
        messages: [AgentModelTurn],
        tools: [AgentToolDefinition],
        configuration: ProviderConfiguration,
        provider: AIProvider,
        maxTokens: Int = 4_096
    ) async throws -> AgentModelTurnResponse {
        try await completeToolTurn(
            system: system, messages: messages, tools: tools, configuration: configuration,
            provider: provider, maxTokens: maxTokens, recorder: nil
        )
    }

    /// As above; `recorder` gets the HTTP exchange (URL without the `key` query item, method,
    /// bodies and status, never the request headers) before the response is validated.
    func completeToolTurn(
        system: String,
        messages: [AgentModelTurn],
        tools: [AgentToolDefinition],
        configuration: ProviderConfiguration,
        provider: AIProvider,
        maxTokens: Int,
        recorder: AgentWireRecorder?
    ) async throws -> AgentModelTurnResponse {
        try Task.checkCancellation()
        guard provider.supportsToolCalling else {
            throw AssistantError.missingConfiguration(
                "\(provider.displayName) does not support browser agent tool calling. Choose a tool-calling model in Settings."
            )
        }
        // Every streamed/completed third-party request (summaries, GM_ai, podcast scripts) comes here.
        try await authorizeAndCheckConsent(provider: provider, configuration: configuration)
        try validate(configuration: configuration, provider: provider)

        let request = try makeToolRequest(
            system: system,
            messages: messages,
            tools: tools,
            configuration: configuration,
            provider: provider,
            maxTokens: maxTokens
        )
        let data = try await retrying { () async throws -> Data in
            let data: Data, response: URLResponse
            do {
                (data, response) = try await session.data(for: request)
            } catch let error as URLError {
                throw RetryableFailure(transport: error) ?? error as Error
            }
            try Task.checkCancellation()
            if let recorder {
                await recorder.record(AgentWireExchange(
                    request: request, response: response, data: data, secrets: [configuration.apiKey]
                ))
            }
            do { try validate(response: response, data: data) } catch AssistantError.http(let status, let detail) {
                let header = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Retry-After")
                throw RetryableFailure(status: status, detail: detail, retryAfterHeader: header)
                    ?? AssistantError.http(status, detail) as Error
            }
            return data
        }

        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw AssistantError.invalidResponse
        }
        var reply = try parseToolResponse(json: json, provider: provider)
        if provider == .anthropic, !reply.toolCalls.isEmpty {
            let thinking = Self.leadingThinking(in: json)
            if !thinking.isEmpty {
                let request = Self.anthropicTurns(from: messages, system: system, tools: Self.anthropicTools(tools))
                reply.toolCalls[0].thinking = AgentModelThinking(
                    prefix: request.prefix, blocks: thinking, previous: request.lastThinking
                )
            }
        }
        return reply
    }

    func makeToolRequest(
        system: String,
        messages: [AgentModelTurn],
        tools: [AgentToolDefinition],
        configuration: ProviderConfiguration,
        provider: AIProvider,
        maxTokens: Int
    ) throws -> URLRequest {
        let base = normalizedBaseURL(configuration.baseURL)
        let url: URL
        var body: [String: Any]

        switch provider {
        case .anthropic:
            guard let endpoint = URL(string: "\(base)/messages") else {
                throw AssistantError.invalidResponse
            }
            url = endpoint
            // Prompt caching (WUKO-73): tools, system and earlier turns stay byte-identical
            // across turns and page changes, so one breakpoint ends the system prompt and
            // one ends the newest turn; the next request reads everything before it.
            let wireTools = Self.anthropicTools(tools)
            var anthropicTurns = Self.anthropicTurns(from: messages, system: system, tools: wireTools).messages
            Self.markCacheBreakpoint(onLastBlockOf: &anthropicTurns)
            body = [
                "model": configuration.model,
                "max_tokens": Self.outputLimit(maxTokens, model: configuration.model, provider: provider),
                "system": [["type": "text", "text": system, "cache_control": ["type": "ephemeral"]]],
                "messages": anthropicTurns
            ]
            if !tools.isEmpty {
                body["tools"] = wireTools
            }

        case .gemini, .vertexAI:
            let escapedModel = configuration.model.addingPercentEncoding(
                withAllowedCharacters: .urlPathAllowed
            ) ?? configuration.model
            let path = provider == .vertexAI ? "publishers/google/models" : "models"
            guard var components = URLComponents(
                string: "\(base)/\(path)/\(escapedModel):generateContent"
            ) else {
                throw AssistantError.invalidResponse
            }
            if provider == .gemini {
                components.queryItems = [URLQueryItem(name: "key", value: configuration.apiKey)]
            }
            guard let endpoint = components.url else { throw AssistantError.invalidResponse }
            url = endpoint
            body = [
                "systemInstruction": ["parts": [["text": system]]],
                "contents": Self.geminiContents(from: messages),
                "generationConfig": Self.geminiSettings(maxTokens: maxTokens, model: configuration.model, provider: provider)
            ]
            if !tools.isEmpty {
                body["tools"] = [
                    [
                        "functionDeclarations": tools.map { tool in
                            [
                                "name": tool.name,
                                "description": tool.description,
                                "parameters": Self.geminiParameters(from: tool.inputSchema)
                            ]
                        }
                    ]
                ]
            }

        case .ollama:
            guard let endpoint = URL(string: "\(base)/api/chat") else {
                throw AssistantError.invalidResponse
            }
            url = endpoint
            body = [
                "model": configuration.model,
                "stream": false,
                "options": ["num_predict": maxTokens],
                "messages": Self.openAIMessages(system: system, turns: messages, ollamaMode: true)
            ]
            if !tools.isEmpty {
                body["tools"] = Self.openAIToolDefinitions(from: tools)
            }

        default:
            guard let endpoint = URL(string: "\(base)/chat/completions") else {
                throw AssistantError.invalidResponse
            }
            url = endpoint
            body = [
                "model": configuration.model,
                "messages": Self.openAIMessages(system: system, turns: messages, ollamaMode: false)
            ]
            let settings = Self.chatSettings(maxTokens: maxTokens, model: configuration.model, provider: provider, hasTools: !tools.isEmpty)
            body.merge(settings) { $1 }
            if !tools.isEmpty {
                body["tools"] = Self.openAIToolDefinitions(from: tools)
            }
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 300
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        // Sorted keys: the same tools and turns serialize to the same bytes, which the cache needs.
        request.httpBody = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
        applyAuthentication(to: &request, configuration: configuration, provider: provider)
        return request
    }

    /// Puts an ephemeral `cache_control` on the last content block of the last message.
    static func markCacheBreakpoint(onLastBlockOf turns: inout [[String: Any]]) {
        guard var last = turns.last, var blocks = last["content"] as? [[String: Any]], var block = blocks.last else { return }
        block["cache_control"] = ["type": "ephemeral"]
        blocks[blocks.count - 1] = block
        last["content"] = blocks
        turns[turns.count - 1] = last
    }

    private static func anthropicTools(_ tools: [AgentToolDefinition]) -> [[String: Any]] {
        tools.map { tool in
            [
                "name": tool.name,
                "description": tool.description,
                "input_schema": JSONValue.object(tool.inputSchema).toFoundation()
            ]
        }
    }

    /// The thinking blocks a reply starts with. A reply that also thinks further on cannot be rebuilt in its order from
    /// text and calls, so nothing of it is kept.
    private static func leadingThinking(in json: [String: Any]) -> [JSONValue] {
        let blocks = (json["content"] as? [[String: Any]]) ?? []
        func isThinking(_ block: [String: Any]) -> Bool {
            ["thinking", "redacted_thinking"].contains(block["type"] as? String ?? "")
        }
        let leading = blocks.prefix(while: isThinking)
        guard !blocks.dropFirst(leading.count).contains(where: isThinking) else { return [] }
        return leading.compactMap { try? JSONValue.fromFoundation($0) }
    }

    static func anthropicMessages(from turns: [AgentModelTurn]) -> [[String: Any]] {
        anthropicTurns(from: turns, system: "", tools: []).messages
    }

    /// The messages, and the digest of everything up to their end. Kept thinking goes back only where what stands before
    /// it is what stood there when it was made: after trimmed history or another system prompt the API may refuse it.
    private static func anthropicTurns(
        from turns: [AgentModelTurn], system: String, tools: [[String: Any]]
    ) -> (messages: [[String: Any]], prefix: String, lastThinking: JSONValue?) {
        var lastThinking: JSONValue?
        var encoded: [(role: String, blocks: [[String: Any]])] = []
        var hasher = SHA256()
        func hash(_ value: Any) {
            hasher.update(data: (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])) ?? Data())
        }
        func digest() -> String {
            hasher.finalize().map { String(format: "%02x", $0) }.joined()
        }
        hash([system, tools] as [Any])

        func appendBlocks(role: String, _ newBlocks: [[String: Any]]) {
            guard !newBlocks.isEmpty else { return }
            // Thinking is not part of the digest: the API lets the oldest be left out. `previous` guards the run.
            for block in newBlocks where !["thinking", "redacted_thinking"].contains(block["type"] as? String ?? "") {
                hash([role, block] as [Any])
            }
            if let last = encoded.last, last.role == role {
                encoded[encoded.count - 1].blocks.append(contentsOf: newBlocks)
            } else {
                encoded.append((role: role, blocks: newBlocks))
            }
        }

        for turn in turns {
            switch turn {
            case .user(let text):
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else { continue }
                appendBlocks(role: "user", [["type": "text", "text": text]])

            case .assistant(let text, let toolCalls):
                var blocks: [[String: Any]] = []
                if let thinking = toolCalls.first?.thinking, encoded.last?.role != "assistant", thinking.prefix == digest(),
                   lastThinking == nil || lastThinking == thinking.previous {
                    lastThinking = thinking.blocks.last
                    blocks = thinking.blocks.compactMap { $0.toFoundation() as? [String: Any] }
                }
                if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    blocks.append(["type": "text", "text": text])
                }
                for call in toolCalls {
                    blocks.append([
                        "type": "tool_use",
                        "id": call.id,
                        "name": call.name,
                        "input": JSONValue.object(call.arguments).toFoundation()
                    ])
                }
                appendBlocks(role: "assistant", blocks)

            case .toolResults(let results):
                let blocks: [[String: Any]] = results.map { res in
                    let contentField: Any
                    if res.images.isEmpty {
                        contentField = res.content
                    } else {
                        var parts: [[String: Any]] = [
                            ["type": "text", "text": res.content]
                        ]
                        for image in res.images {
                            parts.append([
                                "type": "image",
                                "source": [
                                    "type": "base64",
                                    "media_type": image.mediaType,
                                    "data": image.data
                                ]
                            ])
                        }
                        contentField = parts
                    }
                    return [
                        "type": "tool_result",
                        "tool_use_id": res.toolCallID,
                        "content": contentField,
                        // The API rejects non-text content on an error result (HTTP 400),
                        // so a refusal with screenshots goes as a normal result; its
                        // text still starts with "Error:".
                        "is_error": res.isError && res.images.isEmpty
                    ]
                }
                appendBlocks(role: "user", blocks)
            }
        }

        return (encoded.map { ["role": $0.role, "content": $0.blocks] }, digest(), lastThinking)
    }

    private static func openAIToolDefinitions(from tools: [AgentToolDefinition]) -> [[String: Any]] {
        tools.map { tool in
            [
                "type": "function",
                "function": [
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": JSONValue.object(tool.inputSchema).toFoundation()
                ]
            ]
        }
    }

    private static func openAIMessages(
        system: String,
        turns: [AgentModelTurn],
        ollamaMode: Bool
    ) -> [[String: Any]] {
        var result: [[String: Any]] = [["role": "system", "content": system]]
        for turn in turns {
            switch turn {
            case .user(let text):
                result.append(["role": "user", "content": text])
            case .assistant(let text, let toolCalls):
                if toolCalls.isEmpty {
                    result.append(["role": "assistant", "content": text])
                } else {
                    let callsPayload: [[String: Any]] = toolCalls.map { call in
                        let argumentsField: Any = ollamaMode
                            ? JSONValue.object(call.arguments).toFoundation()
                            : (call.rawArgumentsJSON ?? JSONValue.encodeCompactJSON(call.arguments))
                        return [
                            "id": call.id,
                            "type": "function",
                            "function": [
                                "name": call.name,
                                "arguments": argumentsField
                            ]
                        ]
                    }
                    var msg: [String: Any] = [
                        "role": "assistant",
                        "tool_calls": callsPayload
                    ]
                    if ollamaMode {
                        msg["content"] = text
                    } else {
                        msg["content"] = text.isEmpty ? NSNull() : text
                    }
                    result.append(msg)
                }
            case .toolResults(let results):
                for res in results {
                    var msg: [String: Any] = [
                        "role": "tool",
                        "content": res.content
                    ]
                    if ollamaMode {
                        msg["tool_name"] = res.toolName
                    } else {
                        msg["tool_call_id"] = res.toolCallID
                    }
                    result.append(msg)
                }
                let images = results.flatMap(\.images)
                if !images.isEmpty {
                    if ollamaMode {
                        result.append([
                            "role": "user",
                            "content": "Tool screenshot(s) attached.",
                            "images": images.map(\.data)
                        ])
                    } else {
                        var parts: [[String: Any]] = [
                            ["type": "text", "text": "Tool screenshot(s) attached."]
                        ]
                        for image in images {
                            parts.append([
                                "type": "image_url",
                                "image_url": [
                                    "url": "data:\(image.mediaType);base64,\(image.data)"
                                ]
                            ])
                        }
                        result.append([
                            "role": "user",
                            "content": parts
                        ])
                    }
                }
            }
        }
        return result
    }

    private static func geminiParameters(from schema: [String: JSONValue]) -> Any {
        JSONValue.object(withoutAdditionalProperties(schema)).toFoundation()
    }

    /// Gemini refuses the whole request (HTTP 400) when `additionalProperties` stands at any depth, so it goes from
    /// nested objects and array items too. A parameter that happens to have that name stays.
    private static func withoutAdditionalProperties(_ schema: [String: JSONValue]) -> [String: JSONValue] {
        var copy = schema
        copy.removeValue(forKey: "additionalProperties")
        if case .object(let fields)? = copy["properties"] {
            copy["properties"] = .object(fields.mapValues { field in
                if case .object(let inner) = field { .object(withoutAdditionalProperties(inner)) } else { field }
            })
        }
        if case .object(let items)? = copy["items"] {
            copy["items"] = .object(withoutAdditionalProperties(items))
        }
        return copy
    }

    private static func geminiContents(from turns: [AgentModelTurn]) -> [[String: Any]] {
        var contents: [[String: Any]] = []
        for turn in turns {
            switch turn {
            case .user(let text):
                contents.append([
                    "role": "user",
                    "parts": [["text": text]]
                ])
            case .assistant(let text, let toolCalls):
                var parts: [[String: Any]] = []
                if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    parts.append(["text": text])
                }
                for call in toolCalls {
                    var part: [String: Any] = [
                        "functionCall": [
                            "name": call.name,
                            "args": JSONValue.object(call.arguments).toFoundation()
                        ]
                    ]
                    if let signature = call.thoughtSignature {
                        part["thoughtSignature"] = signature
                    }
                    parts.append(part)
                }
                if !parts.isEmpty {
                    contents.append(["role": "model", "parts": parts])
                }
            case .toolResults(let results):
                var parts: [[String: Any]] = []
                for res in results {
                    parts.append([
                        "functionResponse": [
                            "name": res.toolName,
                            "response": [
                                "result": res.content,
                                "is_error": res.isError
                            ]
                        ]
                    ])
                    for image in res.images {
                        parts.append([
                            "inlineData": [
                                "mimeType": image.mediaType,
                                "data": image.data
                            ]
                        ])
                    }
                }
                if !parts.isEmpty {
                    contents.append(["role": "user", "parts": parts])
                }
            }
        }
        return contents
    }

    private func parseToolResponse(
        json: [String: Any],
        provider: AIProvider
    ) throws -> AgentModelTurnResponse {
        switch provider {
        case .anthropic:
            let blocks = (json["content"] as? [[String: Any]]) ?? []
            var textSegments: [String] = []
            var toolCalls: [AgentModelToolCall] = []
            for block in blocks {
                guard let blockType = block["type"] as? String else { continue }
                switch blockType {
                case "text":
                    if let text = block["text"] as? String, !text.isEmpty {
                        textSegments.append(text)
                    }
                case "tool_use":
                    let id = (block["id"] as? String) ?? UUID().uuidString
                    let name = (block["name"] as? String) ?? ""
                    let inputDict = (block["input"] as? [String: Any]) ?? [:]
                    let parsedArgs = (try? JSONValue.fromFoundation(inputDict).objectValue) ?? [:]
                    toolCalls.append(AgentModelToolCall(id: id, name: name, arguments: parsedArgs))
                default:
                    break
                }
            }
            let usageDict = json["usage"] as? [String: Any]
            let inputTokens = ((usageDict?["input_tokens"] as? Int) ?? 0)
                + ((usageDict?["cache_creation_input_tokens"] as? Int) ?? 0)
                + ((usageDict?["cache_read_input_tokens"] as? Int) ?? 0)
            let outputTokens = (usageDict?["output_tokens"] as? Int) ?? 0
            return AgentModelTurnResponse(
                text: textSegments.joined(separator: "\n"),
                toolCalls: toolCalls,
                stopReason: json["stop_reason"] as? String,
                usage: AgentTokenUsage(
                    inputTokens: inputTokens, outputTokens: outputTokens,
                    cacheReadTokens: usageDict?["cache_read_input_tokens"] as? Int,
                    cacheWriteTokens: usageDict?["cache_creation_input_tokens"] as? Int
                )
            )

        case .gemini, .vertexAI:
            let candidate = (json["candidates"] as? [[String: Any]])?.first
            let content = candidate?["content"] as? [String: Any]
            let parts = (content?["parts"] as? [[String: Any]]) ?? []
            var textSegments: [String] = []
            var toolCalls: [AgentModelToolCall] = []
            for (index, part) in parts.enumerated() {
                if (part["thought"] as? Bool) == true { continue }
                if let text = part["text"] as? String, !text.isEmpty {
                    textSegments.append(text)
                }
                if let fnCall = part["functionCall"] as? [String: Any] {
                    let name = (fnCall["name"] as? String) ?? ""
                    let callID = (fnCall["id"] as? String) ?? "gemini-call-\(index)-\(UUID().uuidString.prefix(8))"
                    let argsObj = (fnCall["args"] as? [String: Any]) ?? [:]
                    let parsedArgs = (try? JSONValue.fromFoundation(argsObj).objectValue) ?? [:]
                    let signature = part["thoughtSignature"] as? String
                    toolCalls.append(
                        AgentModelToolCall(
                            id: callID,
                            name: name,
                            arguments: parsedArgs,
                            thoughtSignature: signature
                        )
                    )
                }
            }
            let usageMeta = json["usageMetadata"] as? [String: Any]
            let inputTokens = (usageMeta?["promptTokenCount"] as? Int) ?? 0
            let outputTokens = (usageMeta?["candidatesTokenCount"] as? Int) ?? 0
            return AgentModelTurnResponse(
                text: textSegments.joined(),
                toolCalls: toolCalls,
                stopReason: candidate?["finishReason"] as? String,
                usage: AgentTokenUsage(
                    inputTokens: inputTokens, outputTokens: outputTokens,
                    cacheReadTokens: usageMeta?["cachedContentTokenCount"] as? Int
                )
            )

        case .ollama:
            let message = (json["message"] as? [String: Any]) ?? [:]
            let text = (message["content"] as? String) ?? ""
            let rawCalls = (message["tool_calls"] as? [[String: Any]]) ?? []
            let toolCalls = rawCalls.enumerated().map { index, rawCall -> AgentModelToolCall in
                let id = (rawCall["id"] as? String) ?? "ollama-call-\(index)-\(UUID().uuidString.prefix(8))"
                let fn = (rawCall["function"] as? [String: Any]) ?? [:]
                let name = (fn["name"] as? String) ?? ""
                if let argDict = fn["arguments"] as? [String: Any] {
                    let parsed = (try? JSONValue.fromFoundation(argDict).objectValue) ?? [:]
                    return AgentModelToolCall(id: id, name: name, arguments: parsed)
                } else if let argString = fn["arguments"] as? String {
                    if let parsed = try? JSONValue.parseObjectJSON(argString) {
                        return AgentModelToolCall(id: id, name: name, arguments: parsed)
                    }
                    return AgentModelToolCall(id: id, name: name, arguments: [:], rawArgumentsJSON: argString)
                }
                return AgentModelToolCall(id: id, name: name, arguments: [:])
            }
            let inputTokens = (json["prompt_eval_count"] as? Int) ?? 0
            let outputTokens = (json["eval_count"] as? Int) ?? 0
            return AgentModelTurnResponse(
                text: text,
                toolCalls: toolCalls,
                stopReason: json["done_reason"] as? String,
                usage: AgentTokenUsage(inputTokens: inputTokens, outputTokens: outputTokens)
            )

        default:
            let choice = (json["choices"] as? [[String: Any]])?.first
            let message = (choice?["message"] as? [String: Any]) ?? [:]
            let text = (message["content"] as? String) ?? ""
            let rawCalls = (message["tool_calls"] as? [[String: Any]]) ?? []
            let toolCalls = rawCalls.enumerated().map { index, rawCall -> AgentModelToolCall in
                let id = (rawCall["id"] as? String) ?? "call-\(index)-\(UUID().uuidString.prefix(8))"
                let fn = (rawCall["function"] as? [String: Any]) ?? [:]
                let name = (fn["name"] as? String) ?? ""
                if let argString = fn["arguments"] as? String {
                    if let parsed = try? JSONValue.parseObjectJSON(argString) {
                        return AgentModelToolCall(id: id, name: name, arguments: parsed)
                    }
                    return AgentModelToolCall(id: id, name: name, arguments: [:], rawArgumentsJSON: argString)
                } else if let argDict = fn["arguments"] as? [String: Any] {
                    let parsed = (try? JSONValue.fromFoundation(argDict).objectValue) ?? [:]
                    return AgentModelToolCall(id: id, name: name, arguments: parsed)
                }
                return AgentModelToolCall(id: id, name: name, arguments: [:])
            }
            let usageDict = json["usage"] as? [String: Any]
            let inputTokens = (usageDict?["prompt_tokens"] as? Int) ?? 0
            let outputTokens = (usageDict?["completion_tokens"] as? Int) ?? 0
            return AgentModelTurnResponse(
                text: text,
                toolCalls: toolCalls,
                stopReason: choice?["finish_reason"] as? String,
                usage: AgentTokenUsage(inputTokens: inputTokens, outputTokens: outputTokens)
            )
        }
    }
}

/// Characters a summary request has streamed so far (only touched by the
/// main-actor delta closure).
private final class StreamedCharacters: @unchecked Sendable {
    var count = 0
}

extension AIService: AgentModelClient {}

// MARK: - Raw capture (design-m3.md, "Developer mode, part 1")

/// Receives each tool turn's HTTP exchange, in turn order. It is never given request headers,
/// so `x-api-key`, `x-goog-api-key` and `Authorization` never reach it.
protocol AgentWireRecorder: Sendable {
    func record(_ exchange: AgentWireExchange) async
}

struct AgentWireExchange: Codable, Equatable, Sendable {
    var url: String
    var method: String
    var requestBody: String
    var status: Int?
    var responseBody: String

    init(url: String, method: String, requestBody: String, status: Int?, responseBody: String) {
        self.url = url
        self.method = method
        self.requestBody = requestBody
        self.status = status
        self.responseBody = responseBody
    }

    /// Drops the `key` query item (Gemini puts the key there) and redacts `secrets` from both bodies.
    init(request: URLRequest, response: URLResponse?, data: Data, secrets: [String]) {
        var url = request.url?.absoluteString ?? ""
        if let requestURL = request.url, var components = URLComponents(url: requestURL, resolvingAgainstBaseURL: false) {
            let kept = components.queryItems?.filter { $0.name != "key" }
            components.queryItems = (kept?.isEmpty ?? true) ? nil : kept
            url = components.url?.absoluteString ?? url
        }
        let body = request.httpBody.map { String(decoding: $0, as: UTF8.self) } ?? ""
        self.init(
            url: UntrustedWebContent.redactSecrets(in: url, secrets: secrets),
            method: request.httpMethod ?? "GET",
            requestBody: UntrustedWebContent.redactSecrets(in: body, secrets: secrets),
            status: (response as? HTTPURLResponse)?.statusCode,
            responseBody: UntrustedWebContent.redactSecrets(in: String(decoding: data, as: UTF8.self), secrets: secrets)
        )
    }
}
