#if DEBUG
import Combine
import Foundation
import WebKit

/// `-dc-voice-bench ws://127.0.0.1:PORT`: the voice bench of the extension (Extension/test/bench/voice) measures this
/// app. The app connects out to the bench on the same Mac (a simulator shares its network), does what it is told, and
/// tells what it said and did. Both models are the bench's: every address has to be 127.0.0.1. Nothing is saved.
///
/// A command is `{"id": 1, "do": "open", …}`, its answer `{"id": 1, "ok": true, "value": …}` or `{"id": 1, "ok": false,
/// "error": "…"}`. What happens in between is `{"event": "sound", "at": <ms since 1970>, …}`. All of it goes out through
/// one queue, in the order it happened.
@MainActor
final class VoiceBench {
    static let argument = "-dc-voice-bench"

    struct Refusal: Error, CustomStringConvertible {
        let description: String
        init(_ description: String) { self.description = description }
    }

    private static var running: VoiceBench?

    static func startIfAsked(_ app: AppModel, arguments: [String] = ProcessInfo.processInfo.arguments) {
        guard running == nil, let address = address(in: arguments) else { return }
        let bench = VoiceBench(app: app)
        running = bench
        Task { await bench.run(address) }
    }

    /// Reads aloud without audio hardware, as `VoiceBenchAudio` speaks; nil without the launch argument.
    static func podcastPlayer(arguments: [String] = ProcessInfo.processInfo.arguments) -> PodcastPlayer? {
        guard address(in: arguments) != nil else { return nil }
        let positions = UserDefaults(suiteName: "voice-bench.\(UUID().uuidString)") ?? .standard
        return PodcastPlayer(audio: VoiceBenchPlayer(), session: DisabledPodcastAudioSession(), positions: PodcastPositionStore(defaults: positions))
    }

    /// The only sound of readings that a bench run keeps and deletes; the installation's own is never touched.
    private static let podcasts = FileManager.default.temporaryDirectory
        .appendingPathComponent("voice-bench-\(UUID().uuidString)", isDirectory: true)

    /// Where a bench run keeps the sound of its readings; nil without the launch argument.
    static func podcastDirectory(arguments: [String] = ProcessInfo.processInfo.arguments) -> URL? {
        address(in: arguments) == nil ? nil : podcasts
    }

    static func address(in arguments: [String]) -> URL? {
        guard let index = arguments.firstIndex(of: argument), index + 1 < arguments.count else { return nil }
        return loopback(arguments[index + 1], scheme: "ws")
    }

    /// The address when it is this machine and nothing else.
    static func loopback(_ text: String?, scheme: String) -> URL? {
        guard let text, let url = URL(string: text), url.scheme == scheme, url.host() == "127.0.0.1",
              url.port != nil, url.user() == nil, url.password() == nil else { return nil }
        return url
    }

    private let app: AppModel
    private let link: LiveTransport
    let audio: VoiceBenchAudio
    /// Where the stand-in for Gemini Live listens.
    private var live: URL?
    private var subscriptions: Set<AnyCancellable> = []
    private var watch: Task<Void, Never>?
    private var lastCard: String?

    init(app: AppModel, link: LiveTransport? = nil, audio: VoiceBenchAudio? = nil) {
        let audio = audio ?? VoiceBenchAudio()
        self.app = app
        self.link = link ?? WebSocketLiveTransport()
        self.audio = audio
        audio.onEvent = { [weak self] in self?.tell($0) }
        app.voice.useScriptedSession = true
        app.voice.scriptedAudio = { audio }
        app.voice.scriptedTransport = { [weak self] in VoiceBenchTransport(server: self?.live) }
        prepare()
        observe()
    }

    /// Runs until the bench hangs up.
    func run(_ address: URL) async {
        do { try await link.connect(URLRequest(url: address)) } catch {
            print("[VOICE-BENCH] no bench at \(address): \(error.localizedDescription)")
            return
        }
        send(["event": "hello", "at": Self.ms(Date().timeIntervalSince1970), "version": 1])
        for await frame in link.frames {
            guard let command = try? JSONSerialization.jsonObject(with: frame) as? [String: Any], let id = command["id"] as? Int else { continue }
            // Side by side: the page is read while the user talks.
            Task {
                do {
                    let value = try await perform(command)
                    send(["id": id, "ok": true].merging(value.map { ["value": $0] } ?? [:]) { $1 })
                } catch {
                    send(["id": id, "ok": false, "error": String(describing: error)])
                }
            }
        }
        app.voice.end()
        watch?.cancel()
    }

    // MARK: What the bench asks for

    private func perform(_ command: [String: Any]) async throws -> Any? {
        func text(_ key: String) throws -> String {
            guard let value = command[key] as? String else { throw Refusal("\(key) is missing") }
            return value
        }
        func address(_ key: String) throws -> URL {
            guard let url = Self.loopback(try text(key), scheme: "http") else { throw Refusal("\(key) has to be http://127.0.0.1:PORT") }
            return url
        }
        func samples() throws -> [Int16] {
            guard let data = Data(base64Encoded: try text("pcm")) else { throw Refusal("pcm is not base64") }
            return [Int16](pcm16LE: data)
        }
        switch try text("do") {
        case "open":
            let (page, live, agent) = (try address("url"), try address("live"), try address("agent"))
            use(live: live, agent: agent)
            return try await load(page)
        case "visit":
            return try await load(try address("url"))
        case "load":
            audio.load(try text("clip"), samples: try samples())
        case "background":
            audio.setBackground(try samples())
        case "startVoice":
            try await startVoice()
        case "play":
            try await audio.say(try text("clip"))
        case "readPage":
            return try await read(try text("expression"))
        case "stop":
            app.voice.end()
        case let other:
            throw Refusal("unknown command \(other)")
        }
        return nil
    }

    /// Settings for a user who has a voice and no hands: nobody is there to press Allow. As the bench sets up Chrome.
    private func prepare() {
        app.suppressesPersistence = true
        app.settings.hasCompletedOnboarding = true
        app.settings.acceptedTermsVersion = TermsOfUse.currentVersion
        app.settings.launchLogoAnimationEnabled = false
        app.settings.voiceEnabled = true
        app.settings.voice.provider = .aiStudio
        app.settings.voice.idleTimeout = 600
        app.settings.voiceConsent[VoiceConsent.key(.aiStudio)] = Date()
        app.settings.agentConfirmBeforeWrites = false
        app.settings.agentSaveScriptsWithoutAsking = true
        for provider in [AIProvider.anthropic, .gemini] { app.settings.aiConsent[provider.rawValue] = .allowed(Date()) }
        // No key of the person's own is ever in a bench run.
        for provider in AIProvider.allCases {
            var configuration = app.settings.configuration(for: provider)
            configuration.apiKey = ""
            app.settings.setConfiguration(configuration, for: provider)
        }
    }

    private func use(live: URL, agent: URL) {
        self.live = live
        let model = ModelSelection(provider: .anthropic, model: "claude-sonnet-5-5")
        app.settings.setConfiguration(ProviderConfiguration(model: model.model, baseURL: agent.absoluteString, apiKey: "voice-bench"), for: .anthropic)
        // Reading aloud asks this address for its sound too.
        app.settings.setConfiguration(ProviderConfiguration(model: "", baseURL: live.absoluteString, apiKey: "voice-bench"), for: .gemini)
        for role in [ModelRole.assistant, .browserAgent] { app.settings.setModel(model, for: role) }
        // The sound of an earlier run would be played again without asking for it.
        try? FileManager.default.removeItem(at: Self.podcasts)
    }

    private static let pageWait: Duration = .seconds(30)
    private static let world = WKContentWorld.world(name: "voice-bench")

    /// Loads the page as the user would, and waits for the new document: the old one carries a mark, in a world of its own.
    private func load(_ url: URL) async throws -> Any? {
        let mark = "globalThis.benchWasHere"
        _ = try? await app.browser.webView.evaluateJavaScript("\(mark) = true", in: nil, contentWorld: Self.world)
        app.browser.load(url)
        let deadline = ContinuousClock.now + Self.pageWait
        while ContinuousClock.now < deadline {
            let state = try? await app.browser.webView.evaluateJavaScript(
                "\(mark) ? '' : document.readyState + ' ' + location.origin", in: nil, contentWorld: Self.world
            )
            if state as? String == "complete \(url.scheme ?? "")://127.0.0.1:\(url.port ?? 0)" { return nil }
            try await Task.sleep(for: .milliseconds(50))
        }
        throw Refusal("the page did not load: \(url)")
    }

    private func startVoice() async throws {
        app.voice.start()
        while true {
            guard let session = app.voice.session else {
                throw Refusal("voice did not start: \(app.voice.startFailure?.message ?? "it asked for consent")")
            }
            if session.state.isActive { return }
            if session.state.isOver { throw Refusal("voice did not start: \(session.state)") }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    /// A read-only expression, in the page's own world.
    private func read(_ expression: String) async throws -> Any? {
        let view = app.browser.webView
        do {
            let json = try await view.evaluateJavaScript("JSON.stringify(\(expression))", in: nil, contentWorld: .page)
            guard let text = json as? String else { throw Refusal("nothing came back") }
            return try JSONSerialization.jsonObject(with: Data(text.utf8), options: .fragmentsAllowed)
        } catch {
            // The path tells the bench where the app went when the task's page is gone.
            throw Refusal("\(view.url?.path() ?? "") \(error.localizedDescription)")
        }
    }

    // MARK: What the app says and does

    private func observe() {
        app.podcast.player.$state.map { $0 == .playing }.removeDuplicates().dropFirst().sink { [weak self] isPlaying in
            self?.tell("sound", ["channel": "player", "playing": isPlaying])
        }.store(in: &subscriptions)
        app.podcast.player.$failure.compactMap { $0 }.sink { [weak self] failure in
            self?.tell("playerFailed", ["error": failure])
        }.store(in: &subscriptions)
        app.voice.live.$session.removeDuplicates().sink { [weak self] state in
            guard let state else { return }
            self?.tell("voiceState", ["state": String(describing: state)])
        }.store(in: &subscriptions)
        watch = Task { [weak self] in
            var looked = ContinuousClock.now
            while !Task.isCancelled {
                self?.lookForCard()
                // Nothing on the main actor ran in between: no voice, no Agent, no screen.
                let late = Int((ContinuousClock.now - looked) / .milliseconds(1)) - 100
                if late > 500 { self?.tell("stall", ["ms": late]) }
                looked = .now
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
    }

    private func lookForCard() {
        let card = app.handOffWaitingCard
        guard card?.id != lastCard else { return }
        lastCard = card?.id
        tell("card", ["asks": card?.asks ?? "", "shown": card != nil])
    }

    private func tell(_ event: VoiceBenchAudio.Event) {
        switch event {
        case .speech(let clip, let starts, let at): tell("speech", ["clip": clip, "edge": starts ? "start" : "end"], at: at)
        case .gate(let open, let at): tell("gate", ["open": open], at: at)
        case .begins(let seconds, let at): tell("begins", ["ms": seconds * 1000], at: at)
        case .saying(let text, let at): tell("saying", ["text": text], at: at)
        case .voice(let seconds, let at): tell("voice", ["ms": seconds * 1000], at: at)
        case .words(let text, let at): tell("words", ["text": text], at: at)
        case .turnOver(let at): tell("turnOver", at: at)
        case .rate(let rate, let at): tell("rate", ["rate": rate], at: at)
        case .playing(let playing, let at): tell("sound", ["channel": "voice", "playing": playing], at: at)
        case .cut(let at): tell("cut", at: at)
        case .handedOver(let words, let at): tell("handedOver", ["text": words], at: at)
        }
    }

    private func tell(_ name: String, _ facts: [String: Any] = [:], at time: TimeInterval = Date().timeIntervalSince1970) {
        send(facts.merging(["event": name, "at": Self.ms(time)]) { $1 })
    }

    private static func ms(_ time: TimeInterval) -> Double { (time * 10_000).rounded() / 10 }

    private func send(_ message: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: message) else { return }
        link.send(String(decoding: data, as: UTF8.self))
    }
}

/// Gemini Live's connection, to the bench's stand-in: the same request at another address. Without one nothing opens.
@MainActor
final class VoiceBenchTransport: LiveTransport {
    private let server: URL?
    private let inner: LiveTransport

    init(server: URL?, inner: LiveTransport? = nil) {
        self.server = server
        self.inner = inner ?? WebSocketLiveTransport()
    }

    var frames: AsyncStream<Data> { inner.frames }
    var closeReason: LiveClose? { inner.closeReason }
    func send(_ text: String) { inner.send(text) }
    func close() { inner.close() }

    func connect(_ request: URLRequest) async throws {
        guard let server, let url = request.url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            throw VoiceBench.Refusal("the bench has given no address for the voice model")
        }
        (parts.scheme, parts.host, parts.port) = ("ws", server.host(), server.port)
        var local = request
        local.url = parts.url
        try await inner.connect(local)
    }
}
#endif
