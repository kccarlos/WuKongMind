import Combine
import Foundation

// The live voice session (plan B5): one Gemini Live conversation over a
// `LiveTransport`, with the audio behind `VoiceAudioIO` (`VoiceAudioEngine`)
// and the tools in `VoiceToolBridge`.
//
//   idle → connecting → listening ⇄ thinking ⇄ speaking → ended
//                ↘ failed           ↘ reconnecting ↗
//
// Field lessons it encodes (from field notes of earlier Gemini Live apps):
//
// - A function response is held until the `turnComplete` that follows its
//   call (at most 1.5 s); answered sooner, the model says the function is
//   not available.
// - INTERRUPT is downgraded to WHEN_IDLE while the model speaks or playback
//   still has queued audio (Gemini generates about 4× faster than real time).
// - Briefings (updates that answer no call) are function responses under a
//   made-up id and the name `briefing`.
// - Silent notes (`clientContent`, `turnComplete:false`) go out only while
//   the user and the model are both quiet, and the whole context again after
//   every reconnect: what was sent after the last resumption handle is lost.
// - Speech before the connection is up is kept (the last 3 s) and sent
//   after the setup; it is dropped when the connection fails.
// - Mute sends nothing and never ends the session: muted for a minute with
//   nothing under way, the connection closes (`isParked`), and unmuting
//   resumes the same conversation. When the capture gate closes, about 1 s of comfort
//   noise at real-time pace, then `audioStreamEnd`.
// - AI Studio allows one connection per session (close before resume) and
//   ends sessions at 60 minutes, so a session is refreshed fresh at about
//   54. On Vertex a session resumed from a resumed session loses what it
//   inherited, so a resumed connection's handles are never used: the next
//   reconnect opens a fresh session seeded with the context.
// - A turn that gets no server message for 10 s is a stall: the connection
//   is recycled with the handle.
// - Quiet for the idle timeout (20 s by default) closes the socket; the
//   next tap within 5 minutes resumes with the handle (`Resumption`), so
//   nothing stays open and billed between requests.
// - Watchdogs: a hand-off call the model didn't acknowledge within 1.5 s
//   gets a nudge; a result unspoken for 6 s is re-sent as a turn; tool-call
//   markup spoken as text is cut off and corrected.
// - What the user said and the model left without a tool call or a word of its
//   own for 4 s, the app hands to the Agent (`handOverUnanswered`).

@MainActor
final class VoiceSession: ObservableObject {
    enum State: Equatable {
        case idle
        case connecting
        case listening
        case thinking
        case speaking
        case reconnecting
        case ended(EndReason)
        case failed(Failure)

        var isActive: Bool {
            switch self {
            case .listening, .thinking, .speaking: true
            default: false
            }
        }

        var isOver: Bool {
            switch self {
            case .ended, .failed: true
            default: false
            }
        }
    }

    enum EndReason: Equatable {
        case user
        /// No speech either way for the idle timeout.
        case idle
        /// The model ended it (`end` tool) after its goodbye.
        case model
        /// The cost guard: this session's minutes, or today's, are used up.
        /// It ends after the current answer.
        case sessionLimit
        case dailyLimit
    }

    enum Failure: Error, Equatable {
        /// Voice is off on this device (Settings).
        case disabled
        case noKey
        case consentRequired
        case noVertexProject
        case microphone
        /// iOS Settings has the microphone off for the app.
        case microphoneDenied
        /// Today's minutes are used up.
        case dailyLimit(minutes: Int)
        /// The audio engine couldn't start; its reason, for the user.
        case audio(String)
        /// Google refused the setup, the key or the model (close 1007/1008).
        case refused(String)
        /// Reconnecting kept failing.
        case connectionLost

        /// What the voice UI shows.
        var message: String {
            switch self {
            case .disabled:
                String(localized: "Turn on voice in Settings first.", comment: "Voice session error: voice is off on this device")
            case .noKey:
                String(localized: "Add a Google Gemini or Vertex AI key in Settings › AI models to use voice.", comment: "Voice session error. Settings › AI models names the app's own Settings pages.")
            case .consentRequired:
                String(localized: "Allow sending microphone audio to Google before starting live voice.", comment: "Voice session error: live voice consent has not been granted yet")
            case .noVertexProject:
                String(localized: "Voice on Vertex AI needs your Google Cloud project. Add it in the voice settings.", comment: "Voice session error: Vertex AI needs a project ID")
            case .microphone:
                String(localized: "The microphone isn't available.", comment: "Voice session error")
            case .microphoneDenied:
                String(localized: "WukongMind may not use the microphone.", comment: "Above the browser bar: why voice can't start. Beside it are Open Settings and Type instead")
            case .dailyLimit(let minutes):
                String(localized: "Today’s \(minutes) voice minutes are used up.", comment: "Above the browser bar: why voice can't start. Beside it are Change limit and Type instead")
            case .audio(let reason):
                reason
            case .refused(let reason):
                String(localized: "Google refused the voice session: \(reason)", comment: "Voice session error; the placeholder is Google's reason, in English")
            case .connectionLost:
                String(localized: "The voice connection was lost.", comment: "Voice session error")
            }
        }
    }

    struct Configuration {
        var endpoint: GeminiLive.Endpoint
        var apiKey: String
        var model: String
        var settings: VoiceSettings

        /// Without a `model`, the app's own for the endpoint.
        init(endpoint: GeminiLive.Endpoint, apiKey: String, model: String? = nil, settings: VoiceSettings = VoiceSettings()) {
            self.endpoint = endpoint
            self.apiKey = apiKey
            self.model = model ?? endpoint.defaultModel
            self.settings = settings
        }

        /// The cost guard's limits in seconds (nil: no limit).
        var sessionLimit: TimeInterval? { VoiceSettings.limit(settings.sessionLimitMinutes) }
        var dailyLimit: TimeInterval? { VoiceSettings.limit(settings.dailyLimitMinutes) }
    }

    /// What a session that closed for quiet leaves for the next tap: its
    /// handle, so the next session resumes the conversation instead of this
    /// one staying open and billed (WUKO-124, voice-cost.md). A resumed
    /// session re-bills the old turns, so the handle is kept only briefly.
    struct Resumption: Equatable {
        static let window: TimeInterval = 5 * 60
        var handle: String
        var endedAt: Date
        /// When the model session was opened fresh (AI Studio's 60 minutes).
        var freshAt: Date?
        var endpoint: GeminiLive.Endpoint
        var apiKey: String
        var model = GeminiLive.model
        /// Whose typed chat it knows, and the lines of the chat's record it still remembers.
        var chat: VoiceChatScope?
        var chatLines: Set<String> = []

        func usable(by configuration: Configuration, at now: Date) -> Bool {
            endpoint == configuration.endpoint && apiKey == configuration.apiKey && model == configuration.model
                && now.timeIntervalSince(endedAt) < Self.window
        }
    }

    /// Timers, as named constants so tests and tuning see them.
    struct Timing {
        var toolResponseHold: TimeInterval = 1.5
        var acknowledgementGrace: TimeInterval = 1.5
        var unspokenGrace: TimeInterval = 6
        /// The model acts within about a second; this long after the user's last word the app does it.
        var unansweredAfter: TimeInterval = 4
        /// Words transcribed this long after a spoken confirmation may still belong to it.
        var confirmationTail: TimeInterval = 2
        /// The last words of "read it to me", transcribed late, don't pause the reading they started.
        var readAloudGrace: TimeInterval = 1.5
        var stallAfter: TimeInterval = 10
        /// AI Studio ends a session 60 minutes after it opened.
        var aiStudioMaxAge: TimeInterval = 54 * 60
        var dwell: TimeInterval = 2
        /// After `end`, the goodbye's turn and playback get this long.
        var goodbyeLimit: TimeInterval = 8
        /// The wait before each reconnect attempt in a row; after the last the session fails.
        var reconnectDelays: [TimeInterval] = [0.5, 2, 5]
        var tickInterval: Duration = .milliseconds(100)
        /// Muted this long with nothing under way, the connection closes.
        var parkAfter: TimeInterval = 60
        /// The voice says so once when this much of the allowance is left.
        var runningOutAt: TimeInterval = 2 * 60
    }

    /// Microphone audio kept while connecting: 3 s of 16 kHz PCM16.
    static let earlySpeechLimit = 3 * 32_000

    @Published private(set) var state: State = .idle
    @Published private(set) var isMuted = false
    /// Muted because the user is typing (`setPausedForTyping`), not by them.
    @Published private(set) var isPausedForTyping = false
    /// Muted for long enough that the connection closed; the session goes on, and unmuting connects again.
    @Published private(set) var isParked = false
    /// Whole minutes left of the session's or today's allowance, once it runs out soon.
    @Published private(set) var minutesLeft: Int?
    /// The live transcript lines (the voice bar shows the last one).
    @Published private(set) var lastUserText = ""
    @Published private(set) var lastModelText = ""
    /// Seconds connected in this session.
    @Published private(set) var connectedSeconds: Double = 0
    /// Each finished user utterance (`.voiceUser`) and model reply
    /// (`.voiceReply`), for the conversation (`BrowserAgentSession`).
    /// The date orders the turn against Agent runs: a reply is dated when
    /// its speech (or its turn's tool call) began, so an acknowledgement
    /// stays before the hand-off run it announced.
    var onTranscript: ((BrowserAgentMessage.Role, String, Date) -> Void)?

    /// The note about the user's typed chat, asked for on every connection; nil when there is none or it may not be sent.
    var chatRecord: (() -> String?)?
    /// The chat this conversation is about and what is saved in History now, for a session that goes on with it.
    var chatScope: (() -> VoiceChatScope)?
    /// The user's saved keys: no text with one goes out.
    var secrets: () -> [String] = { [] }
    /// Developer mode: told of every message as it goes out and comes in. It only listens.
    var developerLog: VoiceDeveloperLog?
    /// Trial: one picture of the page when the user starts to speak.
    private(set) lazy var pictures = VoicePictures(
        now: { [clock] in clock.now },
        // No `??` here: "no reason" (nil) would become one.
        rule: { [weak self] in
            guard let self else { return .turnOver }
            return self.pictureRule
        },
        send: { [weak self] in self?.send(.picture($0)) }, log: { [weak self] in self?.developerLog }
    )

    let configuration: Configuration
    var timing = Timing()
    private let makeTransport: LiveTransportFactory
    private let audio: VoiceAudioIO
    let tools: VoiceToolBridge
    private weak var navigator: VoiceNavigator?
    private let clock: VoiceClock
    private let usage: VoiceUsageStore?
    /// Runs the tick loop and the audio; tests drive `tick()` themselves.
    private let runsLoop: Bool

    /// The ticket whose answer may be spoken now. The app asks; the model stays out of it.
    private(set) var confirmation: SpokenConfirmationRun?
    private var isConfirming: Bool { confirmation?.silencesModel ?? false }

    private(set) var context = VoiceContext()
    private var transport: LiveTransport?
    private var connectionSerial = 0
    private var setupDone = false
    /// 0 for a fresh session's connection, n + 1 when resumed from a
    /// generation-n handle.
    private(set) var connectionGeneration = 0
    private(set) var resumptionHandle: String?
    /// When the current model session was opened fresh (AI Studio's limit).
    private(set) var freshAt: Date?
    private var reconnectFailures = 0
    private var reconnectWait: Task<Void, Never>?
    private var isReconnecting = false
    private var pendingReconnect: (reason: ReconnectReason, deadline: Date)?

    // Turn state.
    private var modelSpeaking = false
    private var lastModelOutputAt: Date?
    private var turnCompleteCount = 0
    /// The capture gate is open: the person speaks.
    @Published private(set) var gateOpen = false
    private var sentAudioThisTurn = false
    private var lastUserSpeechAt: Date?
    /// The server transcribed words in the current user turn: a reply is
    /// owed once it ends (noise that opened the gate owes none).
    private var heardThisTurn = false
    private var awaitingReplySince: Date?
    private var lastServerMessageAt: Date?
    private var lastActivityAt: Date?
    private var modelTurnText = ""
    /// Transcript not yet handed to `onTranscript`.
    private var uncommittedUser = ""
    private var userTurnAt: Date?
    private var lastUserCommitAt: Date?
    /// When this turn's model speech, and its first tool call, began.
    private var modelTurnAt: Date?
    private var turnCallAt: Date?

    // Outgoing.
    private struct PendingResponse {
        var id: String
        var name: String
        var serial: Int
        var calledAt: Date
        var turnAtCall: Int
        var outcome: VoiceToolOutcome?
    }
    private var pendingResponses: [PendingResponse] = []
    private var noteQueue: [String] = []
    /// The chat note queued for this connection.
    private var chatNote: String?
    /// The lines of the chat's record in the model's conversation, and those the last resumption handle covers.
    private var chatLines: Set<String> = []
    private var chatLinesKept: Set<String> = []
    private var turnsBeforeChat = 0
    /// The next connection goes on with a conversation that rested: its chat lines are not sent again.
    private var goesOnAfterRest = false
    /// Audio or typed text of the user went out in this session.
    private var userTookATurn = false
    private var briefingQueue: [VoiceBriefing] = []
    /// A turn that asks for a reply, waiting for the connection.
    private var pendingTurn: String?
    private var briefingSequence = 0
    private var comfortNoise: (start: Date, sent: Int)?
    private var earlySpeech: [Data] = []
    private var mutedAt: Date?
    private var noiseSeed: UInt64 = 0x9E37_79B9_7F4A_7C15

    // Watchdogs.
    private var acknowledgementWatch: (since: Date, turn: UUID?)?
    private var unspokenWatch: (since: Date, text: String, turn: UUID?)?
    private var suppressingModelTurn = false
    private var markupCorrectionDue = false
    /// The last answer sent, until the model speaks.
    private var unspokenBriefing: VoiceBriefing?
    private var unanswered = UnansweredSpeech()
    /// What the app handed over itself, and whether the user said something new since.
    private var handedOver: (words: String, at: Date, hasMoreSince: Bool)?
    /// The app, or a card of the Agent, was asking the user something: what they say is for it alone.
    private var ticketHeardAt: Date?
    /// Asked to tell the user something; the model's next turn does, and answers nothing they said.
    private var briefedAt: Date?
    private var turnIsBriefing = false
    private var endRequestedAt: Date?
    private var readAloudStartedAt: Date?
    /// A cost-guard limit was reached: end at the next quiet moment.
    private(set) var limitReached: EndReason?
    private var limitReachedAt: Date?

    // Context.
    private var dwell: (topicKey: String, number: Int, since: Date)?
    private var lastEyesFree: Bool?
    private var usageFlushedAt: Date?
    private var unflushedSeconds: Double = 0
    private var lastUsageTick: Date?
    private var loopTask: Task<Void, Never>?
    private var contextTasks: [Task<Void, Never>] = []

    #if DEBUG
    struct DebugToolEvent: Codable, Equatable {
        var name: String
        var status: String
        var shown: String
    }

    private(set) var debugMicFramesSent = 0
    private(set) var debugAudioFramesSent = 0
    private(set) var debugTextFramesSent = 0
    private(set) var debugUserTurns: [String] = []
    private(set) var debugModelTurns: [String] = []
    private(set) var debugToolEvents: [DebugToolEvent] = []
    private(set) var debugBriefingKinds: [String] = []
    var debugTurnCount: Int { turnCompleteCount }
    var debugConnections: Int { connectionSerial }
    #endif

    enum ReconnectReason: Equatable {
        case goAway
        case stalled
        /// A fresh session before AI Studio's 60-minute limit.
        case refresh
        case dropped
        case sessionGone
        /// The microphone is on again, or a correction needs an answer, after the connection closed while muted.
        case unmuted
    }

    init(
        configuration: Configuration,
        transport: @escaping LiveTransportFactory = { WebSocketLiveTransport() },
        audio: VoiceAudioIO,
        navigator: VoiceNavigator?,
        clock: VoiceClock = SystemVoiceClock(),
        usage: VoiceUsageStore? = VoiceUsageStore(),
        runsLoop: Bool = true
    ) {
        self.configuration = configuration
        makeTransport = transport
        self.audio = audio
        self.navigator = navigator
        self.clock = clock
        self.usage = usage
        self.runsLoop = runsLoop
        tools = VoiceToolBridge(navigator: navigator)
        tools.onBriefing = { [weak self] in self?.brief($0) }
    }

    // MARK: Lifecycle

    /// The handle the next tap may resume with: only after an idle close,
    /// and on Vertex only a fresh connection's (a resumed one's is dropped).
    private(set) var resumption: Resumption?

    /// Opens the session (on demand: the first tap), resuming the previous
    /// one when it closed for quiet a moment ago.
    func start(resuming previous: Resumption? = nil) async {
        guard state == .idle else { return }
        guard !configuration.apiKey.isEmpty else {
            state = .failed(.noKey)
            return
        }
        if let limit = configuration.dailyLimit, todaySeconds >= limit {
            state = .ended(.dailyLimit)
            return
        }
        developerLog?.begin()
        state = .connecting
        lastActivityAt = clock.now
        if runsLoop {
            do {
                try await audio.start(
                    frame: { [weak self] in self?.microphoneFrame($0) },
                    gate: { [weak self] in self?.captureGate(open: $0) }
                )
            } catch VoiceAudioEngine.Failure.microphoneDenied {
                state = .failed(.microphoneDenied)
                return
            } catch {
                state = .failed((error as? LocalizedError)?.errorDescription.map(Failure.audio) ?? .microphone)
                return
            }
            loopTask = Task { @MainActor [weak self] in
                while let self, !self.state.isOver, !Task.isCancelled {
                    try? await Task.sleep(for: self.timing.tickInterval)
                    self.tick()
                }
            }
        }
        // A dead handle falls back to a fresh session (`connectionEnded`).
        // The carried `freshAt` also makes `setupCompleted` send the page
        // note: this session's context is new.
        if let previous, previous.usable(by: configuration, at: clock.now) {
            freshAt = previous.freshAt ?? clock.now
            (chatLines, chatLinesKept, goesOnAfterRest) = (previous.chatLines, previous.chatLines, true)
            await connect(handle: previous.handle)
        } else {
            await connect(handle: nil)
        }
    }

    /// The user ended the session.
    func stop() {
        end(.user)
    }

    /// The audio engine stopped and couldn't be rebuilt.
    func audioFailed() {
        fail(.microphone)
    }

    private func end(_ reason: EndReason) {
        guard !state.isOver else { return }
        if reason == .idle, let handle = resumptionHandle {
            resumption = Resumption(
                handle: handle, endedAt: clock.now, freshAt: freshAt,
                endpoint: configuration.endpoint, apiKey: configuration.apiKey, model: configuration.model,
                chat: chatScope?(), chatLines: chatLinesKept
            )
        }
        finish(.ended(reason))
    }

    private func fail(_ failure: Failure) {
        guard !state.isOver else { return }
        finish(.failed(failure))
    }

    private func finish(_ final: State) {
        confirmation?.handle(.hearingLost)
        pictures.endTurn()
        commitTranscripts()
        earlySpeech = []
        recordUsage()
        flushUsage()
        connectionSerial += 1
        transport?.close()
        transport = nil
        developerLog?.connectionClosed()
        tools.stop()
        audio.flushPlayback()
        audio.stop()
        loopTask?.cancel()
        reconnectWait?.cancel()
        contextTasks.forEach { $0.cancel() }
        contextTasks = []
        state = final
    }

    func setMuted(_ muted: Bool) {
        guard muted != isMuted else { return }
        isMuted = muted
        isPausedForTyping = false
        audio.setMuted(muted)
        guard muted else {
            mutedAt = nil
            lastActivityAt = clock.now
            unpark()
            return
        }
        mutedAt = clock.now
        // Words still on their way approve nothing, and "wait" would not be heard.
        confirmation?.handle(.hearingLost)
        earlySpeech = []
        unanswered = UnansweredSpeech()
        // Mute means send nothing; end the user's turn now if one is open.
        pictures.endTurn(.muted)
        comfortNoise = nil
        if sentAudioThisTurn {
            send(.audioStreamEnd)
            sentAudioThisTurn = false
            if heardThisTurn { awaitingReplySince = clock.now }
        }
    }

    /// The keyboard is up: nothing is heard until the user is back at the page. A Mute of their own stays.
    func setPausedForTyping(_ paused: Bool) {
        guard paused != isPausedForTyping, !(paused && isMuted), !state.isOver else { return }
        setMuted(paused)
        isPausedForTyping = paused
    }

    private func unpark() {
        guard isParked else { return }
        isParked = false
        Task { await reconnect(.unmuted) }
    }

    /// Closes the connection of a session muted for a while; the handle stays for `reconnect(.unmuted)`.
    private func park() {
        recordUsage()
        flushUsage()
        connectionSerial += 1
        transport?.close()
        transport = nil
        setupDone = false
        pendingResponses = []
        developerLog?.connectionClosed()
        pendingReconnect = nil
        resetTurn()
        state = .listening
        isParked = true
    }

    // MARK: Agreeing by voice

    /// Hears for this ticket: the microphone's gate and the transcript go to it, whatever the model makes of them.
    func attach(_ run: SpokenConfirmationRun) {
        // One pair of ears: "wait" would not reach the other one any more, so its countdown is void.
        if let other = confirmation, other !== run { other.handle(.hearingLost) }
        confirmation = run
        if gateOpen { run.handle(.speechBegan) }
    }

    /// Before the app reads out: the model's voice must not run into it, nor come back as an answer.
    func hushModel() {
        audio.flushPlayback()
        modelSpeaking = false
    }

    // MARK: Connection

    private func connect(handle: String?) async {
        let transport = makeTransport()
        connectionSerial += 1
        let serial = connectionSerial
        self.transport = transport
        setupDone = false
        let generation = handle == nil ? 0 : connectionGeneration + 1
        do {
            try await transport.connect(configuration.endpoint.request(apiKey: configuration.apiKey))
        } catch {
            guard serial == connectionSerial else { return }
            // A refusal before opening (the live test budget) keeps its close code.
            let close = error as? LiveClose ?? LiveClose(code: nil, reason: error.localizedDescription)
            await connectionEnded(close, serial: serial, handleUsed: handle)
            return
        }
        guard serial == connectionSerial, !state.isOver else {
            transport.close()
            return
        }
        connectionGeneration = generation
        if handle == nil {
            freshAt = clock.now
            resumptionHandle = nil
            (chatLines, chatLinesKept, goesOnAfterRest) = ([], [], false)
        }
        pictures.connects(resuming: handle != nil)
        send(.setup(setup(handle: handle)))
        let frames = transport.frames
        Task { @MainActor [weak self] in
            for await frame in frames {
                guard let self, serial == self.connectionSerial else { return }
                self.receive(frame)
            }
            guard let self, serial == self.connectionSerial else { return }
            await self.connectionEnded(transport.closeReason ?? LiveClose(code: nil, reason: "Closed"), serial: serial, handleUsed: handle)
        }
    }

    /// The setup for a connection (the whole of it again when resuming).
    func setup(handle: String?) -> GeminiLive.Setup {
        let page = navigator?.pageContext
        return GeminiLive.Setup(
            endpoint: configuration.endpoint,
            model: configuration.model,
            voice: configuration.settings.voiceName,
            instructions: VoiceInstructions.system(
                answerLength: configuration.settings.answerLength,
                eyesFree: eyesFree,
                showsPage: pictures.isPrepared
            ),
            // Declared once per fresh session; a resume sends the same list (the server keeps the old one anyway).
            functions: handle == nil || tools.declaredNames == nil ? tools.declare() : tools.declarations,
            vocabulary: Self.vocabulary(page: page, title: navigator?.pageTitle, secrets: secrets()),
            resumptionHandle: handle,
            showsPage: pictures.isPrepared
        )
    }

    /// Custom vocabulary for transcription: the forum's and page's names.
    static func vocabulary(page: PageContext?, title: String? = nil, secrets: [String] = []) -> [String] {
        guard let page else { return [] }
        var words: [String] = []
        if !page.forumName.isEmpty { words.append(page.forumName) }
        let topicTitle = page.topic?.title.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let pageTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        // Before it is split: the parts of a key would pass.
        let resolvedTitle = UntrustedWebContent.redactSecrets(in: !topicTitle.isEmpty ? topicTitle : pageTitle, secrets: secrets)
            .replacingOccurrences(of: "[REDACTED_API_KEY]", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        if !resolvedTitle.isEmpty {
            words.append(resolvedTitle)
            words += resolvedTitle.split(whereSeparator: { !$0.isLetter && !$0.isNumber })
                .map(String.init)
                .filter { $0.count >= 4 && $0.first?.isUppercase == true }
        }
        var seen = Set<String>()
        return words.filter { seen.insert($0).inserted }.prefix(20).map { $0 }
    }

    private func connectionEnded(_ close: LiveClose, serial: Int, handleUsed: String?) async {
        guard serial == connectionSerial, !state.isOver else { return }
        transport = nil
        let wasSetUp = setupDone
        setupDone = false
        if endRequestedAt != nil {
            end(.model)
            return
        }
        if close.isRefusal, !wasSetUp, handleUsed == nil {
            fail(.refused(close.reason))
            return
        }
        if close.isSessionGone || (!wasSetUp && handleUsed != nil) {
            // A dead handle: start over (one attempt with it is enough).
            resumptionHandle = nil
        }
        await reconnect(close.isSessionGone ? .sessionGone : .dropped, closing: false)
    }

    /// Opens a new connection: resumed with the handle when the rules allow,
    /// else a fresh session seeded with the current context.
    func reconnect(_ reason: ReconnectReason, closing: Bool = true) async {
        guard !isReconnecting, !state.isOver else { return }
        isReconnecting = true
        defer { isReconnecting = false }
        pendingReconnect = nil
        state = .reconnecting
        confirmation?.handle(.hearingLost)
        recordUsage()
        if closing {
            // Close before resume: AI Studio refuses a second connection.
            connectionSerial += 1
            transport?.close()
            transport = nil
        }
        // Calls of the old connection can't be answered on the new one.
        pendingResponses = []
        if var briefing = unspokenBriefing, reason == .stalled || reason == .dropped {
            unspokenWatch = nil
            briefing.isRepeat = true
            briefingQueue.insert(briefing, at: 0)
        }
        developerLog?.connectionClosed()
        resetTurn()
        while !state.isOver {
            reconnectFailures += 1
            guard reconnectFailures <= timing.reconnectDelays.count else {
                fail(.connectionLost)
                return
            }
            // A planned reconnect starts at once; after a drop or a failed attempt the network gets a moment.
            if reconnectFailures > 1 || reason == .dropped {
                let delay = timing.reconnectDelays[reconnectFailures - 1]
                let wait = Task { [clock] in _ = try? await clock.sleep(for: delay) }
                reconnectWait = wait
                await wait.value
                if state.isOver { return }
            }
            let handle = handleForReconnect(reason)
            await connect(handle: handle)
            if transport != nil || state.isOver { return }
        }
    }

    /// The handle a reconnect may present, if any.
    func handleForReconnect(_ reason: ReconnectReason) -> String? {
        switch reason {
        case .refresh, .sessionGone: return nil
        case .goAway, .stalled, .dropped, .unmuted: break
        }
        if !configuration.endpoint.isVertex, let freshAt, clock.now.timeIntervalSince(freshAt) >= timing.aiStudioMaxAge {
            return nil
        }
        return resumptionHandle
    }

    private func resetTurn() {
        developerLog?.microphone(isOpen: false)
        pictures.endTurn(.connecting)
        commitTranscripts()
        developerLog?.forgetSpeech()
        modelSpeaking = false
        gateOpen = false
        sentAudioThisTurn = false
        heardThisTurn = false
        comfortNoise = nil
        awaitingReplySince = nil
        suppressingModelTurn = false
        modelTurnText = ""
        unanswered.nextSentence()
        audio.flushPlayback()
    }

    // MARK: Receiving

    /// One server frame.
    func receive(_ data: Data) {
        guard let message = GeminiLive.decode(data), !state.isOver else { return }
        let now = clock.now
        lastServerMessageAt = now
        developerLog?.received(message)
        if message.setupComplete { setupCompleted() }
        if let update = message.resumption { resumptionUpdated(handle: update.handle, resumable: update.resumable) }
        if let goAway = message.goAway { goAwayReceived(timeLeft: goAway) }
        if message.interrupted {
            // What was said before the cut is a finished reply.
            commitTranscripts()
            modelTurnText = ""
            briefedAt = nil
            unanswered.nextSentence()
            // While a ticket is read out the sound is the app's, not the model's.
            if !isConfirming { audio.flushPlayback() }
            navigator?.pauseReadAloud()
            modelSpeaking = false
            suppressingModelTurn = false
        }
        if let input = message.inputTranscription { userTranscribed(input.text) }
        if !message.audio.isEmpty, !suppressingModelTurn, !isConfirming {
            modelOutput(at: now)
            if !turnIsBriefing {
                let bytes = message.audio.reduce(0) { $0 + $1.count }
                unanswered.modelSpoke(seconds: Double(bytes / 2) / VoiceAudioFormat.playbackRate)
            }
            message.audio.forEach(audio.play)
            developerLog?.sounded()
        }
        if let output = message.outputTranscription { modelTranscribed(output.text, at: now) }
        if !message.toolCalls.isEmpty { message.toolCalls.forEach(toolCalled) }
        if !message.cancelledCalls.isEmpty {
            let cancelled = Set(message.cancelledCalls)
            pendingResponses.removeAll { cancelled.contains($0.id) }
        }
        if message.turnComplete { turnCompleted() }
        #if DEBUG
        if message.turnComplete { (audio as? VoiceBenchAudio)?.turnOver() }
        #endif
        updateState()
    }

    private func setupCompleted() {
        guard !setupDone else { return }
        setupDone = true
        reconnectFailures = 0
        lastUsageTick = clock.now
        // One that never went out on the last connection.
        noteQueue.removeAll { $0 == chatNote }
        let record = chatRecord?()
        chatNote = goesOnAfterRest ? record.flatMap { VoiceChatRecord.note($0, without: chatLines) } : record
        goesOnAfterRest = false
        turnsBeforeChat = turnCompleteCount
        if let record { chatLines.formUnion(VoiceChatRecord.lines(of: record)) }
        let first = freshAt != nil && noteQueue.isEmpty && !context.hasSentPage
        // Context sent after the last handle is lost: send all of it again.
        noteQueue.insert(contentsOf: (chatNote.map { [$0] } ?? []) + context.fullContextNotes(), at: 0)
        if first, let page = navigator?.pageContext { pageChanged(page) }
        state = .listening
        flushBriefings()
        let spokeBefore = !earlySpeech.isEmpty
        sendEarlySpeech()
        // They began to speak while it connected.
        if gateOpen { pictures.speechBegan() } else if spokeBefore { pictures.holdBack(.connecting) }
        if let turn = pendingTurn {
            pendingTurn = nil
            flushNotesBeforeUserTurn()
            sendTurn(turn)
        }
        flushNotes()
    }

    private func sendTurn(_ text: String) {
        userTookATurn = true
        send(.content(text, turnComplete: true))
        awaitingReplySince = clock.now
    }

    private func resumptionUpdated(handle: String?, resumable: Bool) {
        guard resumable, let handle else { return }
        if configuration.endpoint.isVertex, connectionGeneration > 0 {
            // Never resume a resumed session on Vertex: the generation-0
            // handle no longer covers this connection's turns either.
            resumptionHandle = nil
            return
        }
        resumptionHandle = handle
        // One from before a finished turn may be older than the chat note; then the note goes out again after a rest.
        if turnCompleteCount > turnsBeforeChat { chatLinesKept = chatLines }
        pictures.handleArrived()
    }

    private func goAwayReceived(timeLeft: TimeInterval) {
        let deadline = clock.now.addingTimeInterval(max(0, timeLeft - 5))
        let pastAge = !configuration.endpoint.isVertex
            && freshAt.map { clock.now.timeIntervalSince($0) >= timing.aiStudioMaxAge } == true
        pendingReconnect = (pastAge ? .refresh : .goAway, deadline)
    }

    private func userTranscribed(_ text: String) {
        let now = clock.now
        lastUserSpeechAt = now
        lastActivityAt = now
        // Talking over a reading pauses it; `read_aloud` again goes on.
        if !text.allSatisfy(\.isWhitespace),
           readAloudStartedAt.map({ now.timeIntervalSince($0) >= timing.readAloudGrace }) ?? true {
            navigator?.pauseReadAloud()
        }
        if gateOpen || sentAudioThisTurn || heardThisTurn {
            lastUserText += text
        } else {
            lastUserText = text
        }
        heardThisTurn = true
        developerLog?.heardWords(text)
        let startsSentence = uncommittedUser.isEmpty
        if startsSentence { userTurnAt = Date() }
        uncommittedUser += text
        noteTicket(orCard: true)
        confirmation?.handle(.heard(text))
        if !isMuted, ticketHeardAt == nil { unanswered.heard(text, at: now, startsSentence: startsSentence) }
        if !SpokenWords.isFiller(text) { handedOver?.hasMoreSince = true }
        // Words transcribed after the stream ended: the reply is owed now.
        if !gateOpen, !sentAudioThisTurn, comfortNoise == nil, awaitingReplySince == nil { awaitingReplySince = now }
        groundIfNeeded(lastUserText)
    }

    private func modelOutput(at now: Date) {
        if !gateOpen, heardThisTurn { pictures.endTurn() }
        if modelTurnAt == nil {
            modelTurnAt = Date()
            turnIsBriefing = isBriefed(at: now)
            briefedAt = nil
            developerLog?.modelBegan(isBriefing: turnIsBriefing, isUserSpeaking: gateOpen)
        }
        unspokenBriefing = nil
        modelSpeaking = true
        lastModelOutputAt = now
        lastActivityAt = now
        awaitingReplySince = nil
    }

    private func isBriefed(at now: Date) -> Bool { briefedAt.map { now.timeIntervalSince($0) <= timing.unspokenGrace } ?? false }

    /// The model was asked to tell the user something about the work of `turn`.
    private func briefed(about turn: UUID?, isRepeat: Bool = false) {
        developerLog?.briefed(about: turn, isAlone: !isBriefed(at: clock.now), isRepeat: isRepeat)
        briefedAt = clock.now
    }

    private func modelTranscribed(_ text: String, at now: Date) {
        guard !suppressingModelTurn, !isConfirming else { return }
        modelOutput(at: now)
        if !turnIsBriefing { unanswered.modelSaid(text) }
        modelTurnText += text
        lastModelText = modelTurnText
        #if DEBUG
        (audio as? VoiceBenchAudio)?.said(text)
        #endif
        if VoiceWatchdog.markupStart(in: modelTurnText) != nil {
            // Tool markup spoken as text: nothing ran. Cut it off.
            audio.flushPlayback()
            suppressingModelTurn = true
            markupCorrectionDue = true
            modelSpeaking = false
            if let start = VoiceWatchdog.markupStart(in: modelTurnText) {
                lastModelText = String(modelTurnText[..<start]).trimmingCharacters(in: .whitespaces)
            }
        }
    }

    private func turnCompleted() {
        commitTranscripts()
        turnCompleteCount += 1
        pictures.answered()
        heardThisTurn = false
        modelSpeaking = false
        suppressingModelTurn = false
        awaitingReplySince = nil
        modelTurnText = ""
        unanswered.nextSentence()
        // A briefing waits for the end of the turn before it.
        if briefedAt != nil { briefedAt = clock.now }
        if markupCorrectionDue {
            markupCorrectionDue = false
            send(.content(VoiceWatchdog.markupCorrection, turnComplete: true))
            awaitingReplySince = clock.now
        }
        releaseResponses()
    }

    // MARK: Tools

    private func toolCalled(_ call: GeminiLive.FunctionCall) {
        // The user's words come before the tool's effect (a hand-off run); the
        // model's speech is one reply, committed at the turn's end.
        commitUser()
        if !gateOpen, heardThisTurn { pictures.endTurn() }
        if turnCallAt == nil { turnCallAt = Date() }
        let now = clock.now
        lastActivityAt = now
        awaitingReplySince = nil
        let serial = connectionSerial
        pendingResponses.append(PendingResponse(
            id: call.id, name: call.name, serial: serial, calledAt: now, turnAtCall: turnCompleteCount
        ))
        let eyesFree = eyesFree
        // The user has not spoken yet, so the call can only come from what the chat note quotes. Nor can they have
        // asked for the chat.
        let isUnasked = !userTookATurn && !chatLines.isEmpty
        // The person's words are an answer to the app now, not a request to the model. Stopping stays possible.
        let mayRun = !isConfirming || call.name == VoiceTool.end.rawValue
            || (call.name == VoiceTool.handOffToAgent.rawValue && call.args["action"] == "cancel")
        let isLate = isForHandedOverWords(call)
        if !isLate, !isUnasked { unanswered.modelCalledTool() }
        // After `turnCallAt`: its row in the chat stands under the words that announced it and above the run it starts.
        developerLog?.called(call, heldBack: !mayRun ? .confirming : isUnasked ? .unasked : isLate ? .handedOver : nil)
        let turn = developerLog?.newestTurn
        Task { @MainActor [weak self] in
            guard let self else { return }
            var outcome = Self.confirmingOutcome
            if mayRun, isUnasked || isLate {
                outcome = isUnasked ? VoiceToolBridge.unaskedOutcome : Self.handedOverOutcome
            } else if mayRun {
                outcome = await self.tools.handle(call, eyesFree: eyesFree, turn: turn)
            }
            guard let index = self.pendingResponses.firstIndex(where: { $0.id == call.id && $0.serial == serial }) else { return }
            self.pendingResponses[index].outcome = outcome
            self.toolFinished(call, outcome: outcome, calledAt: now, turn: turn)
            self.releaseResponses()
            self.updateState()
        }
    }

    /// Written for the model.
    private static let confirmingOutcome = VoiceToolOutcome(
        response: ["status": "refused", "message": "WukongMind is asking the user itself right now. Do nothing and say nothing about it."],
        scheduling: .silent
    )

    /// Written for the model.
    private static let handedOverOutcome = VoiceToolOutcome(
        response: [
            "status": "already started", "shown": "Nothing more was done.",
            "message": "You were late, so WukongMind has already acted on these words itself. Do nothing more for them and say nothing now. If the Agent has them, its answer arrives as a briefing."
        ],
        scheduling: .silent
    )

    // MARK: Unanswered words

    /// The voice model neither spoke nor called a tool: the app hands the user's own words to the Agent, as
    /// `hand_off_to_agent` would. Works without a connection too.
    private func handOverUnanswered(at now: Date) {
        noteTicket()
        guard let last = unanswered.lastWordAt, now.timeIntervalSince(last) >= timing.unansweredAfter,
              !unanswered.isAnswered, !gateOpen, comfortNoise == nil, endRequestedAt == nil else { return }
        let words = SpokenWords.cleaned(unanswered.words)
        unanswered = UnansweredSpeech()
        if SpokenWords.isGoodbye(words) {
            endRequestedAt = now
            return
        }
        // At a card they are most likely an answer to it, which only the screen takes; a new request would stop its run.
        guard !SpokenWords.isFiller(words), navigator?.handOffWaitingCard == nil else { return }
        // They come before the run in the conversation.
        commitUser()
        lastActivityAt = now
        handedOver = (words, now, false)
        let turn = developerLog?.newestTurn
        Task { @MainActor [weak self] in
            guard let self else { return }
            let outcome = await self.tools.handOver(words, eyesFree: self.eyesFree, turn: turn)
            self.developerLog?.handedOver(
                words, waited: now.timeIntervalSince(last), status: outcome.response["status"]?.stringValue ?? "",
                in: turn, at: now, startedRun: outcome.effect == .handOffStarted
            )
            guard !self.state.isOver else { return }
            let shown = outcome.response["shown"]?.stringValue ?? ""
            let hasStarted = outcome.effect == .handOffStarted
            #if DEBUG
            if hasStarted { (self.audio as? VoiceBenchAudio)?.handedOver(words) }
            #endif
            guard hasStarted || outcome.response["routed"] != nil else {
                self.handedOver = nil
                self.brief(VoiceToolBridge.handOffBriefing(.failed(shown), request: words, turn: turn))
                return
            }
            let note = "[WukongMind: you did not react when the user said \"\(words)\", so the app "
                + (hasStarted ? "handed it to the Agent itself. The answer arrives as a briefing. " : "did it itself: \(shown) ")
                + "Don't do it or hand it off again unless they ask again\(hasStarted ? ", and say nothing now" : "").]"
            // Goes with every later connection too.
            self.context.noteCorrection(note)
            if self.setupDone {
                // Not waiting for quiet: the reply that is owed may never come.
                if self.isSpeaking { self.queueNote(note) } else { self.send(.content(note, turnComplete: false)) }
            }
            // Nothing watches a browser action: how it went is told now.
            if !hasStarted {
                self.brief(VoiceBriefing(kind: .context, facts: outcome.response, scheduling: outcome.scheduling, turn: turn))
            }
            self.updateState()
        }
    }

    /// A call without new words of the user can only be a late one for what the app handed over. Ending and stopping stay
    /// possible.
    private func isForHandedOverWords(_ call: GeminiLive.FunctionCall) -> Bool {
        guard let handedOver, call.name != VoiceTool.end.rawValue,
              call.args["action"] != "cancel", call.args["action"] != "stop" else { return false }
        guard handedOver.hasMoreSince else { return true }
        let request = call.args["request"]?.textValue ?? ""
        return call.name == VoiceTool.handOffToAgent.rawValue && SpokenWords.areSame(request, handedOver.words)
            && !SpokenWords.areSame(request, unanswered.words)
    }

    /// While the app asks the user to confirm something, or the Agent waits at a card, their words are for that and never
    /// a new request, also when they have answered it on the screen since.
    private func noteTicket(orCard: Bool = false) {
        guard isConfirming || (orCard && navigator?.handOffWaitingCard != nil) else { return }
        ticketHeardAt = clock.now
        unanswered = UnansweredSpeech()
    }

    private func toolFinished(_ call: GeminiLive.FunctionCall, outcome: VoiceToolOutcome, calledAt: Date, turn: UUID?) {
        developerLog?.finished(call, outcome: outcome)
        #if DEBUG
        debugToolEvents.append(DebugToolEvent(
            name: call.name,
            status: outcome.response["status"]?.stringValue ?? "",
            shown: String((outcome.response["shown"]?.stringValue ?? outcome.response["message"]?.stringValue ?? "").prefix(160))
        ))
        #endif
        if call.name == "read_aloud", outcome.response["status"] == "started" { readAloudStartedAt = clock.now }
        switch outcome.effect {
        case .handOffStarted:
            acknowledgementWatch = (lastUserSpeechAt.map { min($0, calledAt) } ?? calledAt, turn)
        case .end:
            endRequestedAt = clock.now
        case .none:
            break
        }
        // A post whose text the model got with a result needs no grounding.
        if outcome.response["content"] != nil, let topic = navigator?.pageContext.topic,
           let shown = outcome.response["shown"]?.stringValue, let number = Self.postNumber(in: shown) {
            context.noteContentSent(topicKey: topic.topicKey, number: number)
        }
    }

    /// "Post 37 of 120 by alice" → 37.
    static func postNumber(in shown: String) -> Int? {
        guard let range = shown.range(of: #"[Pp]ost (\d+)"#, options: .regularExpression) else { return nil }
        return Int(shown[range].filter(\.isNumber))
    }

    /// Sends the responses that are ready and whose call's turn is over (or
    /// that waited `toolResponseHold`).
    private func releaseResponses() {
        let now = clock.now
        var remaining: [PendingResponse] = []
        for pending in pendingResponses {
            guard pending.serial == connectionSerial else { continue }
            guard setupDone, let outcome = pending.outcome,
                  turnCompleteCount > pending.turnAtCall || now.timeIntervalSince(pending.calledAt) >= timing.toolResponseHold
            else {
                remaining.append(pending)
                continue
            }
            let scheduling = downgraded(outcome.scheduling)
            send(.toolResponse([GeminiLive.FunctionResponse(
                id: pending.id, name: pending.name, response: outcome.response, scheduling: scheduling
            )]))
            if scheduling != .silent { awaitingReplySince = now }
        }
        pendingResponses = remaining
    }

    /// INTERRUPT waits while the model, or its queued playback, is speaking.
    func downgraded(_ scheduling: GeminiLive.Scheduling) -> GeminiLive.Scheduling {
        scheduling == .interrupt && isSpeaking ? .whenIdle : scheduling
    }

    var isSpeaking: Bool { modelSpeaking || audio.isPlaying }

    // MARK: Briefings

    /// Sends a briefing (queued while reconnecting).
    func brief(_ briefing: VoiceBriefing) {
        guard !state.isOver else { return }
        guard setupDone, !isConfirming else {
            briefingQueue.append(briefing)
            return
        }
        briefingSequence += 1
        var facts = briefing.facts
        facts["about_this"] = "Not the user speaking: facts from the WukongMind app. You decide whether, when and how to tell the user, in your own words."
        facts["kind"] = .string(briefing.kind.rawValue)
        let scheduling = downgraded(briefing.scheduling)
        #if DEBUG
        debugBriefingKinds.append(briefing.kind.rawValue)
        #endif
        send(.toolResponse([GeminiLive.FunctionResponse(
            id: "b-\(briefingSequence)", name: VoiceBriefing.name, response: facts, scheduling: scheduling
        )]))
        if scheduling != .silent {
            // A reply owed for longer keeps its time, or a dead connection would be noticed later.
            if awaitingReplySince == nil { awaitingReplySince = clock.now }
            briefed(about: briefing.turn, isRepeat: briefing.isRepeat)
            if let text = briefing.spokenText, !text.isEmpty {
                unspokenWatch = (clock.now, text, briefing.turn)
                unspokenBriefing = briefing
            }
        }
        if briefing.kind == .handOffAnswer || briefing.kind == .handOffEnded { acknowledgementWatch = nil }
    }

    private func flushBriefings() {
        let queued = briefingQueue
        briefingQueue = []
        queued.forEach(brief)
    }

    // MARK: Silent context

    /// The page settled (AppModel.pageChanges): one note for an ordinary or
    /// forum page, or the topic brief and position delta on a topic.
    func pageChanged(_ page: PageContext) {
        guard !state.isOver else { return }
        if let topic = page.topic, page.state == .topic {
            if let number = page.currentPost, dwell?.topicKey != topic.topicKey || dwell?.number != number {
                dwell = (topic.topicKey, number, clock.now)
            }
        } else {
            dwell = nil
        }
        if let note = context.settledPageNote(
            page: page,
            title: navigator?.pageTitle,
            site: navigator?.voiceSite ?? SiteRegistry.standard.voiceFallback
        ) {
            queueNote(note)
        }
        guard page.state == .topic else { return }
        let task = Task { @MainActor [weak self] in
            guard let self, let navigator = self.navigator else { return }
            if let topic = page.topic, page.state == .topic, topic.topicKey != self.context.briefedTopic,
               let brief = await navigator.voiceTopicBrief(),
               brief.topicKey == topic.topicKey,
               navigator.pageContext.topic?.topicKey == topic.topicKey {
                if let note = self.context.topicBriefNote(brief) { self.queueNote(note) }
                if brief.summary == nil { self.requestSummary(brief) }
            }
            let visible = await navigator.postsOnScreen()
            if let note = self.context.positionNote(page: navigator.pageContext, visible: visible, cursor: navigator.browseCursor) {
                self.queueNote(note)
            }
        }
        contextTasks.append(task)
        contextTasks.removeAll { $0.isCancelled }
        if contextTasks.count > 8 { contextTasks.removeFirst() }
    }

    private func requestSummary(_ brief: VoiceTopicBrief) {
        let task = Task { @MainActor [weak self] in
            guard let summary = await self?.navigator?.quickSummary(topicKey: brief.topicKey), let self else { return }
            if let note = self.context.summaryNote(summary, topicKey: brief.topicKey, title: brief.title) {
                self.queueNote(note)
            }
        }
        contextTasks.append(task)
    }

    func queueNote(_ note: String) {
        noteQueue.append(note)
        flushNotes()
    }

    /// Both sides are quiet: no speech, no playback, no open user turn, no
    /// reply on its way.
    var isQuiet: Bool {
        !isSpeaking && !gateOpen && comfortNoise == nil && awaitingReplySince == nil
            && pendingResponses.isEmpty && !(lastUserSpeechAt.map { clock.now.timeIntervalSince($0) < 1 } ?? false)
    }

    private func flushNotes() {
        guard setupDone, isQuiet, !noteQueue.isEmpty else { return }
        let text = noteQueue.joined(separator: "\n")
        noteQueue = []
        send(.content(text, turnComplete: false))
    }

    /// Ensures queued `[Screen: …]` context reaches the model before a new
    /// user utterance starts, even when the user speaks again within a second
    /// of the previous turn (before `isQuiet`'s 1s hold elapses).
    private func flushNotesBeforeUserTurn() {
        guard setupDone, !isSpeaking, awaitingReplySince == nil, pendingResponses.isEmpty, !noteQueue.isEmpty else { return }
        let text = noteQueue.joined(separator: "\n")
        noteQueue = []
        send(.content(text, turnComplete: false))
    }

    /// The code-level grounding guarantee: words that point at the screen,
    /// and the focused post's full text not sent yet, send it now, before
    /// the model's answer (not waiting for quiet: the model is not speaking).
    private func groundIfNeeded(_ transcript: String) {
        guard configuration.settings.groundsOnScreenReference, VoiceContext.refersToScreen(transcript) else { return }
        sendFocusedPost(urgent: true)
    }

    private func sendFocusedPost(urgent: Bool) {
        guard let navigator, let topic = navigator.pageContext.topic, navigator.pageContext.state == .topic,
              let number = navigator.pageContext.currentPost,
              !context.hasFullText(topicKey: topic.topicKey, number: number)
        else {
            return
        }
        // Marked now, so a second reference before the read returns waits.
        context.noteContentSent(topicKey: topic.topicKey, number: number)
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            let result = await navigator.read(post: number)
            guard let note = self.context.fullTextNote(result, topicKey: topic.topicKey, number: number) else {
                // Not readable now: a later reference tries again.
                self.context.forgetFullText(topicKey: topic.topicKey, number: number)
                return
            }
            if urgent, self.setupDone, !self.isSpeaking {
                self.send(.content(note, turnComplete: false))
            } else {
                self.queueNote(note)
            }
        }
        contextTasks.append(task)
    }

    private var eyesFree: Bool {
        configuration.settings.eyesFree.isActive(headphones: audio.headphonesConnected)
    }

    // MARK: Transcript

    /// Hands the finished user words to the conversation.
    private func commitUser() {
        let user = uncommittedUser.trimmingCharacters(in: .whitespacesAndNewlines)
        uncommittedUser = ""
        guard !user.isEmpty else { return }
        let at = userTurnAt ?? Date()
        lastUserCommitAt = at
        #if DEBUG
        debugUserTurns.append(user)
        #endif
        onTranscript?(.voiceUser, user, at)
    }

    /// Hands the user's words and the turn's whole reply to the conversation.
    private func commitTranscripts() {
        commitUser()
        let spoken = (suppressingModelTurn ? lastModelText : modelTurnText).trimmingCharacters(in: .whitespacesAndNewlines)
        let call = turnCallAt
        var at = [modelTurnAt, call].compactMap { $0 }.min() ?? Date()
        if modelTurnAt != nil { developerLog?.modelEnded(spoken) }
        modelTurnAt = nil
        turnCallAt = nil
        guard !spoken.isEmpty else { return }
        // After the words it answers, never after its own tool call (the run).
        if let user = lastUserCommitAt, at <= user { at = user.addingTimeInterval(0.000_001) }
        if let call, at > call { at = call }
        #if DEBUG
        debugModelTurns.append(spoken)
        #endif
        onTranscript?(.voiceReply, spoken, at)
    }

    // MARK: Typed input

    /// Typed instead of spoken (the debug text field): `realtimeInput.text`.
    /// The server sends no input transcription for it, so the transcript
    /// line and the reply owed are set here.
    func sendText(_ text: String) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, setupDone, state.isActive else { return }
        let now = clock.now
        // A typed turn cuts the model off, as speech would.
        if isSpeaking {
            audio.flushPlayback()
            modelSpeaking = false
        }
        flushNotesBeforeUserTurn()
        lastUserText = text
        commitTranscripts()
        modelTurnText = ""
        uncommittedUser = text
        userTurnAt = Date()
        lastUserSpeechAt = now
        lastActivityAt = now
        heardThisTurn = true
        unanswered = UnansweredSpeech()
        handedOver?.hasMoreSince = true
        groundIfNeeded(text)
        userTookATurn = true
        send(.text(text))
        developerLog?.heardWords(text, isTyped: true)
        awaitingReplySince = now
        updateState()
    }

    /// The user edited the sentence just heard. When the Agent has the new one, voice only learns of it; else it
    /// acts on it now.
    func correct(_ correction: SpokenCorrection, agentHasIt: Bool) {
        guard !state.isOver else { return }
        confirmation?.handle(.hearingLost)
        let changed = "the user corrected their last sentence on the screen. You heard: \"\(correction.heard)\". "
            + "They meant: \"\(correction.meant)\". Forget what you heard"
        let note = "[WukongMind: \(changed)." + (agentHasIt
            ? " The Agent already has the corrected sentence: don't hand it off again, and say nothing now. Its answer arrives as a briefing.]"
            : "]")
        // Goes with every later connection too.
        context.noteCorrection(note)
        lastUserText = correction.meant
        lastActivityAt = clock.now
        // What was still to be said answers the old words.
        briefingQueue = []
        unspokenWatch = nil
        unspokenBriefing = nil
        unanswered = UnansweredSpeech()
        handedOver = nil
        acknowledgementWatch = nil
        if isSpeaking {
            audio.flushPlayback()
            // The rest of a turn still arriving; its end lifts this.
            suppressingModelTurn = modelSpeaking
            modelSpeaking = false
        }
        if agentHasIt {
            if setupDone { queueNote(note) }
            return
        }
        let turn = "[WukongMind: \(changed) and do nothing more for it. Act on the corrected sentence now, as if they had just said it.]"
        if setupDone {
            flushNotesBeforeUserTurn()
            sendTurn(turn)
            updateState()
        } else {
            pendingTurn = turn
            if isMuted { mutedAt = clock.now }
            unpark()
        }
    }

    // MARK: Audio in

    func microphoneFrame(_ pcm: Data) {
        guard !isMuted, gateOpen, !state.isOver else { return }
        if isConfirming, confirmation?.listens != true { return }
        developerLog?.microphone(pcm)
        guard setupDone, state.isActive else {
            keepEarlySpeech(pcm)
            return
        }
        #if DEBUG
        debugMicFramesSent += 1
        #endif
        sentAudioThisTurn = true
        userTookATurn = true
        lastActivityAt = clock.now
        send(.audio(pcm))
    }

    private func keepEarlySpeech(_ pcm: Data) {
        earlySpeech.append(pcm)
        var bytes = earlySpeech.reduce(0) { $0 + $1.count }
        while bytes > Self.earlySpeechLimit { bytes -= earlySpeech.removeFirst().count }
    }

    /// What was said while connecting, after the page's context, as the start of the user's turn.
    private func sendEarlySpeech() {
        guard !earlySpeech.isEmpty else { return }
        flushNotesBeforeUserTurn()
        earlySpeech.forEach { send(.audio($0)) }
        earlySpeech = []
        sentAudioThisTurn = true
        userTookATurn = true
        lastActivityAt = clock.now
        if !gateOpen { comfortNoise = (clock.now, 0) }
    }

    func captureGate(open: Bool) {
        guard open != gateOpen else { return }
        if open { flushNotesBeforeUserTurn() }
        gateOpen = open
        developerLog?.microphone(isOpen: open)
        noteTicket(orCard: true)
        confirmation?.handle(open ? .speechBegan : .speechEnded)
        let now = clock.now
        if open {
            unanswered.nextSentence()
            if !isConfirming, let at = ticketHeardAt, now.timeIntervalSince(at) >= timing.confirmationTail { ticketHeardAt = nil }
            comfortNoise = nil
            lastActivityAt = now
            lastUserSpeechAt = now
            if !sentAudioThisTurn {
                lastUserText = ""
                heardThisTurn = false
            }
        } else if sentAudioThisTurn, !isMuted {
            comfortNoise = (now, 0)
        } else {
            pictures.endTurn()
        }
        updateState()
        if open { pictures.speechBegan() }
    }

    /// Why no picture may go out now.
    private var pictureRule: VoicePictureHeldBack? {
        if isPausedForTyping { return .typing }
        if isMuted { return .muted }
        if isConfirming { return .confirming }
        return isParked || !setupDone || isReconnecting || !state.isActive ? .connecting : nil
    }

    /// Comfort-noise frames due by now, then `audioStreamEnd`.
    private func sendComfortNoise(now: Date) {
        guard let noise = comfortNoise, setupDone else { return }
        let total = Int(ComfortNoise.duration / ComfortNoise.frameDuration)
        let due = min(total, Int(now.timeIntervalSince(noise.start) / ComfortNoise.frameDuration) + 1)
        var sent = noise.sent
        while sent < due {
            send(.audio(ComfortNoise.frame(seed: &noiseSeed)))
            sent += 1
        }
        if sent >= total {
            comfortNoise = nil
            send(.audioStreamEnd)
            sentAudioThisTurn = false
            pictures.endTurn()
            if heardThisTurn { awaitingReplySince = now }
        } else {
            comfortNoise = (noise.start, sent)
        }
    }

    // MARK: Timers

    /// Runs every 100 ms (tests call it with a manual clock).
    func tick() {
        guard !state.isOver else { return }
        let now = clock.now
        recordUsage()
        sendComfortNoise(now: now)
        releaseResponses()
        handOverUnanswered(at: now)
        guard setupDone, !isReconnecting else { return }

        if eyesFree != lastEyesFree {
            if lastEyesFree != nil {
                queueNote(eyesFree
                    ? "[WukongMind: the user can't look at the screen now; you may read posts out briefly.]"
                    : "[WukongMind: the user can see the screen again; point at it instead of reading posts out.]")
            }
            lastEyesFree = eyesFree
        }

        // The goodbye has played: end.
        if let endAt = endRequestedAt,
           (!isSpeaking && pendingResponses.isEmpty && now.timeIntervalSince(endAt) >= 0.5) || now.timeIntervalSince(endAt) >= timing.goodbyeLimit {
            end(.model)
            return
        }

        if !isConfirming, !briefingQueue.isEmpty { flushBriefings() }
        // Watchdog: a hand-off started, the model said nothing.
        if !isConfirming, let watch = acknowledgementWatch, now.timeIntervalSince(watch.since) >= timing.acknowledgementGrace {
            if let spoke = lastModelOutputAt, spoke >= watch.since {
                acknowledgementWatch = nil
            } else if !isSpeaking, !gateOpen {
                acknowledgementWatch = nil
                send(.content(VoiceWatchdog.acknowledgementPrompt, turnComplete: true))
                awaitingReplySince = now
                briefed(about: watch.turn)
            }
        }
        // Watchdog: a result the model hasn't voiced.
        if !isConfirming, let watch = unspokenWatch {
            if let spoke = lastModelOutputAt, spoke > watch.since {
                unspokenWatch = nil
            } else if now.timeIntervalSince(watch.since) >= timing.unspokenGrace, !isSpeaking, !gateOpen {
                unspokenWatch = nil
                send(.content(VoiceWatchdog.unspokenPrompt(watch.text), turnComplete: true))
                if awaitingReplySince == nil { awaitingReplySince = now }
                briefed(about: watch.turn)
            }
        }

        // Stall: a reply is owed and the server has gone quiet.
        if let since = awaitingReplySince {
            let lastHeard = max(since, lastServerMessageAt ?? since)
            if now.timeIntervalSince(lastHeard) >= timing.stallAfter {
                Task { await reconnect(.stalled) }
                return
            }
        }

        // GoAway or AI Studio's age: reconnect at a quiet moment (or the deadline).
        if let pending = pendingReconnect, isQuiet || now >= pending.deadline {
            Task { await reconnect(pending.reason) }
            return
        }
        if !configuration.endpoint.isVertex, let freshAt, now.timeIntervalSince(freshAt) >= timing.aiStudioMaxAge, isQuiet,
           navigator?.isHandingOff != true {
            Task { await reconnect(.refresh) }
            return
        }

        // Dwell: the reader stopped on a post.
        if configuration.settings.groundsOnDwell, let dwell, now.timeIntervalSince(dwell.since) >= timing.dwell,
           navigator?.pageContext.topic?.topicKey == dwell.topicKey, navigator?.pageContext.currentPost == dwell.number {
            self.dwell = nil
            sendFocusedPost(urgent: false)
        }

        flushNotes()

        warnBeforeTheLimit()

        // Cost guard: at a limit, end once the current answer is over.
        if limitReached == nil {
            if let limit = configuration.sessionLimit, connectedSeconds >= limit {
                limitReached = .sessionLimit
            } else if let limit = configuration.dailyLimit, todaySeconds >= limit {
                limitReached = .dailyLimit
            }
        }
        if let reason = limitReached {
            if limitReachedAt == nil { limitReachedAt = now }
            // A reply that never ends still stops a minute later.
            if isQuiet || limitReachedAt.map({ now.timeIntervalSince($0) >= 60 }) == true {
                end(reason)
                return
            }
        }

        // Idle: nobody spoke for the timeout, counted from when it went quiet
        // (a reply plays out long after its last frame, about 4x faster than
        // real time; a tool or hand-off may run longer than the timeout).
        // Muted on purpose is not quiet: only the connection closes after a while.
        if isMuted || !isQuiet || navigator?.isHandingOff == true { lastActivityAt = now }
        if let mutedAt, now.timeIntervalSince(mutedAt) >= timing.parkAfter, isQuiet, navigator?.isHandingOff != true {
            park()
            return
        }
        if let last = lastActivityAt, now.timeIntervalSince(last) >= configuration.settings.idleTimeout, isQuiet,
           navigator?.isHandingOff != true {
            end(.idle)
            return
        }
        updateState()
    }

    /// Says once, at a quiet moment, that the minutes run out soon.
    private func warnBeforeTheLimit() {
        let left = [
            configuration.sessionLimit.map { $0 - connectedSeconds },
            configuration.dailyLimit.map { $0 - todaySeconds },
        ].compactMap(\.self).min()
        guard let left, left <= timing.runningOutAt else { return }
        let minutes = max(1, Int((left / 60).rounded(.up)))
        let isNews = minutesLeft == nil
        if minutesLeft != minutes { minutesLeft = minutes }
        if isNews { queueNote("[WukongMind: about \(minutes) minutes of voice are left. Mention it in a few words with your next reply.]") }
    }

    private func updateState() {
        guard setupDone, !state.isOver, !isReconnecting else { return }
        // What the app handed over is the Agent's: voice listens, as after any hand-off.
        let owesReply = awaitingReplySince.map { $0 > handedOver?.at ?? .distantPast } ?? false
        if isSpeaking {
            state = .speaking
        } else if owesReply || pendingResponses.contains(where: { $0.outcome == nil }) {
            state = .thinking
        } else {
            state = .listening
        }
    }

    // MARK: Usage

    private func recordUsage() {
        let now = clock.now
        defer { lastUsageTick = setupDone ? now : nil }
        guard setupDone, let last = lastUsageTick else { return }
        let delta = min(5, max(0, now.timeIntervalSince(last)))
        connectedSeconds += delta
        unflushedSeconds += delta
        if usageFlushedAt.map({ now.timeIntervalSince($0) >= 10 }) ?? true { flushUsage() }
    }

    /// Seconds connected today, on this device, including this session's
    /// not yet saved.
    var todaySeconds: Double {
        (usage?.seconds(on: clock.now) ?? 0) + unflushedSeconds
    }

    private func flushUsage() {
        guard unflushedSeconds > 0 else { return }
        usage?.add(seconds: unflushedSeconds, at: clock.now, sessionTotal: connectedSeconds)
        unflushedSeconds = 0
        usageFlushedAt = clock.now
    }

    // MARK: Sending

    private func send(_ message: GeminiLive.ClientMessage) {
        guard let transport, let text = try? GeminiLive.encode(message.without(secrets: secrets())) else { return }
        #if DEBUG
        switch message {
        case .audio: debugAudioFramesSent += 1
        case .text: debugTextFramesSent += 1
        default: break
        }
        #endif
        developerLog?.sent(message)
        transport.send(text)
    }
}

/// The watchdogs' texts and the tool-markup check. Written for the
/// model, so English and not localized.
enum VoiceWatchdog {
    /// Markup a model sometimes speaks instead of calling a tool.
    static let markers = ["<tool_call", "</tool_call", "<function_call", "<|tool", "<tool_code", "```tool", "print(default_api"]

    static func markupStart(in text: String) -> String.Index? {
        markers.compactMap { text.range(of: $0, options: .caseInsensitive)?.lowerBound }.min()
    }

    static let markupCorrection = "[WukongMind: your last reply spoke a tool call out loud as text instead of making it, so nothing ran and the page stayed where it was. WukongMind stopped that reply. Don't say tool names, calls or arguments aloud. If you wanted a tool, make the function call now, silently, and don't tell the user it's done until its result arrives. If you only meant to talk, continue normally.]"

    static let acknowledgementPrompt = "[WukongMind: the Agent is working on the user's request and you haven't said anything yet. Let the user know in a few words of your own that it's on it. Don't hand it off again.]"

    static func unspokenPrompt(_ text: String) -> String {
        "[WukongMind: you haven't told the user the Agent's answer yet. Tell them now in about two sentences, and say the details are in the panel: \(BrowseText.trimmed(text, limit: 1_500))]"
    }
}
