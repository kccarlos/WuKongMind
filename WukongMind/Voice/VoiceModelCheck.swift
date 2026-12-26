import CryptoKit
import Foundation

/// Finds out which live models can hold this app's conversation by asking Google, not from a list of names, so a
/// model released later is offered without an app update.
///
/// Google's model list only narrows the search (`DiscoveredModel.mayBeLive`): it doesn't say who takes text notes,
/// speaks, or needs settings this app doesn't send, and it gives `gemini-live-1` no methods at all. So each
/// candidate gets the setup a real session sends, then one silent note. Google closes the connection with 1007 when
/// the model can't take either. Nothing asks for an answer, so the model generates nothing, and nothing about the
/// user or the page is sent.
@MainActor
final class VoiceModelCheck {
    enum Verdict: String, Codable {
        case suitable
        case unsuited
    }

    /// Kept verdicts, for one key and one build: another build may send another setup.
    private struct Saved: Codable {
        var context: String
        var verdicts: [String: Verdict]
    }

    static let note = "[note] The conversation has not started yet."
    /// How long Google may take to accept a setup.
    static let setupTimeout: TimeInterval = 10
    /// How long to listen for a refusal of the note (it came within half a second, 2026-12-26).
    static let noteTimeout: TimeInterval = 3
    /// AI Studio limits the live sessions a key may have open.
    static let connectionsAtOnce = 3
    private static let savedKey = "voice.modelCheck"

    private let defaults: UserDefaults?
    private let transport: LiveTransportFactory
    private let clock: VoiceClock
    private let build: String

    init(
        defaults: UserDefaults? = .standard,
        transport: @escaping LiveTransportFactory = { WebSocketLiveTransport() },
        clock: VoiceClock = SystemVoiceClock(),
        build: String = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
    ) {
        self.defaults = defaults
        self.transport = transport
        self.clock = clock
        self.build = build
    }

    /// The verdicts known for `apiKey`.
    func saved(apiKey: String) -> [String: Verdict] {
        guard let data = defaults?.data(forKey: Self.savedKey),
              let saved = try? JSONDecoder().decode(Saved.self, from: data),
              saved.context == context(apiKey) else { return [:] }
        return saved.verdicts
    }

    /// Checks the candidates in `models` that have no verdict yet (with `again`, also the refused ones) and returns
    /// every verdict. A model that couldn't be checked (no network, a limit) has none and is asked again next time.
    func verdicts(for models: [DiscoveredModel], apiKey: String, again: Bool = false) async -> [String: Verdict] {
        var verdicts = saved(apiKey: apiKey)
        var waiting = models.filter { model in
            model.mayBeLive == true && (verdicts[model.id] == nil || (again && verdicts[model.id] == .unsuited))
        }.map(\.id)[...]
        guard !waiting.isEmpty else { return verdicts }
        await withTaskGroup(of: (String, Verdict?).self) { group in
            for id in waiting.prefix(Self.connectionsAtOnce) {
                group.addTask { await (id, self.ask(id, apiKey: apiKey)) }
            }
            waiting = waiting.dropFirst(Self.connectionsAtOnce)
            for await (id, verdict) in group {
                if let verdict { verdicts[id] = verdict }
                if let next = waiting.popFirst() {
                    group.addTask { await (next, self.ask(next, apiKey: apiKey)) }
                }
            }
        }
        if let data = try? JSONEncoder().encode(Saved(context: context(apiKey), verdicts: verdicts)) {
            defaults?.set(data, forKey: Self.savedKey)
        }
        return verdicts
    }

    /// Nil when the answer says nothing about the model.
    private func ask(_ model: String, apiKey: String) async -> Verdict? {
        guard !Task.isCancelled,
              let setup = try? GeminiLive.encode(.setup(Self.setup(model: model))),
              let note = try? GeminiLive.encode(.content(Self.note, turnComplete: false)) else { return nil }
        let connection = transport()
        defer { connection.close() }
        do { try await connection.connect(GeminiLive.Endpoint.aiStudio.request(apiKey: apiKey)) } catch { return nil }
        connection.send(setup)
        var accepted = false
        var timer = close(connection, after: Self.setupTimeout)
        for await frame in connection.frames where !accepted && GeminiLive.decode(frame)?.setupComplete == true {
            accepted = true
            timer.cancel()
            connection.send(note)
            timer = close(connection, after: Self.noteTimeout)
        }
        timer.cancel()
        switch connection.closeReason?.code {
        case LiveClose.invalidPayload: return .unsuited
        case LiveClose.normalClosure where accepted: return .suitable
        default: return nil
        }
    }

    private func close(_ connection: LiveTransport, after seconds: TimeInterval) -> Task<Void, Never> {
        Task { [clock] in
            try? await clock.sleep(for: seconds)
            if !Task.isCancelled { connection.close() }
        }
    }

    /// A session's setup with the default voice settings and the browse tools, without the page's vocabulary.
    static func setup(model: String) -> GeminiLive.Setup {
        let browse = BrowseToolContext(navigator: nil, site: SiteRegistry.standard.voiceFallback)
        return GeminiLive.Setup(
            endpoint: .aiStudio,
            model: model,
            voice: VoiceCatalog.defaultVoice,
            instructions: VoiceInstructions.system(answerLength: .normal, eyesFree: false),
            functions: VoiceDeclarations.all(registry: ToolRegistry(tools: ToolRegistry.browseTools(browse: browse))),
            resumptionHandle: nil
        )
    }

    private func context(_ apiKey: String) -> String {
        let key = SHA256.hash(data: Data(apiKey.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
        return "\(build)-\(key)"
    }
}
