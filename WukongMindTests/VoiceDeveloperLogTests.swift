import XCTest
@testable import WukongMind

/// Developer mode's log of the voice model: what goes out and comes in, in order, and nothing that must not be kept.
@MainActor
final class VoiceDeveloperLogTests: XCTestCase {
    private static let key = "Zq4v-saved-key-8Kp2"
    private var transports: [FakeLiveTransport] = []
    private var navigator = FakeVoiceNavigator()
    private var clock = ManualVoiceClock()

    override func setUp() async throws {
        transports = []
        navigator = FakeVoiceNavigator()
        clock = ManualVoiceClock()
        navigator.pageContext = PageContext(url: URL(string: "https://shop.example/sweets"), state: .notForum)
        navigator.explicitPageTitle = "Sweets"
    }

    /// A conversation with a hand-off, a dropped connection that resumes and one that starts afresh.
    func testALoggedSessionReadsInOrder() async throws {
        let log = recordingLog()
        _ = try await play(log)
        let conversation = try XCTUnwrap(log.conversations.first)
        XCTAssertEqual(log.conversations.count, 1, "a reconnect is the same conversation")
        XCTAssertEqual(conversation.entries.map { "\($0.kind)" }.joined(separator: " "),
                       "connected chatNote pageNote heard toolCall said toolResult briefing said"
                           + " resumed chatNote pageNote restarted chatNote pageNote")
        func text(_ kind: VoiceDeveloperLog.Entry.Kind) -> String { conversation.entries.first { $0.kind == kind }?.text ?? "" }
        XCTAssertEqual(text(.heard), "Order the toffee", "the pieces are one entry, across audio")
        XCTAssertEqual(text(.said), "On it.")
        XCTAssertEqual(text(.toolCall), "hand_off_to_agent\nrequest: Order the toffee")
        XCTAssertTrue(text(.toolResult).hasPrefix("hand_off_to_agent\nstatus: started\n"), text(.toolResult))
        XCTAssertTrue(text(.toolResult).contains("scheduling: SILENT"), text(.toolResult))
        XCTAssertTrue(text(.chatNote).contains("The user typed: “Any fudge?”"), text(.chatNote))
        XCTAssertTrue(text(.pageNote).hasPrefix("[Screen: the user is on \"Sweets\" at shop.example"), text(.pageNote))
        XCTAssertTrue(text(.briefing).contains("kind: agent answer"), text(.briefing))

        let call = try XCTUnwrap(conversation.calls.first)
        XCTAssertEqual(conversation.calls.count, 1)
        XCTAssertEqual(VoiceCallRow.summary(call), "request: Order the toffee · started")
        XCTAssertNotNil(call.sentAt)
        XCTAssertNil(call.heldBack)
        let setup = try XCTUnwrap(conversation.setup)
        XCTAssertEqual(setup.model, "gemini-live-1")
        XCTAssertTrue(setup.tools.contains { $0.name == "hand_off_to_agent" && !$0.description.isEmpty })
        XCTAssertEqual(setup.shortensAt, GeminiLive.Setup.triggerTokens)
        XCTAssertTrue(VoiceLogText.all(conversation).contains(setup.instructions))
    }

    func testWhatIsSentIsTheSameWithAndWithoutTheLog() async throws {
        let on = try await play(recordingLog())
        let off = try await play(VoiceDeveloperLog())
        let none = try await play(nil)
        XCTAssertEqual(on, none)
        XCTAssertEqual(off, none)
        XCTAssertTrue(none.contains { $0.contains("toolResponse") })
    }

    func testNothingIsKeptWhileOff() async throws {
        let log = VoiceDeveloperLog()
        _ = try await play(log)
        XCTAssertTrue(log.conversations.isEmpty)

        log.isRecording = true
        log.sent(.text("Hello"))
        XCTAssertEqual(log.conversations.first?.entries.map(\.kind), [.typed])
        XCTAssertNil(log.conversations.first?.setup, "it went out before")
        log.isRecording = false
        XCTAssertTrue(log.conversations.isEmpty, "switched off: what was recorded goes")
        log.sent(.text("Hello"))
        XCTAssertTrue(log.conversations.isEmpty)
    }

    /// The key of the connection, the handles, and a saved key that was said, passed on or answered.
    func testNoKeyAndNoHandleIsKept() async throws {
        let log = recordingLog()
        _ = try await play(log, handle: "handle-7f3a")
        let session = makeSession(log)
        await session.start()
        session.receive(Data(#"{"setupComplete":{}}"#.utf8))
        session.receive(Data(#"{"serverContent":{"inputTranscription":{"text":"use Zq4v-saved"}}}"#.utf8))
        session.receive(Data(#"{"serverContent":{"inputTranscription":{"text":"-key-8Kp2"}}}"#.utf8))
        session.receive(Data(#"{"toolCall":{"functionCalls":[{"id":"k","name":"no_such_tool","args":{"text":"Zq4v-saved-key-8Kp2","password":"The password is hunter2"}}]}}"#.utf8))
        try await waitUntil { log.conversations.last?.calls.first?.finishedAt != nil }
        XCTAssertEqual(log.conversations.count, 2)
        let kept = log.conversations.map { VoiceLogText.all($0) + "\($0.calls)" }.joined()
        XCTAssertTrue(kept.contains("no_such_tool"))
        for secret in [Self.key, "handle-7f3a", "hunter2"] { XCTAssertFalse(kept.contains(secret), secret) }
    }

    /// The set-up's vocabulary holds the page's title, whole and as single words.
    func testAKeyInAPageTitleIsNotKept() throws {
        let log = recordingLog()
        let title = "Notes on \(Self.key) and fudge"
        log.sent(.setup(GeminiLive.Setup(
            endpoint: .aiStudio, voice: nil, instructions: "", functions: [],
            vocabulary: [title, "Notes", "Zq4v"], resumptionHandle: nil
        )))
        let conversation = try XCTUnwrap(log.conversations.first)
        let words = try XCTUnwrap(conversation.setup).vocabulary
        XCTAssertEqual(words.count, 2, "\(words)")
        XCTAssertTrue(words[0].hasPrefix("Notes on ") && words[0].hasSuffix(" and fudge"), words[0])
        XCTAssertEqual(words.last, "Notes")
        XCTAssertFalse(VoiceLogText.all(conversation).contains("Zq4v"))
    }

    func testTheOldestEntriesMakeRoom() throws {
        let log = recordingLog()
        log.sent(.text("first"))
        log.called(GeminiLive.FunctionCall(id: "a", name: "end", args: [:]), heldBack: nil)
        log.begin()
        for number in 0..<VoiceDeveloperLog.entryLimit { log.sent(.text("\(number)")) }
        XCTAssertEqual(log.conversations.map(\.entries.count), [0, VoiceDeveloperLog.entryLimit])
        XCTAssertEqual(log.conversations.map(\.dropped), [2, 0])
        XCTAssertTrue(log.conversations[0].calls.isEmpty, "its row goes with its entry")
        XCTAssertTrue(VoiceLogText.all(log.conversations[0]).contains("(2)"))

        let second = log.conversations[1].id
        for _ in 1..<VoiceDeveloperLog.conversationLimit {
            log.begin()
            log.sent(.text("next"))
        }
        XCTAssertEqual(log.conversations.map(\.id).first, second, "the newest conversations stay")
        XCTAssertEqual(log.conversations.count, VoiceDeveloperLog.conversationLimit)
        XCTAssertEqual(log.conversations[0].dropped, VoiceDeveloperLog.conversationLimit - 1)
    }

    /// The log holds more conversations than the chat has rows for.
    func testTheChatShowsTheRowsOfTheLastTwoConversations() {
        let log = recordingLog(), chat = UUID()
        log.chat = { chat }
        for number in 0..<3 {
            log.begin()
            log.called(GeminiLive.FunctionCall(id: "\(number)", name: "end", args: [:]), heldBack: nil)
        }
        XCTAssertEqual(log.conversations.count, 3)
        XCTAssertEqual(log.rows(in: chat).map(\.id), log.conversations.suffix(2).flatMap {
            [ConversationItem.voiceStart(id: $0.id, at: $0.startedAt).id, ConversationItem.voiceCall($0.calls[0]).id]
        })
    }

    /// Called before the user said anything; while the app itself asks; taken back; and with the connection gone.
    func testACallThatDidNotRunSaysWhy() async throws {
        let log = recordingLog()
        let session = makeSession(log)
        await session.start()
        session.receive(Data(#"{"setupComplete":{}}"#.utf8))
        session.receive(Data(#"{"toolCall":{"functionCalls":[{"id":"c1","name":"hand_off_to_agent","args":{"request":"Buy it"}}]}}"#.utf8))
        try await waitUntil { log.conversations.first?.calls.first?.finishedAt != nil }
        XCTAssertTrue(navigator.calls.isEmpty)
        let unasked = try XCTUnwrap(log.conversations.first?.calls.first)
        XCTAssertEqual(unasked.heldBack, .unasked)
        XCTAssertEqual(VoiceCallRow.summary(unasked), "request: Buy it · Held back")
        XCTAssertEqual(VoiceCallRow.notes(unasked), ["Held back by the app: the user had not said anything yet.", "No result sent yet"])

        session.receive(Data(#"{"toolCallCancellation":{"ids":["c1"]}}"#.utf8))
        XCTAssertEqual(log.conversations.first?.calls.first?.loss, .cancelled)

        let run = SpokenConfirmationRun(
            ticket: ConfirmationTicket(id: UUID(), action: .send, facts: ConfirmationFacts(site: "a.example", target: "Ann", text: "Hello")),
            room: FakeConfirmationRoom(), clock: ManualVoiceClock(), runsLoop: false
        )
        session.attach(run)
        run.handle(.cardShown(voice: true))
        session.receive(Data(#"{"toolCall":{"functionCalls":[{"id":"c2","name":"browse_move","args":{"action":"down"}}]}}"#.utf8))
        XCTAssertEqual(log.conversations.first?.calls.last?.heldBack, .confirming)
        session.stop()
        XCTAssertEqual(log.conversations.first?.calls.last?.loss, .connectionClosed)
        XCTAssertEqual(log.conversations.first?.calls.first?.loss, .cancelled, "it keeps its own reason")
    }

    /// The other kinds of text, as the app itself writes them.
    func testNotesAreNamedByWhatTheyAre() throws {
        var context = VoiceContext()
        let post = try XCTUnwrap(context.fullTextNote(
            BrowseResult(status: .read, shown: "Post 3 of 9 by bob", content: "Line one\nLine two"), topicKey: "k", number: 3
        ))
        let joined = VoiceDeveloperLog.notes(in: post + "\n[WukongMind: the user can see the screen again.]", asksForReply: false)
        XCTAssertEqual(joined.map(\.kind), [.focusedPost, .appNote])
        XCTAssertEqual(joined.map(\.text).joined(separator: "\n"), post + "\n[WukongMind: the user can see the screen again.]")
        for prompt in [VoiceWatchdog.markupCorrection, VoiceWatchdog.acknowledgementPrompt, VoiceWatchdog.unspokenPrompt("Toffee is ordered.")] {
            XCTAssertEqual(VoiceDeveloperLog.notes(in: prompt, asksForReply: true).map(\.kind), [.watchdog], prompt)
        }
    }

    // MARK: Helpers

    private func recordingLog() -> VoiceDeveloperLog {
        let log = VoiceDeveloperLog()
        log.secrets = { [Self.key] }
        log.isRecording = true
        return log
    }

    private func makeSession(_ log: VoiceDeveloperLog?) -> VoiceSession {
        let session = VoiceSession(
            configuration: .init(endpoint: .aiStudio, apiKey: Self.key),
            transport: { [unowned self] in
                let transport = FakeLiveTransport()
                self.transports.append(transport)
                return transport
            },
            audio: FakeVoiceAudio(), navigator: navigator, clock: clock, usage: nil, runsLoop: false
        )
        session.tools.progressInterval = .seconds(3_600)
        session.chatRecord = {
            VoiceChatRecord.note(rounds: [VoiceChatRound(asked: "Any fudge?", answer: "Two kinds.")], olderTitles: [], secrets: [])
        }
        session.developerLog = log
        return session
    }

    /// Plays one conversation and returns every frame that went out.
    private func play(_ log: VoiceDeveloperLog?, handle: String = "handle-1") async throws -> [String] {
        transports = []
        navigator.holdsHandOff = true
        let session = makeSession(log)
        func receive(_ json: String) { session.receive(Data(json.utf8)) }
        func answers(_ name: String) -> Int {
            transports.last?.messages.filter { if case .toolResponse(_, name, _) = $0 { true } else { false } }.count ?? 0
        }
        await session.start()
        receive(#"{"setupComplete":{},"sessionResumptionUpdate":{"newHandle":"\#(handle)","resumable":true}}"#)
        session.captureGate(open: true)
        session.microphoneFrame(Data(count: 4))
        receive(#"{"serverContent":{"inputTranscription":{"text":"Order the "}}}"#)
        receive(#"{"serverContent":{"modelTurn":{"parts":[{"inlineData":{"mimeType":"audio/pcm;rate=24000","data":"AAEC"}}]}}}"#)
        receive(#"{"serverContent":{"inputTranscription":{"text":"toffee"}}}"#)
        session.captureGate(open: false)
        receive(#"{"toolCall":{"functionCalls":[{"id":"c1","name":"hand_off_to_agent","args":{"request":"Order the toffee"}}]}}"#)
        receive(#"{"serverContent":{"outputTranscription":{"text":"On it."}}}"#)
        receive(#"{"serverContent":{"turnComplete":true}}"#)
        try await waitUntil { answers("hand_off_to_agent") == 1 }
        // The hand-off waits for its answer from here on.
        try await waitUntil {
            self.navigator.releaseHandOff()
            return answers("briefing") == 1
        }
        // Its reply and a quiet second: until then the notes for the next connection would wait.
        receive(#"{"serverContent":{"outputTranscription":{"text":"Ordered."}}}"#)
        receive(#"{"serverContent":{"turnComplete":true}}"#)
        clock.advance(2)
        transports.last?.drop()
        try await waitUntil { self.transports.count == 2 && !self.transports[1].sent.isEmpty }
        receive(#"{"setupComplete":{}}"#)
        transports.last?.drop(LiveClose(code: LiveClose.policyViolation, reason: "Session not found"))
        try await waitUntil { self.transports.count == 3 && !self.transports[2].sent.isEmpty }
        receive(#"{"setupComplete":{}}"#)
        let frames = transports.flatMap(\.sent)
        session.stop()
        return frames
    }

    private func waitUntil(_ condition: () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline, !condition() { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(condition(), "Timed out")
    }
}
