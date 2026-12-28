import Foundation
import Observation

// What the live voice model was sent and what it answered, for developer mode (Settings › Agent › Developer mode).
//
// `VoiceSession` hands over each message as it goes out and comes in, so the log cannot differ from what the model
// got. It only reads: nothing here changes what is sent. Audio is left out, and so are the key (it goes in a header)
// and the resumption handles. In memory for this launch only: not in the saved chat, sync, the diagnostics log or the
// Agent's context. While developer mode is off nothing is kept.

@MainActor
@Observable
final class VoiceDeveloperLog {
    /// Over all conversations. The oldest entries go first, and with a turn's first entry the turn (`Turn`).
    static let entryLimit = 5_000
    static let conversationLimit = 20

    /// Off: nothing is recorded, and what was recorded goes.
    @ObservationIgnored var isRecording = false {
        didSet {
            guard !isRecording, !conversations.isEmpty else { return }
            conversations = []
            current = nil
            turnOfMessage = [:]
            speaking = nil
            subject = nil
            opening = nil
            forgetSound()
        }
    }
    /// "Keep the sound of these turns": the microphone's sound of the last turns, in memory only. Off: none is held.
    @ObservationIgnored var holdsSound = false {
        didSet {
            if !holdsSound { forgetSound() }
        }
    }
    static let soundTurns = 3
    /// 30 s of 16 kHz PCM16; of longer speech the end stays.
    static let soundLimit = 30 * 2 * Int(VoiceAudioFormat.captureRate)
    /// Oldest first: those of the turns in `turnsWithSound`, and those that are no sentence in the chat yet.
    @ObservationIgnored private var utterances: [Utterance] = []
    @ObservationIgnored private var turnsWithSound: [UUID] = []
    /// The model has begun its reply to words that are no sentence in the chat yet.
    @ObservationIgnored private var isReplying = false

    /// What the microphone's gate let through at one opening. Words come later and without saying where they were heard,
    /// so it keeps every turn it can belong to: with more than one, none of them has a sound.
    private struct Utterance {
        var pcm = Data()
        var turns: Set<UUID> = []
        var isOpen = true
        /// It began while the model replied, so it is the next sentence.
        var cutsIn = false
        var isUnsure = false
        /// Its turn is a sentence in the chat.
        var isDone = false
        /// It was still open then: the next words can be its too.
        var runsOn = false
    }
    /// The user's saved keys.
    @ObservationIgnored var secrets: () -> [String] = { [] }
    /// The conversation of the chat in front, where a tool call's row belongs.
    @ObservationIgnored var chat: () -> UUID? = { nil }
    /// The session's clock.
    @ObservationIgnored var now: () -> Date = { Date() }
    /// The page and the models when the user begins to speak.
    @ObservationIgnored var scene: () -> Scene = { Scene() }
    /// The newest run voice handed to the Agent.
    @ObservationIgnored var newestRun: () -> BrowserAgentRun? = { nil }
    /// Something was added to a turn.
    @ObservationIgnored var onTurnChanged: (UUID) -> Void = { _ in }

    /// The turns that are still whole, by the user's sentence in the chat.
    private(set) var turnOfMessage: [UUID: UUID] = [:]
    /// The model's turn under way.
    @ObservationIgnored private var speaking: Speaking?
    /// What the app asked the model to tell the user next; its turn is nil when that is not known.
    @ObservationIgnored private var subject: Subject?
    /// What the model got on this connection, while nothing there asked for a reply yet. Nil from its first turn on.
    @ObservationIgnored private var opening: Opening?

    private struct Subject { var turn: UUID? }
    private enum Opening { case nothing, speech }
    private struct Speaking {
        /// The user's newest turn when it began, and whether that had got no reaction yet.
        var newest: UUID?
        var newestWaits: Bool
        var subject: Subject?
        /// Soon after the app asked.
        var isBriefing: Bool
        var soundAt: Date?
        var isCut = false
    }

    /// Oldest first.
    private(set) var conversations: [Conversation] = []
    @ObservationIgnored private var current: Conversation?

    /// One voice conversation. Observed by property: the chat follows `calls`, the open sheet also `entries`.
    @MainActor
    @Observable
    final class Conversation: Identifiable {
        nonisolated let id = UUID()
        let chat: UUID?
        let startedAt = Date()
        /// Nil when developer mode was switched on after it went out.
        fileprivate(set) var setup: Setup?
        fileprivate(set) var entries: [Entry] = []
        fileprivate(set) var calls: [Call] = []
        /// Entries that made room for newer ones.
        fileprivate(set) var dropped = 0
        /// The entry that the next words of the user, or of the model, belong to.
        @ObservationIgnored fileprivate var growing: [Entry.Kind: UUID] = [:]
        @ObservationIgnored fileprivate(set) var turns: [Turn] = []
        /// The picture tokens in the model's context when Google last said.
        @ObservationIgnored fileprivate var pictureTokens = 0

        fileprivate init(chat: UUID?) { self.chat = chat }
    }

    struct Setup: Equatable {
        struct Tool: Equatable { var name: String; var description: String }
        var model: String
        var voice: String
        var instructions: String
        var tools: [Tool]
        var vocabulary: [String]
        /// Google shortens the conversation from this many tokens on.
        var shortensAt: Int
    }

    struct Entry: Identifiable, Equatable {
        enum Kind: CaseIterable {
            case connected, resumed, restarted
            case chatNote, pageNote, focusedPost, appNote, briefing, watchdog, typed, toolResult
            case heard, said, toolCall
            /// The app, not the voice model, gave the user's words to the Agent.
            case handedOver
            case picture, pictureHeldBack
        }
        let id = UUID()
        let at = Date()
        let kind: Kind
        fileprivate(set) var text: String
        /// The tool call it belongs to.
        var call: UUID?
        /// The picture of the page that was sent.
        fileprivate(set) var picture: VoicePicture?
        /// What Google counted for it.
        fileprivate(set) var pictureTokens: Int?
        /// Why none was sent.
        fileprivate(set) var heldBack: VoicePictureHeldBack?
    }

    struct Field: Equatable {
        var name: String
        var value: String
        var line: String { "\(name): \(value)" }
    }

    struct Call: Identifiable, Equatable {
        /// Why the app did not run it.
        enum HeldBack { case unasked, confirming, handedOver }
        /// Why no result went back.
        enum Loss { case cancelled, connectionClosed }

        let id = UUID()
        let at = Date()
        let conversation: UUID
        let chat: UUID?
        let name: String
        let arguments: [Field]
        /// The same as JSON.
        let input: [String: JSONValue]
        let heldBack: HeldBack?
        fileprivate let callID: String
        fileprivate(set) var result: [Field] = []
        fileprivate(set) var status = ""
        fileprivate(set) var finishedAt: Date?
        fileprivate(set) var sentAt: Date?
        fileprivate(set) var loss: Loss?
        /// It handed a request to the Agent.
        fileprivate(set) var startedRun = false

        var duration: TimeInterval? { finishedAt.map { $0.timeIntervalSince(at) } }

        /// The Agent's run this call started: a hand-off starts exactly one, after the call.
        func run(in runs: [BrowserAgentRun]) -> BrowserAgentRun? {
            startedRun ? runs.first { $0.origin == .voice && $0.startedAt >= at } : nil
        }
    }

    struct Scene: Equatable {
        var url = ""
        var title = ""
        var voiceModel = ""
        var agentModel = ""
    }

    /// One sentence of the user and what came of it, until their next one. Times by the session's clock.
    struct Turn: Identifiable {
        struct HandOver { var request: String; var status: String; var milliseconds: Int }

        let id = UUID()
        let at = Date()
        let scene: Scene
        /// The log's entry it starts with.
        fileprivate let firstEntry: UUID?
        /// The sentence in the chat; nil while it is being said.
        fileprivate(set) var message: UUID?
        fileprivate(set) var heard = ""
        /// The same, also before it is a sentence.
        fileprivate var words = ""
        /// What was said in it cannot be told from another turn, or it was typed.
        fileprivate var hasNoSound = false
        fileprivate(set) var meant: String?
        fileprivate(set) var said: [String] = []
        fileprivate(set) var calls: [UUID] = []
        fileprivate(set) var handOvers: [HandOver] = []
        /// The Agent's runs it started, as they were last seen.
        fileprivate(set) var runs: [BrowserAgentRun] = []
        fileprivate(set) var lastWordAt: Date?
        fileprivate(set) var firstSoundAt: Date?
        fileprivate(set) var firstCallAt: Date?
        fileprivate(set) var doneAt: Date?
        /// The model spoke before the last word came in: when it answered is not known.
        fileprivate var soundCameEarly = false
    }

    func conversation(_ id: UUID) -> Conversation? { conversations.first { $0.id == id } }

    // MARK: Recording

    /// A new voice session starts.
    func begin() {
        forgetSpeech()
        current = nil
        speaking = nil
        subject = nil
        opening = nil
    }

    func sent(_ message: GeminiLive.ClientMessage) {
        guard isRecording else { return }
        switch message {
        case .audio:
            if opening != nil { opening = .speech }
        case .audioStreamEnd:
            break
        case .setup(let setup):
            let conversation = conversation()
            let isFirst = conversation.setup == nil && conversation.entries.isEmpty
            var kept = Setup(setup)
            kept.vocabulary = cleaned(vocabulary: kept.vocabulary)
            conversation.setup = kept
            conversation.growing = [:]
            subject = nil
            opening = .nothing
            if setup.sessionResumption.handle == nil { conversation.pictureTokens = 0 }
            add(setup.sessionResumption.handle != nil ? .resumed : isFirst ? .connected : .restarted, "")
        case .picture(let picture):
            add(.picture, "")
            let entries = conversation().entries
            var kept = picture
            // It names the page's address, which may hold a key. The row shows only the size.
            kept.look = VoicePicture.Look()
            conversation().entries[entries.count - 1].picture = kept
        case .text(let text):
            opening = nil
            add(.typed, text)
        case .content(let text, let asksForReply):
            if asksForReply { opening = nil }
            for note in Self.notes(in: text, asksForReply: asksForReply) { add(note.kind, note.text) }
        case .toolResponse(let responses):
            for response in responses {
                var fields = response.response
                if let scheduling = response.scheduling { fields["scheduling"] = .string(scheduling.rawValue) }
                guard response.name != VoiceBriefing.name else {
                    add(.briefing, Self.fields(fields).map(\.line).joined(separator: "\n"))
                    continue
                }
                let result = filtered(fields)
                let index = conversation().calls.firstIndex {
                    $0.callID == response.id && $0.name == response.name && $0.finishedAt != nil && $0.sentAt == nil
                }
                if let index {
                    conversation().calls[index].result = result
                    conversation().calls[index].sentAt = Date()
                }
                add(.toolResult, text(response.name, result), call: index.map { conversation().calls[$0].id })
            }
        }
    }

    /// Called for every frame of audio too: those change nothing here.
    func received(_ message: GeminiLive.ServerMessage) {
        guard isRecording else { return }
        if message.interrupted {
            current?.growing[.said] = nil
            speaking?.isCut = true
        }
        if let heard = message.inputTranscription { append(heard.text, to: .heard) }
        if let said = message.outputTranscription { append(said.text, to: .said) }
        if let tokens = message.usage?.pictureTokens { counted(tokens) }
        for id in message.cancelledCalls { lose(.cancelled) { $0.callID == id } }
        if message.turnComplete { current?.growing = [:] }
    }

    /// No picture went out at the start of this spoken turn.
    func heldPictureBack(_ reason: VoicePictureHeldBack) {
        guard isRecording else { return }
        add(.pictureHeldBack, "")
        let entries = conversation().entries
        conversation().entries[entries.count - 1].heldBack = reason
    }

    /// Google counts all pictures in the context together: what is new belongs to the last one.
    private func counted(_ tokens: Int) {
        guard let current else { return }
        let new = tokens - current.pictureTokens
        current.pictureTokens = tokens
        guard new > 0, let index = current.entries.lastIndex(where: { $0.kind == .picture }), current.entries[index].pictureTokens == nil else { return }
        current.entries[index].pictureTokens = new
    }

    func called(_ call: GeminiLive.FunctionCall, heldBack: Call.HeldBack?) {
        guard isRecording else { return }
        let conversation = conversation()
        conversation.growing = [:]
        let row = Call(
            conversation: conversation.id, chat: chat(), name: call.name, arguments: filtered(call.args), input: VoiceMiss.cleaned(call.args, secrets: secrets()),
            heldBack: heldBack, callID: call.id
        )
        conversation.calls.append(row)
        add(.toolCall, text(call.name, row.arguments), call: row.id)
        change(conversation.turns.last?.id) {
            $0.calls.append(row.id)
            $0.firstCallAt = $0.firstCallAt ?? now()
        }
    }

    func finished(_ call: GeminiLive.FunctionCall, outcome: VoiceToolOutcome) {
        guard isRecording, let current,
              let index = current.calls.firstIndex(where: { $0.callID == call.id && $0.name == call.name && $0.finishedAt == nil && $0.loss == nil })
        else { return }
        var row = current.calls[index]
        row.finishedAt = Date()
        row.status = outcome.response["status"]?.textValue ?? ""
        row.result = filtered(outcome.response)
        row.startedRun = outcome.effect == .handOffStarted
        current.calls[index] = row
        change(current.turns.last { $0.calls.contains(row.id) }?.id) { work(on: &$0, startedRun: row.startedRun) }
    }

    /// The voice model did nothing for the user's words, so the app handed them to the Agent.
    func handedOver(_ words: String, waited: TimeInterval, status: String, in turn: UUID? = nil, at start: Date? = nil, startedRun: Bool = false) {
        guard isRecording else { return }
        conversation().growing = [:]
        add(.handedOver, "status: \(status)\nrequest: \(words)\nwaited: \(Int((waited * 1000).rounded())) ms")
        change(turn) {
            let start = start ?? now()
            $0.handOvers.append(.init(request: words, status: status, milliseconds: Self.milliseconds(from: start, to: now())))
            $0.firstCallAt = $0.firstCallAt ?? start
            work(on: &$0, startedRun: startedRun)
        }
    }

    // MARK: Turns

    /// Words of the user came in. The first ones start a turn.
    func heardWords(_ words: String, isTyped: Bool = false) {
        guard isRecording else { return }
        opening = nil
        let conversation = conversation()
        if conversation.turns.last.map({ $0.message != nil }) ?? true {
            conversation.turns.append(Turn(scene: scene(), firstEntry: conversation.growing[.heard] ?? conversation.entries.last?.id))
        }
        let newest = conversation.turns.count - 1
        conversation.turns[newest].lastWordAt = now()
        conversation.turns[newest].words += words
        if isTyped { conversation.turns[newest].hasNoSound = true } else { findSound(of: conversation.turns[newest].id, in: conversation) }
        // They can be late ones of the turn before, whose sound may be kept already.
        if newest > 0 { onTurnChanged(conversation.turns[newest - 1].id) }
    }

    /// The user's words became a sentence in the chat.
    func finishedWords(_ text: String, message: UUID) {
        guard isRecording, let current, let turn = current.turns.last, turn.message == nil else { return }
        turnOfMessage[message] = turn.id
        endSound(of: turn.id)
        change(turn.id) {
            $0.message = message
            $0.heard = text
        }
    }

    // MARK: Sound

    /// The microphone's gate opened, its pre-roll follows; or it closed.
    func microphone(isOpen: Bool) {
        guard isRecording, holdsSound else { return }
        if let last = utterances.indices.last { utterances[last].isOpen = false }
        guard isOpen else { return }
        utterances.append(Utterance(cutsIn: isReplying))
        letGoOfOldTurns()
    }

    /// A frame of the user's speech.
    func microphone(_ pcm: Data) {
        guard isRecording, holdsSound else { return }
        // Switched on in the middle of it: the beginning is missing.
        if utterances.last?.isOpen != true { utterances.append(Utterance(isUnsure: true)) }
        utterances[utterances.count - 1].pcm.append(pcm)
        let sentence = utterances.indices.filter { !utterances[$0].isDone || $0 == utterances.count - 1 }
        var surplus = sentence.reduce(0) { $0 + utterances[$1].pcm.count } - Self.soundLimit
        for index in sentence where surplus > 0 {
            let cut = min(surplus, utterances[index].pcm.count)
            utterances[index].pcm = Data(utterances[index].pcm.dropFirst(cut))
            surplus -= cut
        }
    }

    /// The connection is gone, and with it the words of what it had not transcribed.
    func forgetSpeech() {
        utterances.removeAll { !$0.isDone }
        for index in utterances.indices { (utterances[index].isOpen, utterances[index].runsOn) = (false, false) }
        isReplying = false
    }

    private func forgetSound() {
        (utterances, turnsWithSound) = ([], [])
    }

    /// Words came in: of what was said since the last sentence, else they are late ones of that sentence.
    private func findSound(of turn: UUID, in conversation: Conversation) {
        var sources = utterances.indices.filter { !utterances[$0].isDone || utterances[$0].runsOn }
        if sources.isEmpty, let last = utterances.last?.turns, conversation.turns.contains(where: { last.contains($0.id) }) {
            sources = utterances.indices.filter { !utterances[$0].turns.isDisjoint(with: last) }
        }
        for index in sources {
            utterances[index].turns.insert(turn)
            // Words of the sentence before that came late, or the first ones of this.
            if utterances[index].cutsIn { utterances[index].isUnsure = true }
        }
        refuseUnsure()
    }

    /// The turn is a sentence: what was said before the model replied is its sound.
    private func endSound(of turn: UUID) {
        for index in utterances.indices {
            if utterances[index].isDone {
                utterances[index].runsOn = utterances[index].runsOn && utterances[index].isOpen
            } else if utterances[index].cutsIn {
                utterances[index].cutsIn = false
            } else {
                utterances[index].turns.insert(turn)
                utterances[index].isDone = true
                utterances[index].runsOn = utterances[index].isOpen
            }
        }
        isReplying = false
        if utterances.contains(where: { $0.turns.contains(turn) }) { turnsWithSound.append(turn) }
        letGoOfOldTurns()
        refuseUnsure()
    }

    private func refuseUnsure() {
        let unsure = utterances.filter { $0.isUnsure || $0.turns.count > 1 }.reduce(into: Set<UUID>()) { $0.formUnion($1.turns) }
        for turn in turns where unsure.contains(turn.id) && !turn.hasNoSound { change(turn.id) { $0.hasNoSound = true } }
    }

    /// What is being said is a turn too.
    private func letGoOfOldTurns() {
        turnsWithSound = turnsWithSound.suffix(utterances.contains { !$0.isDone } ? Self.soundTurns - 1 : Self.soundTurns)
        utterances.removeAll { $0.isDone && $0.turns.isDisjoint(with: turnsWithSound) }
    }

    /// False when its sound can hold another turn's words, or a secret: a sound cannot be cleaned. Asked again whenever the
    /// turn changes, as its last words can come late and stand in the next turn. A key can also be cut in two.
    func allowsSound(of id: UUID) -> Bool {
        guard let turns = conversations.first(where: { $0.turns.contains { $0.id == id } })?.turns,
              let index = turns.firstIndex(where: { $0.id == id }), !turns[index].hasNoSound else { return false }
        let secrets = secrets()
        func isClean(_ range: ClosedRange<Int>) -> Bool {
            let words = turns[range].map(\.words).joined(separator: " ")
            return VoiceMiss.cleaned(words, secrets: secrets) == words
        }
        guard isClean(index...min(index + 1, turns.count - 1)) else { return false }
        // A whole secret in the turn before is not in this one's sound.
        return index == 0 || !isClean(index - 1...index - 1) || isClean(index - 1...index)
    }

    /// PCM16, mono, 16 kHz.
    func sound(of id: UUID) -> Data? {
        guard turnsWithSound.contains(id), allowsSound(of: id) else { return nil }
        let pcm = utterances.filter { $0.turns.contains(id) }.reduce(into: Data()) { $0.append($1.pcm) }
        return pcm.isEmpty ? nil : pcm
    }

    /// The app asked the model to tell the user about the work of `turn`. `isAlone`: nothing else is still to be told.
    func briefed(about turn: UUID?, isAlone: Bool, isRepeat: Bool) {
        guard isRecording else { return }
        if let subject, !isAlone, subject.turn != turn { self.subject = Subject() } else { subject = Subject(turn: turn) }
        // After a reconnect the model greets before it comes back to what it had not said.
        if !isRepeat { opening = nil }
    }

    /// The model begins a turn. A greeting after connecting answers nothing, so it belongs to no turn of the user.
    func modelBegan(isBriefing: Bool, isUserSpeaking: Bool) {
        guard isRecording else { return }
        let isGreeting = opening == .nothing || opening == .speech && isUserSpeaking
        opening = nil
        guard !isGreeting else { return }
        let newest = current?.turns.last
        isReplying = newest.map { $0.message == nil } ?? false || utterances.contains { !$0.isDone }
        speaking = Speaking(
            newest: newest?.id, newestWaits: newest.map { $0.said.isEmpty && $0.calls.isEmpty && $0.handOvers.isEmpty } ?? false,
            subject: subject, isBriefing: isBriefing
        )
        subject = nil
    }

    /// Its sound goes to the speaker.
    func sounded() {
        if speaking?.soundAt == nil { speaking?.soundAt = now() }
    }

    /// The model's turn is over. The words go to the turn they are about; to none when that is not known.
    func modelEnded(_ said: String) {
        guard let speaking else { return }
        self.speaking = nil
        change(turn(of: speaking)) {
            if !said.isEmpty { $0.said.append(said) }
            guard let soundAt = speaking.soundAt, $0.firstSoundAt == nil, !$0.soundCameEarly else { return }
            if soundAt >= $0.lastWordAt ?? .distantFuture { $0.firstSoundAt = soundAt } else { $0.soundCameEarly = true }
        }
    }

    private func turn(of speaking: Speaking) -> UUID? {
        // Words that came in late are what it answered, unless they cut it off.
        let newest = speaking.isCut ? speaking.newest : current?.turns.last { $0.message != nil }?.id
        guard let subject = speaking.subject, subject.turn != newest else { return newest }
        guard speaking.newestWaits || newest != speaking.newest else { return subject.turn }
        // The user has asked something since: soon after the briefing it can be either.
        return speaking.isBriefing ? nil : newest
    }

    /// The Agent's run ended, maybe long after the conversation.
    func runEnded(_ run: BrowserAgentRun) {
        change(turns.last { $0.runs.contains { $0.id == run.id } }?.id) {
            $0.runs = $0.runs.map { $0.id == run.id ? run : $0 }
            // From the user's edit on, the time since they spoke says nothing.
            if $0.meant == nil { $0.doneAt = now() }
        }
    }

    /// The user edited the sentence; a new run may have started for it.
    func corrected(_ message: UUID, to meant: String) {
        change(turnOfMessage[message]) {
            $0.meant = meant
            if let run = newestRun(), run.startedAt >= $0.at, !$0.runs.contains(where: { $0.id == run.id }) { $0.runs.append(run) }
        }
    }

    var newestTurn: UUID? { current?.turns.last?.id }

    private var turns: [Turn] { conversations.flatMap(\.turns) }

    private func change(_ id: UUID?, _ edit: (inout Turn) -> Void) {
        for conversation in conversations {
            guard let index = conversation.turns.firstIndex(where: { $0.id == id }) else { continue }
            edit(&conversation.turns[index])
            onTurnChanged(conversation.turns[index].id)
        }
    }

    /// A call or a hand-over is through. When it started a run, the work ends with that.
    private func work(on turn: inout Turn, startedRun: Bool) {
        if startedRun, let run = newestRun() {
            turn.runs.append(run)
            turn.doneAt = run.state.isRunning ? nil : now()
        } else if turn.meant == nil, !turn.runs.contains(where: \.state.isRunning) {
            turn.doneAt = now()
        }
    }

    private func forget(_ turns: [Turn]) {
        for turn in turns { utterances.removeAll { $0.turns.contains(turn.id) } }
        let gone = Set(turns.compactMap(\.message))
        if !gone.isEmpty { turnOfMessage = turnOfMessage.filter { !gone.contains($0.key) } }
    }

    static func milliseconds(from start: Date, to end: Date) -> Int { Int((end.timeIntervalSince(start) * 1000).rounded()) }

    /// A turn as it is kept, without the saved keys and what looks like a secret; nil when the log no longer holds it whole.
    func miss(_ id: UUID, run live: (UUID) -> BrowserAgentRun? = { _ in nil }) -> VoiceMiss? {
        guard let conversation = conversations.first(where: { $0.turns.contains { $0.id == id } }),
              let turn = conversation.turns.first(where: { $0.id == id }), turn.message != nil else { return nil }
        let calls = conversation.calls.filter { turn.calls.contains($0.id) }.map { call in
            VoiceMiss.Call(
                name: call.name, arguments: call.input,
                status: call.heldBack != nil ? "held_back" : call.finishedAt != nil ? call.status : call.loss != nil ? "no_result" : "running",
                ms: call.duration.map { Int(($0 * 1000).rounded()) }, by: .voice
            )
        } + turn.handOvers.map {
            VoiceMiss.Call(name: VoiceTool.handOffToAgent.rawValue, arguments: ["request": .string($0.request)], status: $0.status, ms: $0.milliseconds, by: .app)
        }
        let steps = turn.runs.flatMap { run in
            (live(run.id) ?? run).toolCalls.map { VoiceMiss.Step(name: $0.toolName, status: $0.isRunning ? "running" : $0.isError ? "failed" : "done") }
        }
        func time(_ at: Date?) -> Int? {
            guard let at, let from = turn.lastWordAt, at >= from else { return nil }
            return Self.milliseconds(from: from, to: at)
        }
        return VoiceMiss(
            id: turn.id, at: turn.at, build: VoiceMiss.currentBuild, device: VoiceMiss.currentDevice,
            voiceModel: conversation.setup?.model ?? turn.scene.voiceModel, agentModel: turn.scene.agentModel,
            page: .init(url: turn.scene.url, title: turn.scene.title), heard: turn.heard, meant: turn.meant,
            said: turn.said.joined(separator: "\n"), calls: calls, agentSteps: steps,
            timing: .init(firstSoundMs: time(turn.firstSoundAt), firstCallMs: time(turn.firstCallAt), doneMs: time(turn.doneAt))
        ).cleaned(secrets: secrets())
    }

    /// Calls of a closed connection can't be answered any more.
    func connectionClosed() {
        lose(.connectionClosed) { _ in true }
        current?.growing = [:]
    }

    // MARK: Private

    private func conversation() -> Conversation {
        if let current { return current }
        let new = Conversation(chat: chat())
        current = new
        let all = conversations + [new]
        all.dropLast(Self.conversationLimit).forEach { forget($0.turns) }
        conversations = all.suffix(Self.conversationLimit)
        return new
    }

    private func add(_ kind: Entry.Kind, _ text: String, call: UUID? = nil) {
        let conversation = conversation()
        let text = kind == .toolCall || kind == .toolResult ? text : clean(text)
        conversation.entries.append(Entry(kind: kind, text: text, call: call))
        while conversations.reduce(0, { $0 + $1.entries.count }) > Self.entryLimit,
              let oldest = conversations.first(where: { !$0.entries.isEmpty }) {
            let entry = oldest.entries.removeFirst()
            oldest.dropped += 1
            if entry.kind == .toolCall { oldest.calls.removeAll { $0.id == entry.call } }
            // Never half a turn.
            let cut = oldest.turns.filter { $0.firstEntry == entry.id }
            if !cut.isEmpty {
                forget(cut)
                oldest.turns.removeAll { $0.firstEntry == entry.id }
            }
        }
    }

    /// A transcript comes in pieces: one entry until the turn, or a tool call, ends it.
    private func append(_ text: String, to kind: Entry.Kind) {
        let conversation = conversation()
        if let id = conversation.growing[kind], let index = conversation.entries.lastIndex(where: { $0.id == id }) {
            conversation.entries[index].text = clean(conversation.entries[index].text + text)
        } else {
            add(kind, text)
            conversation.growing[kind] = conversation.entries.last?.id
        }
    }

    private func lose(_ loss: Call.Loss, where matches: (Call) -> Bool) {
        guard let current else { return }
        for index in current.calls.indices where current.calls[index].sentAt == nil && current.calls[index].loss == nil && matches(current.calls[index]) {
            current.calls[index].loss = loss
            let id = current.calls[index].id
            if let turn = current.turns.last(where: { $0.calls.contains(id) }) { onTurnChanged(turn.id) }
        }
    }

    private func text(_ name: String, _ fields: [Field]) -> String {
        ([name] + fields.map(\.line)).joined(separator: "\n")
    }

    /// The notes are filtered before they are sent; this is for a key that got into a page's text or was said aloud.
    private func clean(_ text: String) -> String {
        UntrustedWebContent.redactSecrets(in: text, secrets: secrets())
    }

    /// It holds the page's title, whole and as single words: a key in a title goes, and so do its parts.
    private func cleaned(vocabulary: [String]) -> [String] {
        let known = secrets()
        return vocabulary.filter { word in !known.contains { $0.contains(word) } }.map(clean)
    }

    /// Arguments and results also lose what looks like a password, a key or a code.
    private func filtered(_ values: [String: JSONValue]) -> [Field] {
        let known = secrets()
        return Self.fields(values).map { Field(name: $0.name, value: VoiceChatSecrets.removed(from: $0.value, known: known)) }
    }

    /// The status first, then by name.
    static func fields(_ values: [String: JSONValue]) -> [Field] {
        values.sorted { ($0.key == "status" ? 0 : 1, $0.key) < ($1.key == "status" ? 0 : 1, $1.key) }
            .map { Field(name: $0.key, value: $0.value.textValue ?? json($0.value)) }
    }

    private static func json(_ value: JSONValue) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }

    /// What one text message holds: `VoiceSession` joins the notes that wait into one message.
    static func notes(in text: String, asksForReply: Bool) -> [(kind: Entry.Kind, text: String)] {
        guard !asksForReply else {
            let unspoken = VoiceWatchdog.unspokenPrompt("").dropLast()
            let isWatchdog = [VoiceWatchdog.markupCorrection, VoiceWatchdog.acknowledgementPrompt].contains(text) || text.hasPrefix(unspoken)
            return [(isWatchdog ? .watchdog : .appNote, text)]
        }
        let marks = ["\n[Screen: ", "\n[WukongMind: "]
        var notes: [String] = []
        var rest = Substring(text)
        while let next = marks.compactMap({ rest.range(of: $0)?.lowerBound }).min() {
            notes.append(String(rest[..<next]))
            rest = rest[next...].dropFirst()
        }
        notes.append(String(rest))
        return notes.map { note in
            let kind: Entry.Kind = if note.hasPrefix("[WukongMind: \(VoiceChatRecord.rule)") { .chatNote }
                else if note.hasPrefix("[Screen: full text of ") { .focusedPost }
                else if note.hasPrefix("[Screen: ") || note.hasPrefix("[WukongMind: AI summary of ") { .pageNote }
                else { .appNote }
            return (kind, note)
        }
    }
}

extension VoiceDeveloperLog.Setup {
    init(_ setup: GeminiLive.Setup) {
        // On Vertex AI the name holds the user's project.
        model = setup.model.split(separator: "/").last.map(String.init) ?? setup.model
        voice = setup.generationConfig.speechConfig?.voiceConfig.prebuiltVoiceConfig.voiceName ?? ""
        instructions = setup.systemInstruction.parts.map(\.text).joined(separator: "\n")
        tools = setup.tools.flatMap(\.functionDeclarations).map { Tool(name: $0.name, description: $0.description) }
        vocabulary = setup.inputAudioTranscription.customVocabulary ?? []
        shortensAt = Int(setup.contextWindowCompression.triggerTokens) ?? 0
    }
}
