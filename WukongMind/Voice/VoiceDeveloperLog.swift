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
    static let entryLimit = 500
    static let conversationLimit = 2

    /// Off: nothing is recorded, and what was recorded goes.
    @ObservationIgnored var isRecording = false {
        didSet {
            guard !isRecording, !conversations.isEmpty else { return }
            conversations = []
            current = nil
        }
    }
    /// The user's saved keys.
    @ObservationIgnored var secrets: () -> [String] = { [] }
    /// The conversation of the chat in front, where a tool call's row belongs.
    @ObservationIgnored var chat: () -> UUID? = { nil }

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
        }
        let id = UUID()
        let at = Date()
        let kind: Kind
        fileprivate(set) var text: String
        /// The tool call it belongs to.
        var call: UUID?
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

    func conversation(_ id: UUID) -> Conversation? { conversations.first { $0.id == id } }

    // MARK: Recording

    /// A new voice session starts.
    func begin() { current = nil }

    func sent(_ message: GeminiLive.ClientMessage) {
        guard isRecording else { return }
        switch message {
        case .audio, .audioStreamEnd:
            break
        case .setup(let setup):
            let conversation = conversation()
            let isFirst = conversation.setup == nil && conversation.entries.isEmpty
            var kept = Setup(setup)
            kept.vocabulary = cleaned(vocabulary: kept.vocabulary)
            conversation.setup = kept
            conversation.growing = [:]
            add(setup.sessionResumption.handle != nil ? .resumed : isFirst ? .connected : .restarted, "")
        case .text(let text):
            add(.typed, text)
        case .content(let text, let asksForReply):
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
        if message.interrupted { current?.growing[.said] = nil }
        if let heard = message.inputTranscription { append(heard.text, to: .heard) }
        if let said = message.outputTranscription { append(said.text, to: .said) }
        for id in message.cancelledCalls { lose(.cancelled) { $0.callID == id } }
        if message.turnComplete { current?.growing = [:] }
    }

    func called(_ call: GeminiLive.FunctionCall, heldBack: Call.HeldBack?) {
        guard isRecording else { return }
        let conversation = conversation()
        conversation.growing = [:]
        let row = Call(
            conversation: conversation.id, chat: chat(), name: call.name, arguments: filtered(call.args),
            heldBack: heldBack, callID: call.id
        )
        conversation.calls.append(row)
        add(.toolCall, text(call.name, row.arguments), call: row.id)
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
    }

    /// The voice model did nothing for the user's words, so the app handed them to the Agent.
    func handedOver(_ words: String, waited: TimeInterval, status: String) {
        guard isRecording else { return }
        conversation().growing = [:]
        add(.handedOver, "status: \(status)\nrequest: \(words)\nwaited: \(Int((waited * 1000).rounded())) ms")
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
        conversations = (conversations + [new]).suffix(Self.conversationLimit)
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
