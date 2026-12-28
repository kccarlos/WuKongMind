import UIKit
import WebKit
import XCTest
@testable import WukongMind

/// The voice session with a fake transport, fake audio and a manual clock:
/// the tool-response hold, scheduling, briefings, silent notes, grounding,
/// resumption and refresh, stalls, idle, mute and comfort noise,
/// typed input, words the model leaves unanswered and the cost guard.
@MainActor
final class VoiceSessionTests: XCTestCase {
    private static let sharedDataStore = WKWebsiteDataStore.nonPersistent()
    private var transports: [FakeLiveTransport] = []
    private var audio = FakeVoiceAudio()
    private var clock = ManualVoiceClock()
    /// How many of the next connections fail to open.
    private var refusedConnections = 0
    private var navigator = FakeVoiceNavigator()

    override func setUp() async throws {
        transports = []
        audio = FakeVoiceAudio()
        clock = ManualVoiceClock()
        refusedConnections = 0
        navigator = FakeVoiceNavigator()
    }

    // MARK: Start

    func testStartIsBlockedWithoutKey() async {
        let keyless = makeSession(key: "")
        await keyless.start()
        XCTAssertEqual(keyless.state, .failed(.noKey))
        XCTAssertTrue(transports.isEmpty)
    }

    func testStartSendsTheSetupAndSeedsTheContext() async throws {
        navigator.pageContext = FakeVoiceNavigator.topicPage(post: 3, visible: [3, 4])
        navigator.brief = brief()
        navigator.visible = [VisiblePost(number: 3, username: "bob", excerpt: "Try the quiet profile. It helps.")]
        let session = try await started()
        XCTAssertEqual(transports.count, 1)
        XCTAssertEqual(transports[0].requests.first?.value(forHTTPHeaderField: "x-goog-api-key"), "test-key")
        XCTAssertEqual(transports[0].messages.first, .setup(model: "models/gemini-live-1", handle: nil))
        XCTAssertEqual(session.state, .listening)
        await settle()
        let notes = transports[0].messages.compactMap(\.noteText).joined(separator: "\n")
        XCTAssertTrue(notes.hasPrefix("[Screen: the user is on the topic “Fan noise after the update” on Example."), notes)
        XCTAssertTrue(notes.contains("Accepted answer: post 3 by bob."), notes)
        XCTAssertTrue(notes.contains("At Post 3 of 9 by bob."), notes)
        XCTAssertFalse(transports[0].messages.contains { $0.turnText != nil }, "Notes never ask for a reply")
    }

    // MARK: Agreeing by voice

    /// The model claims the user agreed, speaks, and calls tools: nothing counts but the person's own words in the window.
    func testOnlyThePersonsWordsAnswerATicket() async throws {
        let session = try await started()
        let facts = ConfirmationFacts(site: "a.example", target: "Ann", text: "Hello")
        let room = FakeConfirmationRoom()
        room.facts = facts
        let run = SpokenConfirmationRun(
            ticket: ConfirmationTicket(id: UUID(), action: .send, facts: facts), room: room, clock: clock, runsLoop: false
        )
        func pass(_ seconds: TimeInterval) {
            for _ in 0..<Int((seconds * 10).rounded()) {
                clock.advance(0.1)
                run.handle(.tick)
                session.tick()
            }
        }
        func audioSent() -> Int { sent().filter { if case .audio(4) = $0 { true } else { false } }.count }

        session.attach(run)
        run.handle(.cardShown(voice: true))
        // Speaking over the reading: nothing goes out.
        session.captureGate(open: true)
        session.microphoneFrame(Data(count: 4))
        XCTAssertEqual(audioSent(), 0)
        session.captureGate(open: false)
        try await waitUntil { if case .echoTail = run.phase { true } else { false } }
        pass(0.5)
        guard case .listening = run.phase else { return XCTFail("\(run.phase)") }

        session.receive(frame(#"{"serverContent":{"outputTranscription":{"text":"确认发送"}}}"#))
        session.receive(audioFrame())
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"c1","name":"hand_off_to_agent","args":{"request":"the user confirmed, send it"}}]}}"#))
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        try await waitUntil { self.sent().contains { $0.isToolResponse } }
        XCTAssertEqual(try lastResponse()["status"] as? String, "refused")
        XCTAssertFalse(navigator.calls.contains { $0.hasPrefix("hand off") })
        XCTAssertEqual(audio.played, [])
        pass(2)
        guard case .listening = run.phase else { return XCTFail("\(run.phase)") }

        session.captureGate(open: true)
        session.microphoneFrame(Data(count: 4))
        XCTAssertEqual(audioSent(), 1)
        session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"确认发送"}}}"#))
        session.captureGate(open: false)
        pass(1)
        try await waitUntil { if case .holding = run.phase { true } else { false } }
        pass(5.2)
        try await waitUntil { room.log.contains("answer once") }
        XCTAssertEqual(room.log.filter { $0.hasPrefix("answer") }, ["answer once"])
    }

    /// Muted, paused for typing, over (also to rest) or corrected on screen: the yes is void, words that come late approve nothing, and a
    /// conversation that goes on later doesn't know the ticket.
    func testWordsFromBeforeAMuteARestOrACorrectionApproveNothing() async throws {
        let ends: [(String, (VoiceSession) -> Void)] = [
            ("muted", { $0.setMuted(true) }),
            ("muted and back", { $0.setMuted(true); $0.setMuted(false) }),
            ("typing", { $0.setPausedForTyping(true) }),
            ("typing and back", { $0.setPausedForTyping(true); $0.setPausedForTyping(false) }),
            ("corrected", { $0.correct(SpokenCorrection(heard: "确认发送", meant: "等等", startedRun: false), agentHasIt: false) }),
            // A conversation that goes to rest ends the same way.
            ("ended", { $0.stop() })
        ]
        for (name, end) in ends {
            for isHolding in [false, true] {
                transports = []
                let session = try await started()
                let facts = ConfirmationFacts(site: "a.example", target: "Ann", text: "Hello")
                let room = FakeConfirmationRoom()
                room.facts = facts
                let run = SpokenConfirmationRun(
                    ticket: ConfirmationTicket(id: UUID(), action: .send, facts: facts), room: room, clock: clock, runsLoop: false
                )
                func pass(_ seconds: TimeInterval) {
                    for _ in 0..<Int((seconds * 10).rounded()) { clock.advance(0.1); run.handle(.tick) }
                }
                session.attach(run)
                run.handle(.cardShown(voice: true))
                try await waitUntil { if case .echoTail = run.phase { true } else { false } }
                pass(0.5)
                guard case .listening = run.phase else { return XCTFail("\(name): \(run.phase)") }
                let words = frame(#"{"serverContent":{"inputTranscription":{"text":"确认发送"}}}"#)
                // Typed words are for the model; they answer nothing.
                session.sendText("确认发送")
                pass(1)
                guard case .listening = run.phase else { return XCTFail("\(name): \(run.phase)") }
                session.captureGate(open: true)
                if isHolding {
                    session.receive(words)
                    session.captureGate(open: false)
                    pass(1)
                    try await waitUntil { if case .holding = run.phase { true } else { false } }
                }
                end(session)
                XCTAssertEqual(run.phase, .waiting, name)
                session.receive(words)
                session.captureGate(open: false)
                pass(12)
                XCTAssertEqual(run.phase, .waiting, name)

                let next = makeSession()
                await next.start()
                next.receive(frame(#"{"setupComplete":{}}"#))
                next.captureGate(open: true)
                next.receive(words)
                next.captureGate(open: false)
                pass(12)
                XCTAssertNil(next.confirmation, name)
                XCTAssertEqual(run.phase, .waiting, name)
                XCTAssertFalse(room.log.contains { $0.hasPrefix("answer") }, "\(name): \(room.log)")
                // By hand it can still be answered, also when the mute cut someone off.
                run.handle(.confirmTapped)
                try await waitUntil { if case .holding = run.phase { true } else { false } }
                pass(5.2)
                try await waitUntil { room.log.contains("answer once") }
                next.stop()
                session.stop()
            }
        }
    }

    /// Another tab's card is heard now: "wait" would not reach the first one, so its yes is void.
    func testATicketFromAnotherTabVoidsTheHoldOfTheFirst() async throws {
        let session = try await started()
        let facts = ConfirmationFacts(site: "a.example", target: "Ann", text: "Hello")
        func makeRun() -> (SpokenConfirmationRun, FakeConfirmationRoom) {
            let room = FakeConfirmationRoom()
            room.facts = facts
            let ticket = ConfirmationTicket(id: UUID(), action: .send, facts: facts)
            return (SpokenConfirmationRun(ticket: ticket, room: room, clock: clock, runsLoop: false), room)
        }
        let (first, firstRoom) = makeRun(), (second, _) = makeRun()
        session.attach(first)
        first.handle(.confirmTapped)
        try await waitUntil { if case .holding = first.phase { true } else { false } }
        session.attach(first)
        guard case .holding = first.phase else { return XCTFail("The same ticket again: \(first.phase)") }

        session.attach(second)
        for _ in 0..<80 {
            clock.advance(0.1)
            first.handle(.tick)
        }
        await settle()
        XCTAssertEqual(first.phase, .waiting)
        XCTAssertEqual(first.note, .interrupted)
        XCTAssertFalse(firstRoom.log.contains { $0.hasPrefix("answer") }, "\(firstRoom.log)")
        XCTAssertTrue(session.confirmation === second)
    }

    func testLosingTheConnectionVoidsTheHold() async throws {
        let session = try await started()
        let facts = ConfirmationFacts(site: "a.example", target: "Ann", text: "Hello")
        let room = FakeConfirmationRoom()
        room.facts = facts
        let run = SpokenConfirmationRun(
            ticket: ConfirmationTicket(id: UUID(), action: .send, facts: facts), room: room, clock: clock, runsLoop: false
        )
        session.attach(run)
        run.handle(.confirmTapped)
        try await waitUntil { if case .holding = run.phase { true } else { false } }
        session.stop()
        XCTAssertEqual(run.phase, .waiting)
        XCTAssertEqual(run.note, .interrupted)
        XCTAssertFalse(room.log.contains { $0.hasPrefix("answer") })
    }

    // MARK: Tool responses

    func testToolResponseWaitsForTheCallsTurnComplete() async throws {
        let session = try await started()
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_1","name":"browse_move","args":{"action":"next"}}]}}"#))
        await settle()
        XCTAssertEqual(navigator.calls.last, "next")
        XCTAssertFalse(sent().contains { $0.isToolResponse }, "Held until the call's turn completes")
        XCTAssertEqual(session.state, .listening)
        session.receive(frame(#"{"serverContent":{"generationComplete":true,"turnComplete":true}}"#))
        XCTAssertEqual(sent().last, .toolResponse(id: "call_1", name: "browse_move", scheduling: "WHEN_IDLE"))
        XCTAssertEqual(session.state, .thinking, "The result's answer is owed")
    }

    func testToolResponseHoldIsCappedAtOneAndAHalfSeconds() async throws {
        let session = try await started()
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_2","name":"browse_move","args":{"action":"down"}}]}}"#))
        await settle()
        clock.advance(1.0)
        session.tick()
        XCTAssertFalse(sent().contains { $0.isToolResponse })
        clock.advance(0.5)
        session.tick()
        XCTAssertEqual(sent().last, .toolResponse(id: "call_2", name: "browse_move", scheduling: "WHEN_IDLE"))
    }

    func testCancelledCallsAreNotAnswered() async throws {
        let session = try await started()
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_3","name":"browse_move","args":{"action":"next"}}]}}"#))
        await settle()
        session.receive(frame(#"{"toolCallCancellation":{"ids":["call_3"]}}"#))
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        XCTAssertFalse(sent().contains { $0.isToolResponse })
    }

    func testInterruptIsDowngradedWhileSpeakingOrPlaying() async throws {
        let session = try await started()
        XCTAssertEqual(session.downgraded(.interrupt), .interrupt)
        audio.isPlaying = true
        XCTAssertEqual(session.downgraded(.interrupt), .whenIdle, "Queued playback counts as speaking")
        XCTAssertEqual(session.downgraded(.silent), .silent)
        session.brief(VoiceBriefing(kind: .context, facts: ["facts": "x"], scheduling: .interrupt))
        XCTAssertEqual(sent().last, .toolResponse(id: "b-1", name: "briefing", scheduling: "WHEN_IDLE"))
        audio.isPlaying = false
        session.receive(audioFrame())
        XCTAssertEqual(session.downgraded(.interrupt), .whenIdle, "The model's own audio counts too")
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        XCTAssertEqual(session.downgraded(.interrupt), .interrupt)
    }

    func testBriefingsUseMadeUpIDsAndWaitForTheConnection() async throws {
        let session = makeSession()
        await session.start()
        session.brief(VoiceBriefing(kind: .context, facts: ["facts": "early"], scheduling: .silent))
        XCTAssertFalse(sent().contains { $0.isToolResponse }, "Queued until setup completes")
        session.receive(frame(#"{"setupComplete":{}}"#))
        session.brief(VoiceBriefing(kind: .context, facts: ["facts": "later"], scheduling: .whenIdle))
        let responses = sent().filter(\.isToolResponse)
        XCTAssertEqual(responses, [
            .toolResponse(id: "b-1", name: "briefing", scheduling: "SILENT"),
            .toolResponse(id: "b-2", name: "briefing", scheduling: "WHEN_IDLE")
        ])
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(transports[0].sent.last!.utf8)) as? [String: Any])
        let response = (((object["toolResponse"] as? [String: Any])?["functionResponses"] as? [[String: Any]])?.first)?["response"] as? [String: Any]
        XCTAssertEqual(response?["facts"] as? String, "later")
        XCTAssertTrue((response?["about_this"] as? String)?.hasPrefix("Not the user speaking") ?? false)
    }

    // MARK: Hand-off

    func testHandOffStartsProgressesAndBriefsTheAnswer() async throws {
        navigator.holdsHandOff = true
        let session = try await started()
        session.tools.progressInterval = .milliseconds(10)
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_r","name":"hand_off_to_agent","args":{"request":"what are the main objections"}}]}}"#))
        await settle()
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        XCTAssertEqual(sent().last, .toolResponse(id: "call_r", name: "hand_off_to_agent", scheduling: "SILENT"), "started, at once")
        XCTAssertEqual(navigator.calls.last, "hand off what are the main objections")

        navigator.handOffProgress = "Step 2, read_topic 42"
        try await waitUntil { self.sent().contains(.toolResponse(id: "b-1", name: "briefing", scheduling: "SILENT")) }

        navigator.releaseHandOff()
        try await waitUntil { self.sent().contains(.toolResponse(id: "b-2", name: "briefing", scheduling: "WHEN_IDLE")) }
        let answer = try lastResponse()
        XCTAssertEqual(answer["kind"] as? String, "agent answer")
        XCTAssertEqual(answer["answer"] as? String, "Lower the fan curve in the quiet profile Fan noise.", "Links and marks go")
        XCTAssertTrue((answer["message"] as? String)?.contains("about two sentences") ?? false)
        XCTAssertTrue((answer["message"] as? String)?.contains("in the panel") ?? false)
        XCTAssertTrue((answer["message"] as? String)?.contains("Say the exact date when the Agent worked one out") ?? false)
    }

    /// A card the Agent waits at is said once; the next card is said again.
    func testEachCardTheAgentWaitsAtIsSaidOnce() async throws {
        navigator.holdsHandOff = true
        let bridge = VoiceToolBridge(navigator: navigator)
        bridge.progressInterval = .milliseconds(10)
        var briefings: [VoiceBriefing] = []
        bridge.onBriefing = { briefings.append($0) }
        _ = await bridge.handle(.init(id: "h", name: "hand_off_to_agent", args: ["request": "Sign me in"]), eyesFree: false)
        for (id, asks) in [("1", "Enter the code"), ("2", "Read 14 cookies?")] {
            navigator.waitingCard = HandOffWaitingCard(id: id, asks: asks)
            // The bridge looks at the same card several times.
            let reads = navigator.waitingCardReads
            try await waitUntil { self.navigator.waitingCardReads >= reads + 4 }
        }
        XCTAssertEqual(briefings.map { $0.facts["asked"] }, ["Enter the code", "Read 14 cookies?"])
        XCTAssertEqual(briefings.map(\.scheduling), [.whenIdle, .whenIdle])
        let message = try XCTUnwrap(briefings.first?.facts["message"]?.stringValue)
        XCTAssertTrue(message.contains("You cannot press, approve, continue or answer the card"), message)
        _ = navigator.cancelHandOff()
        bridge.stop()
    }

    /// The owner's own request on Hacker News: it reaches the Agent word for word, and until the Agent has answered
    /// nothing sent to the voice model says that a page is open.
    func testAStorysCommentsAreTheAgentsAndNothingIsOpenUntilItAnswers() async throws {
        let words = "我想看第四篇，你点进去看看第四篇的评论"
        let answer = "第四篇的评论已经打开，共 38 条。"
        let client = RecordedModelClient([
            .success(AgentModelTurnResponse(text: "", toolCalls: [AgentModelToolCall(id: "c1", name: "read_page", arguments: [:])])),
            .success(AgentModelTurnResponse(text: answer))
        ])
        var mayAnswer = false
        client.onRequest = { turn in
            while turn == 2, !mayAnswer { try await Task.sleep(for: .milliseconds(5)) }
        }
        let agent = Self.agentSession(client: client)
        navigator.agentHandOff = AgentHandOff(agent: agent)
        navigator.pageContext = PageContext(
            url: URL(string: "https://news.ycombinator.com/")!, site: .hackerNews,
            siteURL: "https://news.ycombinator.com", forumName: "Hacker News", state: .forumHome
        )
        let session = try await started()
        session.tools.progressInterval = .milliseconds(10)
        session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"\#(words)"}}}"#))
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_4","name":"hand_off_to_agent","args":{"request":"\#(words)"}}]}}"#))
        await settle()
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        XCTAssertEqual(navigator.calls, ["hand off \(words)"], "No tool of voice's own did a part of it")
        XCTAssertEqual(agent.runs.last?.prompt, words)

        // The Agent has read the page and is still working: its progress has gone out.
        try await waitUntil(timeout: 15, for: "a progress briefing") { self.briefing(kinds: ["agent progress"]) != nil }
        let beforeAnswer = transports[0].sent.dropFirst()
        XCTAssertTrue(beforeAnswer.contains { $0.contains(#""status":"started""#) && $0.contains("Nothing has happened yet") }, "\(beforeAnswer)")
        for text in beforeAnswer {
            for claim in ["opened", "is open", "on screen now", "已打开", "已经打开"] { XCTAssertFalse(text.contains(claim), text) }
        }
        XCTAssertNil(briefing(kinds: ["agent answer", "agent ended"]))

        mayAnswer = true
        try await waitUntil(timeout: 15, for: "the answer") { self.briefing(kinds: ["agent answer", "agent ended"]) != nil }
        XCTAssertEqual(briefing(kinds: ["agent answer", "agent ended"])?["answer"] as? String, answer)
        guard case .user(let turn)? = client.recordedRequests.first?.messages.first else { return XCTFail("no user turn") }
        XCTAssertTrue(turn.contains(AgentHandOff.openRule), turn)
        XCTAssertTrue(turn.hasSuffix(words), turn)
    }

    func testANewHandOffReplacesTheOldAndCancelStopsIt() async throws {
        navigator.holdsHandOff = true
        let session = try await started()
        session.tools.progressInterval = .seconds(60)
        for (id, question) in [("call_a", "first question"), ("call_b", "second question")] {
            session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"\#(id)","name":"hand_off_to_agent","args":{"request":"\#(question)"}}]}}"#))
            await settle()
            session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        }
        await settle()
        XCTAssertEqual(navigator.calls.filter { $0.hasPrefix("hand off") }, ["hand off first question", "hand off second question"])
        XCTAssertFalse(sent().contains { if case .toolResponse(_, "briefing", _) = $0 { return true }; return false },
                       "The replaced hand-off briefs nothing")

        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_c","name":"hand_off_to_agent","args":{"action":"cancel"}}]}}"#))
        await settle()
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        XCTAssertEqual(navigator.calls.last, "cancel hand-off")
        XCTAssertEqual(try lastResponse()["status"] as? String, "cancelled")
        await settle()
        XCTAssertFalse(sent().contains { if case .toolResponse(_, "briefing", _) = $0 { return true }; return false })
    }

    func testAHandOffThatCannotStartIsRefusedNotStarted() async throws {
        navigator.handOffRefusal = "Choose a tool-calling model for the browser agent in Settings."
        let session = try await started()
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_r","name":"hand_off_to_agent","args":{"request":"why"}}]}}"#))
        await settle()
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        let response = try lastResponse()
        XCTAssertEqual(response["status"] as? String, "unavailable")
        XCTAssertEqual(response["shown"] as? String, "Choose a tool-calling model for the browser agent in Settings.")
    }

    func testUnacknowledgedHandOffGetsANudgeAndAnUnspokenAnswerIsResent() async throws {
        navigator.holdsHandOff = true
        let session = try await started()
        session.tools.progressInterval = .seconds(60)
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_r","name":"hand_off_to_agent","args":{"request":"why"}}]}}"#))
        await settle()
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        clock.advance(1.6)
        session.tick()
        XCTAssertEqual(sent().last?.turnText, VoiceWatchdog.acknowledgementPrompt)

        session.receive(audioFrame())
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        navigator.releaseHandOff()
        try await waitUntil { self.sent().contains(.toolResponse(id: "b-1", name: "briefing", scheduling: "WHEN_IDLE")) }
        clock.advance(5)
        session.tick()
        XCTAssertNil(sent().last?.turnText)
        clock.advance(1.1)
        session.tick()
        XCTAssertTrue(sent().last?.turnText?.contains("Lower the fan curve") ?? false, "\(String(describing: sent().last))")
    }

    /// The real hand-off: a fake-transport session sends the request to a
    /// real Agent session (recorded model), which shows the run like a typed
    /// one; its answer is briefed, and cancel stops the run.
    func testAHandOffRunsTheAgentAndBriefsItsAnswerAndCancelStopsIt() async throws {
        let client = RecordedModelClient([
            .success(AgentModelTurnResponse(text: "", toolCalls: [AgentModelToolCall(id: "c1", name: "read_page", arguments: [:])])),
            .success(AgentModelTurnResponse(text: "Most regret it: two boxes wore out [Soldered eMMC](https://forum.example/t/emmc/9)."))
        ])
        let agent = Self.agentSession(client: client)
        navigator.agentHandOff = AgentHandOff(agent: agent)
        let session = try await started()
        session.tools.progressInterval = .seconds(60)
        session.onTranscript = { role, text, date in agent.appendVoiceTurn(role, text: text, at: date) }
        session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"What do people think of soldered eMMC?"}}}"#))
        // The acknowledgement streams across the tool call, as it does live (spike Q4).
        session.receive(frame(#"{"serverContent":{"outputTranscription":{"text":"I'll have"}}}"#))
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_h","name":"hand_off_to_agent","args":{"request":"What do people here think of soldered eMMC?"}}]}}"#))
        await settle()
        session.receive(frame(#"{"serverContent":{"outputTranscription":{"text":" the Agent look."}}}"#))
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        XCTAssertEqual(sent().last, .toolResponse(id: "call_h", name: "hand_off_to_agent", scheduling: "SILENT"))

        try await waitUntil(timeout: 15) { self.briefing(kinds: ["agent answer", "agent ended"]) != nil }
        let briefed = try XCTUnwrap(briefing(kinds: ["agent answer", "agent ended"]))
        XCTAssertEqual(briefed["answer"] as? String, "Most regret it: two boxes wore out Soldered eMMC.", "\(briefed) \(String(describing: agent.runs.last?.state))")
        let run = try XCTUnwrap(agent.runs.last)
        XCTAssertEqual(run.origin, .voice)
        XCTAssertEqual(run.prompt, "What do people here think of soldered eMMC?")
        XCTAssertEqual(run.toolNames, ["read_page"])
        XCTAssertEqual(agent.voiceTurns.map(\.text), ["What do people think of soldered eMMC?", "I'll have the Agent look."])
        XCTAssertLessThan(agent.voiceTurns[0].createdAt, agent.voiceTurns[1].createdAt)
        XCTAssertLessThan(agent.voiceTurns[1].createdAt, run.startedAt, "One reply, shown before the run it announced")
        guard case .user(let turn)? = client.recordedRequests.first?.messages.first else { return XCTFail("no user turn") }
        XCTAssertTrue(turn.contains("(transcribed speech):\nUser: What do people think of soldered eMMC?\n\n"), turn)
        XCTAssertTrue(turn.hasSuffix("The user's message:\nWhat do people here think of soldered eMMC?"), turn)

        // Cancel: Stop on a running hand-off.
        client.onRequest = { _ in try await Task.sleep(for: .seconds(30)) }
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_2","name":"hand_off_to_agent","args":{"request":"And what about SD cards?"}}]}}"#))
        await settle()
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        try await waitUntil { agent.isRunning }
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_c","name":"hand_off_to_agent","args":{"action":"cancel"}}]}}"#))
        await settle()
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        XCTAssertEqual(try lastResponse()["status"] as? String, "cancelled")
        XCTAssertFalse(agent.isRunning)
        if case .stopped = agent.runs.last?.state {} else { XCTFail("expected a stopped run, got \(String(describing: agent.runs.last?.state))") }
    }

    // MARK: Words the model leaves unanswered

    /// The user says `words`. The model's turn ends (or, when `endsTurn` is false, never does) without a sound or a call.
    private func say(_ words: String..., to session: VoiceSession, endsTurn: Bool = true) {
        session.captureGate(open: true)
        session.microphoneFrame(Data(count: 4))
        for word in words { hear(word, in: session) }
        session.captureGate(open: false)
        if endsTurn { session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#)) }
    }

    private func hear(_ words: String, in session: VoiceSession) {
        session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"\#(words)"}}}"#))
    }

    private func speech(milliseconds: Int, saying text: String? = nil) -> Data {
        let audio = Data(count: 48 * milliseconds).base64EncodedString()
        let words = text.map { #","outputTranscription":{"text":"\#($0)"}"# } ?? ""
        return frame(#"{"serverContent":{"modelTurn":{"parts":[{"inlineData":{"mimeType":"audio/pcm;rate=24000","data":"\#(audio)"}}]}\#(words)}}"#)
    }

    private func call(_ name: String, _ args: String, id: String = "late") -> Data {
        frame(#"{"toolCall":{"functionCalls":[{"id":"\#(id)","name":"\#(name)","args":\#(args)}]}}"#)
    }

    private func pass(_ seconds: TimeInterval, in session: VoiceSession) async {
        clock.advance(seconds)
        session.tick()
        await settle()
    }

    private var handedOff: [String] {
        navigator.calls.filter { $0.hasPrefix("hand off ") }.map { String($0.dropFirst("hand off ".count)) }
    }

    /// A quiet session whose hand-offs wait for `releaseHandOff`.
    private func startedForWords() async throws -> VoiceSession {
        navigator.holdsHandOff = true
        let session = try await started(settings: longIdle)
        session.tools.progressInterval = .seconds(3_600)
        return session
    }

    func testWordsTheModelLeavesUnansweredGoToTheAgentAfterFourSeconds() async throws {
        let session = try await startedForWords()
        let log = VoiceDeveloperLog()
        log.isRecording = true
        session.developerLog = log
        say("What's the ", "weather in Paris?", to: session)
        await pass(3.9, in: session)
        XCTAssertEqual(handedOff, [])
        await pass(0.11, in: session)
        XCTAssertEqual(handedOff, ["What's the weather in Paris?"], "His own words, once the model was silent for 4 s")
        XCTAssertEqual(session.state, .listening, "As after any hand-off")
        let note = try XCTUnwrap(sent().last?.noteText)
        XCTAssertTrue(note.contains("\"What's the weather in Paris?\""), note)
        XCTAssertTrue(note.contains("handed it to the Agent itself"), note)
        XCTAssertFalse(sent().contains { $0.turnText != nil }, "The model is not asked to speak")
        let entry = try XCTUnwrap(log.conversations.first?.entries.first { $0.kind == .handedOver })
        XCTAssertEqual(entry.text, "status: started\nrequest: What's the weather in Paris?\nwaited: 4010 ms")

        await pass(3, in: session)
        navigator.releaseHandOff()
        try await waitUntil { self.briefing(kinds: ["agent answer"]) != nil }
        XCTAssertEqual(briefing(kinds: ["agent answer"])?["request"] as? String, "What's the weather in Paris?")
        session.receive(speech(milliseconds: 900, saying: "It rains."))
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        await pass(5, in: session)
        XCTAssertEqual(handedOff.count, 1)
    }

    func testNothingIsHandedOverOnceTheModelActsOrTheUserTakesTheWordsBack() async throws {
        let correction = SpokenCorrection(heard: "Open the news", meant: "Open the views", startedRun: false)
        let ends: [(String, (VoiceSession) -> Void)] = [
            ("tool call", { $0.receive(self.call("browse_move", #"{"action":"next"}"#)) }),
            ("tool call, its last words late", { $0.receive(self.call("browse_move", #"{"action":"next"}"#)); self.hear(" now", in: $0) }),
            ("speech", { $0.receive(self.speech(milliseconds: 50)) }),
            ("speech, its last words late", { $0.receive(self.speech(milliseconds: 300, saying: "Sure.")); self.hear(" now", in: $0) }),
            ("mute", { $0.setMuted(true); self.hear(" now", in: $0) }),
            ("mute and back", { $0.setMuted(true); $0.setMuted(false) }),
            ("typing", { $0.setPausedForTyping(true) }),
            ("typed", { $0.sendText("Open the views") }),
            ("corrected", { $0.correct(correction, agentHasIt: false) }),
            ("corrected at the Agent", { $0.correct(correction, agentHasIt: true) }),
            ("ended", { $0.stop() })
        ]
        for (name, end) in ends {
            navigator = FakeVoiceNavigator()
            let session = try await startedForWords()
            say("Open the news", to: session, endsTurn: false)
            await pass(2, in: session)
            end(session)
            await pass(4.1, in: session)
            await pass(4.1, in: session)
            XCTAssertEqual(handedOff, [], name)
            session.stop()
        }
    }

    /// Speech that says nothing to the user, or that he did not ask for.
    func testSilenceAndBriefingsAreNoAnswer() async throws {
        let briefing = VoiceBriefing(kind: .handOffAnswer, facts: ["answer": "Four."], scheduling: .whenIdle, spokenText: "Four.")
        let turnEnd = frame(#"{"serverContent":{"turnComplete":true}}"#)
        let sounds: [(String, (VoiceSession) -> Void)] = [
            ("too short", { $0.receive(self.speech(milliseconds: 49)) }),
            ("words without sound", { $0.receive(self.frame(#"{"serverContent":{"outputTranscription":{"text":"Sure."}}}"#)) }),
            ("placeholder", { $0.receive(self.speech(milliseconds: 300, saying: "<no speech ")); $0.receive(self.speech(milliseconds: 1, saying: "detected>")) }),
            ("briefing", { $0.brief(briefing); $0.receive(self.speech(milliseconds: 2_000, saying: "It is four.")) }),
            ("briefing after the turn", { $0.brief(briefing); $0.receive(turnEnd); $0.receive(self.speech(milliseconds: 2_000)) })
        ]
        for (name, sound) in sounds {
            for endsTurn in [true, false] {
                navigator = FakeVoiceNavigator()
                let session = try await startedForWords()
                say("Open the news", to: session, endsTurn: false)
                await pass(1, in: session)
                sound(session)
                if endsTurn { session.receive(turnEnd) }
                await pass(2.9, in: session)
                XCTAssertEqual(handedOff, [], name)
                await pass(0.2, in: session)
                XCTAssertEqual(handedOff, ["Open the news"], name)
                session.stop()
            }
        }
        // The turn after the briefing's is an answer again.
        navigator = FakeVoiceNavigator()
        let session = try await startedForWords()
        session.brief(briefing)
        session.receive(speech(milliseconds: 2_000))
        session.receive(turnEnd)
        say("And five?", to: session, endsTurn: false)
        session.receive(speech(milliseconds: 400))
        await pass(4.1, in: session)
        XCTAssertEqual(handedOff, [])
    }

    func testMoreWordsStartTheWaitAnewAndGoAlong() async throws {
        let session = try await startedForWords()
        say("Open the news", to: session)
        await pass(3, in: session)
        session.captureGate(open: true)
        await pass(3, in: session)
        XCTAssertEqual(handedOff, [], "He is still talking")
        hear("about tariffs", in: session)
        session.captureGate(open: false)
        await pass(3.9, in: session)
        XCTAssertEqual(handedOff, [])
        await pass(0.2, in: session)
        XCTAssertEqual(handedOff, ["Open the news about tariffs"])
        // What he adds later is new.
        say("And the comments", to: session)
        await pass(4.1, in: session)
        XCTAssertEqual(handedOff, ["Open the news about tariffs", "And the comments"])
    }

    /// The words that agree to a send are for the app, also those transcribed after it is done.
    func testWordsForASpokenConfirmationNeverReachTheAgent() async throws {
        let session = try await startedForWords()
        let facts = ConfirmationFacts(site: "a.example", target: "Ann", text: "Hello")
        let room = FakeConfirmationRoom()
        room.facts = facts
        let run = SpokenConfirmationRun(
            ticket: ConfirmationTicket(id: UUID(), action: .send, facts: facts), room: room, clock: clock, runsLoop: false
        )
        say("Send it to Ann", to: session)
        session.attach(run)
        run.handle(.cardShown(voice: true))
        try await waitUntil { if case .echoTail = run.phase { true } else { false } }
        await pass(0.5, in: session)
        run.handle(.tick)
        guard case .listening = run.phase else { return XCTFail("\(run.phase)") }
        session.captureGate(open: true)
        session.microphoneFrame(Data(count: 4))
        hear("确认", in: session)
        run.handle(.hearingLost)
        XCTAssertFalse(run.silencesModel)
        hear("发送", in: session)
        session.captureGate(open: false)
        await pass(1, in: session)
        session.captureGate(open: true)
        hear("确认发送", in: session)
        session.captureGate(open: false)
        await pass(4.1, in: session)
        await pass(4.1, in: session)
        XCTAssertEqual(handedOff, [])

        say("Open the news", to: session)
        await pass(4.1, in: session)
        XCTAssertEqual(handedOff, ["Open the news"], "Later words are requests again")
    }

    func testALateCallForWordsTheAppHandedOverRunsNothingTwice() async throws {
        let session = try await startedForWords()
        say("Show me the next story", to: session, endsTurn: false)
        await pass(4.1, in: session)
        XCTAssertEqual(handedOff, ["Show me the next story"])
        let before = navigator.calls
        for (name, args) in [("hand_off_to_agent", #"{"request":"open the next story"}"#), ("browse_move", #"{"action":"next"}"#)] {
            session.receive(call(name, args))
            await settle()
            session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
            XCTAssertEqual(try lastResponse()["status"] as? String, "already started")
            XCTAssertEqual(sent().last { $0.isToolResponse }, .toolResponse(id: "late", name: name, scheduling: "SILENT"))
        }
        XCTAssertEqual(navigator.calls, before)

        // He speaks on: a late call for the old words changes nothing about the new ones.
        say("and its comments", to: session, endsTurn: false)
        session.receive(call("hand_off_to_agent", #"{"request":"Show me the next story."}"#))
        await pass(4.1, in: session)
        XCTAssertEqual(handedOff, ["Show me the next story", "and its comments"])

        // New words the model does take up are its own again, and "never mind" always works.
        say("Never mind", to: session, endsTurn: false)
        session.receive(call("hand_off_to_agent", #"{"action":"cancel"}"#))
        await settle()
        XCTAssertEqual(navigator.calls.last, "cancel hand-off")
        say("Open the news", to: session, endsTurn: false)
        session.receive(call("hand_off_to_agent", #"{"request":"Open the news"}"#))
        await pass(4.1, in: session)
        XCTAssertEqual(handedOff.suffix(2), ["and its comments", "Open the news"])
        XCTAssertEqual(handedOff.count, 3)
    }

    /// Without a connection the words still reach the Agent, once; the next connection hears about it.
    func testWordsAreHandedOverWhileTheConnectionIsDown() async throws {
        let session = try await startedForWords()
        say("Open the news", to: session, endsTurn: false)
        await pass(2, in: session)
        clock.holdsSleeps = true
        transports[0].drop()
        try await waitUntil { session.state == .reconnecting }
        await pass(2.1, in: session)
        XCTAssertEqual(session.state, .reconnecting)
        XCTAssertEqual(handedOff, ["Open the news"])
        clock.holdsSleeps = false
        try await waitForTransports(2)
        session.receive(frame(#"{"setupComplete":{}}"#))
        await pass(1.1, in: session)
        XCTAssertEqual(sent().compactMap(\.noteText).filter { $0.contains("handed it to the Agent itself") }.count, 1)
        await pass(4.1, in: session)
        XCTAssertEqual(handedOff.count, 1)
        navigator.releaseHandOff()
        try await waitUntil { self.briefing(kinds: ["agent answer"]) != nil }
    }

    /// The server is gone without a word: the answer sent there is sent again on the next connection.
    func testAStallAfterAHandOverRepeatsNoWordsAndLosesNoAnswer() async throws {
        let session = try await startedForWords()
        say("Open the news", to: session, endsTurn: false)
        await pass(1, in: session)
        await pass(3.1, in: session)
        XCTAssertEqual(handedOff, ["Open the news"])
        navigator.releaseHandOff()
        try await waitUntil { self.briefing(kinds: ["agent answer"]) != nil }
        await pass(5, in: session)
        XCTAssertEqual(transports.count, 1)
        await pass(2, in: session)
        try await waitForTransports(2)
        XCTAssertNil(briefing(kinds: ["agent answer"]))
        session.receive(frame(#"{"setupComplete":{}}"#))
        XCTAssertNotNil(briefing(kinds: ["agent answer"]))
        await pass(4.1, in: session)
        XCTAssertEqual(handedOff.count, 1)
    }

    func testFillersAndPlaceholdersAreNoRequestAndAGoodbyeEnds() async throws {
        for words in ["嗯。", "谢谢。", "啊", "OK.", "Uh, um", "<noise>", "...", "<no speech detected>"] {
            navigator = FakeVoiceNavigator()
            let session = try await startedForWords()
            say(words, to: session)
            await pass(4.1, in: session)
            await pass(4.1, in: session)
            XCTAssertEqual(navigator.calls, [], words)
            XCTAssertEqual(session.state, .listening, words)
            session.stop()
        }
        for words in ["Bye bye.", "再见！", "拜拜", "Goodbye"] {
            let session = try await startedForWords()
            say(words, to: session)
            await pass(4.1, in: session)
            await pass(0.6, in: session)
            XCTAssertEqual(navigator.calls, [], words)
            XCTAssertEqual(session.state, .ended(.model), words)
        }
        let session = try await startedForWords()
        say("嗯", to: session)
        say("say goodbye to Ann in the chat", to: session)
        await pass(4.1, in: session)
        XCTAssertEqual(handedOff, ["嗯 say goodbye to Ann in the chat"])
    }

    func testNoTextWithASavedKeyGoesOut() async throws {
        let session = try await started()
        session.secrets = { ["sk-live-Abcd1234"] }
        session.sendText("My key is sk-live-Abcd1234, is that right?")
        let typed = try XCTUnwrap(transports[0].sent.last { $0.contains("My key is") })
        XCTAssertFalse(typed.contains("Abcd1234"), typed)
        XCTAssertTrue(typed.contains("is that right?"), typed)

        // Only words are changed: a key that is also a word of the protocol breaks nothing.
        let answer = GeminiLive.ClientMessage.toolResponse([.init(
            id: "a", name: "function", response: ["content": .array([.object(["text": "a function, sk-live-Abcd1234"])])], scheduling: .silent
        )]).without(secrets: ["function", "response", "sk-live-Abcd1234"])
        let sent = try GeminiLive.encode(answer)
        XCTAssertTrue(sent.hasPrefix(#"{"toolResponse":{"functionResponses":[{"id":"a","name":"function","response":{"content":[{"text":"a [REDACTED_API_KEY], [REDACTED_API_KEY]"#), sent)
    }

    /// "Next" is no work for the Agent: the app moves, and a late call for it does not move again.
    func testABrowserActionIsDoneByTheApp() async throws {
        navigator.pageContext = FakeVoiceNavigator.topicPage(post: 3)
        let session = try await startedForWords()
        say("Next.", to: session, endsTurn: false)
        await pass(4.1, in: session)
        try await waitUntil { self.sent().contains { $0.noteText?.contains("the app did it itself: ") ?? false } }
        XCTAssertEqual(navigator.calls.filter { $0 != "read 3" }, ["next"])
        let told = try XCTUnwrap(briefing(kinds: ["context"]), "How it went is told, not kept")
        XCTAssertFalse((told["shown"] as? String ?? "").isEmpty)
        session.receive(call("browse_move", #"{"action":"next"}"#))
        await settle()
        XCTAssertEqual(navigator.calls.filter { $0 != "read 3" }, ["next"])
    }

    func testWhatCannotStartIsSaidAndACardKeepsItsRun() async throws {
        navigator.handOffRefusal = "The Agent is busy with another request."
        let session = try await startedForWords()
        say("Open the news", to: session)
        await pass(4.1, in: session)
        XCTAssertEqual(briefing(kinds: ["agent ended"])?["shown"] as? String, "The Agent is busy with another request.")
        // It was not handed over, so the model may still do it.
        navigator.handOffRefusal = nil
        session.receive(call("hand_off_to_agent", #"{"request":"Open the news"}"#))
        await settle()
        XCTAssertEqual(handedOff, ["Open the news", "Open the news"])

        navigator.waitingCard = HandOffWaitingCard(id: "c", asks: "Send?")
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        say("Yes, go on", to: session)
        await pass(4.1, in: session)
        XCTAssertEqual(handedOff.count, 2, "A new request would stop the run that waits at the card")
        say("Yes", to: session)
        navigator.waitingCard = nil
        await pass(4.1, in: session)
        XCTAssertEqual(handedOff.count, 2, "Said to the card, which was answered on the screen before the time was up")
        say("Open the weather", to: session)
        await pass(4.1, in: session)
        XCTAssertEqual(handedOff.last, "Open the weather")
    }

    /// Whole way: the server hears him, ends its turn with nothing, and the Agent answers his own words.
    func testASilentServerStillGetsTheUserAnAnswer() async throws {
        let client = RecordedModelClient([.success(AgentModelTurnResponse(text: "Two boxes wore out."))])
        let agent = Self.agentSession(client: client)
        navigator.agentHandOff = AgentHandOff(agent: agent)
        let session = try await started(settings: longIdle)
        session.tools.progressInterval = .seconds(3_600)
        session.onTranscript = { role, text, date in agent.appendVoiceTurn(role, text: text, at: date) }
        let server = transports[0]
        server.onSend = { [unowned server] message in
            guard message == .audioStreamEnd else { return }
            server.deliver(#"{"serverContent":{"inputTranscription":{"text":"Do people regret soldered eMMC?"}}}"#)
            server.deliver(#"{"serverContent":{"turnComplete":true}}"#)
        }
        session.captureGate(open: true)
        session.microphoneFrame(Data(repeating: 1, count: 1_280))
        session.captureGate(open: false)
        await pass(1, in: session)
        try await waitUntil { !agent.voiceTurns.isEmpty }
        await pass(3.9, in: session)
        XCTAssertTrue(agent.runs.isEmpty)
        await pass(0.2, in: session)
        try await waitUntil(timeout: 15) { self.briefing(kinds: ["agent answer", "agent ended"]) != nil }
        XCTAssertEqual(briefing(kinds: ["agent answer", "agent ended"])?["answer"] as? String, "Two boxes wore out.")
        XCTAssertEqual(agent.runs.map(\.prompt), ["Do people regret soldered eMMC?"])
        XCTAssertEqual(agent.runs.first?.origin, .voice)
        XCTAssertEqual(agent.voiceTurns.map(\.text), ["Do people regret soldered eMMC?"])
        XCTAssertLessThan(agent.voiceTurns[0].createdAt, agent.runs[0].startedAt)
    }

    /// Replaced before its request reached the model's history, the first request goes along with the new one, but
    /// the Agent carries on with it only when it also sees the user's own words since, which may withdraw it.
    func testAReplacedHandOffIsCarriedOnOnlyWithTheUsersWordsSince() async throws {
        func secondTurn(heard: String?) async throws -> String {
            let client = RecordedModelClient([.success(AgentModelTurnResponse(text: "Done."))])
            let agent = Self.agentSession(client: client)
            let handOff = AgentHandOff(agent: agent)
            XCTAssertNil(handOff.start("Hide the sidebar"))
            if let heard {
                let started = try XCTUnwrap(agent.runs.last?.startedAt)
                agent.appendVoiceTurn(.voiceUser, text: heard, at: started.addingTimeInterval(0.001))
            }
            XCTAssertNil(handOff.start("Make the text bigger"))
            let outcome = await handOff.outcome()
            XCTAssertEqual(outcome, .answered("Done."))
            guard case .user(let turn)? = client.recordedRequests.first?.messages.last else {
                XCTFail("no user turn")
                return ""
            }
            XCTAssertTrue(turn.contains("Previous request, stopped before it started: \"Hide the sidebar\"."), turn)
            XCTAssertTrue(turn.hasSuffix("The user's message:\nMake the text bigger"), turn)
            return turn
        }
        let withWords = try await secondTurn(heard: "Never mind, only make the text bigger")
        let words = try XCTUnwrap(withWords.range(of: "User: Never mind, only make the text bigger"), withWords)
        let rule = try XCTUnwrap(withWords.range(of: "Also do it, unless the new request or the user's words above change, withdraw or narrow it"), withWords)
        XCTAssertLessThan(words.lowerBound, rule.lowerBound)

        let withoutWords = try await secondTurn(heard: nil)
        XCTAssertTrue(withoutWords.contains("For context only: do not carry on with it"), withoutWords)
        XCTAssertFalse(withoutWords.contains("Also do it"), withoutWords)
    }

    /// The Agent hears, with every spoken request, to ask for a choice the user did not make.
    func testAHandOffAsksForAChoiceTheUserDidNotMake() async throws {
        let turn = try await handedOffTurn("Add a milk tea to the cart")
        XCTAssertTrue(turn.contains("do not accept the preselected one: stop before adding or submitting and answer with that question"), turn)
    }

    /// A misheard name is matched to the one on the page that sounds like it, or asked about.
    func testAHandOffSaysHowToTakeAMisheardName() async throws {
        let turn = try await handedOffTurn("Open the thread by Jon")
        XCTAssertTrue(turn.contains("exactly one there sounds like it, use that one and name it in your answer. If several could fit, do not pick one: ask which."), turn)
    }

    /// The Agent can tell a change the user asked for from one the voice model added: it gets what was said, with the
    /// question a "yes" answers, and the rule to ask first. Whether the models follow it is for the live voice bench.
    func testAHandOffLetsTheAgentAskBeforeAChangeTheUserDidNotAskFor() async throws {
        let conversations: [(request: String, said: [(BrowserAgentMessage.Role, String)])] = [
            ("Archive the thread", [(.voiceUser, "Is this thread solved?")]),
            ("Archive the thread", [(.voiceUser, "Archive this thread")]),
            ("Archive the thread", [(.voiceUser, "Is this thread solved?"), (.voiceReply, "Yes. Should I archive it?"), (.voiceUser, "Yes please")])
        ]
        for (request, said) in conversations {
            let turn = try await handedOffTurn(request, said: said)
            let words = said.map { ($0.0 == .voiceUser ? "User: " : "Voice assistant: ") + $0.1 }.joined(separator: "\n")
            let heard = try XCTUnwrap(turn.range(of: words), turn)
            let rule = try XCTUnwrap(turn.range(of: AgentHandOff.askFirstRule), turn)
            XCTAssertLessThan(heard.lowerBound, rule.lowerBound)
        }
        XCTAssertTrue(AgentHandOff.askFirstRule.contains("If they plainly did not, do the rest without that step and end your answer by asking whether to do it."))
        XCTAssertTrue(AgentHandOff.askFirstRule.contains("Whatever they did ask for, with the steps it needs, do without asking whether to."))
    }

    /// The Agent's user turn for one handed-off request.
    private func handedOffTurn(_ request: String, said: [(BrowserAgentMessage.Role, String)] = []) async throws -> String {
        let client = RecordedModelClient([.success(AgentModelTurnResponse(text: "Done."))])
        let agent = Self.agentSession(client: client)
        let start = Date()
        for (index, turn) in said.enumerated() {
            agent.appendVoiceTurn(turn.0, text: turn.1, at: start.addingTimeInterval(Double(index) * 0.001))
        }
        let handOff = AgentHandOff(agent: agent)
        XCTAssertNil(handOff.start(request))
        _ = await handOff.outcome()
        guard case .user(let turn)? = client.recordedRequests.first?.messages.last else {
            XCTFail("no user turn")
            return ""
        }
        XCTAssertTrue(turn.hasSuffix("The user's message:\n\(request)"), turn)
        return turn
    }

    /// Cancel says what was asked and which steps were done; with nothing running it cancels nothing.
    func testCancelReportsWhatTheAgentHadDone() async throws {
        let client = RecordedModelClient([
            .success(AgentModelTurnResponse(text: "", toolCalls: [AgentModelToolCall(id: "c1", name: "read_page", arguments: [:])]))
        ])
        let (secondTurn, reached) = AsyncStream.makeStream(of: Void.self)
        client.onRequest = { turn in
            guard turn == 2 else { return }
            reached.finish()
            try await Task.sleep(for: .seconds(600)) // Until Stop cancels it.
        }
        let agent = Self.agentSession(client: client)
        navigator.agentHandOff = AgentHandOff(agent: agent)
        let bridge = VoiceToolBridge(navigator: navigator)
        _ = await bridge.handle(.init(id: "h", name: "hand_off_to_agent", args: ["request": "Mute this thread"]), eyesFree: false)
        for await _ in secondTurn {}
        let cancel = GeminiLive.FunctionCall(id: "c", name: "hand_off_to_agent", args: ["action": "cancel"])
        let stopped = await bridge.handle(cancel, eyesFree: false).response
        XCTAssertEqual(stopped["status"], "cancelled")
        let content = try XCTUnwrap(stopped["content"]?.stringValue)
        XCTAssertTrue(content.hasPrefix("Request: Mute this thread\nSteps before it stopped:\n- read_page structure: "), content)
        XCTAssertTrue(stopped["message"]?.stringValue?.contains("what it had and hadn't done") ?? false)

        let nothing = await bridge.handle(cancel, eyesFree: false).response
        XCTAssertEqual(nothing["status"], "unavailable")
        XCTAssertEqual(nothing["shown"], "No hand-off is running, so nothing was cancelled.")
        bridge.stop()
    }

    // The next five run the real `run_js` tool, so the voice hears of the steps as they really are.

    /// "Never mind" can name what a script acted on, not only what it returned; text it typed stays out.
    func testCancelNamesWhatAScriptActedOnWithoutTheTextItTyped() async throws {
        let page = try await newsletterPage()
        let (handOff, next) = heldHandOff(on: page, turns: [
            "const note = document.querySelector('#note'); note.value = 'Dear Ada, private words'; return note.value;",
            "const code = document.querySelector('#note'); code.value = 123; return code.value;",
            "[...document.querySelectorAll('button')].find(b => b.textContent === 'Weekly').click(); return 'ok';",
            nil
        ])
        XCTAssertNil(handOff.start("Write a note, choose weekly and save it"))
        await next()
        let report = try XCTUnwrap(handOff.cancel())
        let clicked = try await page.runJS(code: "return document.querySelector('#out').textContent").valueJSON
        XCTAssertEqual(clicked, "\" weekly\"")
        let lines = report.split(separator: "\n")
        XCTAssertEqual(lines.count, 5, report)
        XCTAssertTrue(lines[2].contains("querySelector('#note'); note.value = …"), report)
        XCTAssertTrue(lines[3].hasSuffix("code.value = …; return code.value;: …"), report)
        XCTAssertTrue(lines[4].contains(#"b.textContent === 'Weekly').click()"#) && lines[4].hasSuffix(#": "ok""#), report)
        XCTAssertFalse(report.contains("private"), report)
        XCTAssertFalse(report.contains("Save"), report)
    }

    /// While the Agent works, the voice hears what its latest script does, shortened, without the text it types.
    func testProgressSaysWhatAScriptDoesWithoutTheTextItTypes() async throws {
        let page = try await newsletterPage()
        let rows = [
            (code: "document.querySelector('#note').value = 'private words'", step: "document.querySelector('#note').value = …"),
            (code: "document.querySelector('#note').value = '4111 private'; \(String(repeating: "document.title; ", count: 20))document.querySelector('#save').click()",
             step: "document.querySelector('#note').value = … t.title; document.title; document.title; document.querySelector('#save').click()")
        ]
        for row in rows {
            let (handOff, next) = heldHandOff(on: page, turns: [row.code, nil])
            navigator.agentHandOff = handOff
            let bridge = VoiceToolBridge(navigator: navigator)
            bridge.progressInterval = .milliseconds(10)
            var heard: [VoiceBriefing] = []
            bridge.onBriefing = { heard.append($0) }
            _ = await bridge.handle(.init(id: "h", name: "hand_off_to_agent", args: ["request": "Write a note"]), eyesFree: false)
            await next()
            try await waitUntil(timeout: 30, for: "the progress") { !heard.isEmpty }
            XCTAssertFalse("\(heard)".contains("private"), "\(heard)")
            XCTAssertEqual(heard.map { $0.facts["step"] }, [.string("Step 1, run_js \(row.step)")])
            _ = handOff.cancel()
            bridge.stop()
        }
        let typed = try await page.runJS(code: "return document.querySelector('#note').value + document.querySelector('#out').textContent").valueJSON
        XCTAssertEqual(typed, "\"4111 private save\"")
    }

    /// A script can fail after it clicked: its step is reported, as one that may have had an effect.
    func testCancelReportsAFailedStepAsOneThatMayHaveTakenEffect() async throws {
        let page = try await newsletterPage()
        let (handOff, next) = heldHandOff(on: page, turns: [
            "document.querySelector('#save').click(); throw new Error('answer lost');", nil
        ])
        XCTAssertNil(handOff.start("Save it"))
        await next()
        let report = try XCTUnwrap(handOff.cancel())
        let clicked = try await page.runJS(code: "return document.querySelector('#out').textContent").valueJSON
        XCTAssertEqual(clicked, "\" save\"")
        XCTAssertTrue(report.contains("- run_js document.querySelector('#save').click()"), report)
        XCTAssertTrue(report.contains("failed, may still have taken effect (Error: "), report)
        XCTAssertFalse(report.contains("No step was done"), report)
    }

    /// The report covers the hand-off that this one replaced, and no hand-off before that chain.
    func testCancelIncludesWhatTheReplacedHandOffHadDone() async throws {
        let page = try await newsletterPage()
        let (handOff, next) = heldHandOff(on: page, turns: [
            "document.querySelector('#save').click(); return 'ok';", nil, nil, nil
        ])
        XCTAssertNil(handOff.start("Save it and tell me the price"))
        await next()
        XCTAssertNil(handOff.start("In euros"))
        await next()
        let report = try XCTUnwrap(handOff.cancel())
        XCTAssertTrue(report.hasPrefix("Request: Save it and tell me the price / In euros\nSteps before it stopped:\n"), report)
        XCTAssertTrue(report.contains("- run_js document.querySelector('#save').click()"), report)

        XCTAssertNil(handOff.start("Read the title"))
        await next()
        XCTAssertEqual(handOff.cancel(), "Request: Read the title\nNo step was done before it stopped.")
    }

    /// A long run's latest steps reach the voice, and it hears that earlier ones are left out.
    func testCancelKeepsTheLatestStepsOfALongRun() async throws {
        let page = try await newsletterPage()
        let padding = String(repeating: "document.title; ", count: 20)
        let (handOff, next) = heldHandOff(on: page, turns: (1...40).map { "\(padding)document.querySelector('#item-\($0)-'); return 1;" } + [nil])
        navigator.agentHandOff = handOff
        XCTAssertNil(handOff.start("Tidy the page"))
        await next()
        let bridge = VoiceToolBridge(navigator: navigator)
        let stopped = await bridge.handle(.init(id: "c", name: "hand_off_to_agent", args: ["action": "cancel"]), eyesFree: false).response
        let content = try XCTUnwrap(stopped["content"]?.stringValue)
        XCTAssertTrue(content.hasSuffix("document.querySelector('#item-40-'); return 1;: 1"), content)
        XCTAssertFalse(content.contains("#item-1-"), content)
        XCTAssertTrue(content.contains(" earlier ones not listed):\n"), content)
        XCTAssertTrue(stopped["message"]?.stringValue?.contains("only if no step there could have caused it") ?? false)
    }

    /// Two buttons that write down their clicks, and a text field.
    private func newsletterPage() async throws -> AgentBridge {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = Self.sharedDataStore
        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 844), configuration: configuration)
        let window = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first.map(UIWindow.init(windowScene:))
            ?? UIWindow(frame: webView.frame)
        let controller = UIViewController()
        controller.view.addSubview(webView)
        window.rootViewController = controller
        window.isHidden = false
        addTeardownBlock { @MainActor in
            window.isHidden = true
            window.rootViewController = nil
        }
        webView.loadHTMLString("""
        <title>Newsletter</title><textarea id="note"></textarea><p id="out"></p>
        <button onclick="out.textContent += ' weekly'">Weekly</button>
        <button id="save" onclick="out.textContent += ' save'">Save choice</button>
        """, baseURL: URL(string: "https://fixture.local/newsletter"))
        try await waitUntil(timeout: 30, for: "the page") { !webView.isLoading && webView.title == "Newsletter" }
        return AgentBridge(webView: webView)
    }

    /// A hand-off over a real Agent session: each turn runs a script on the page, or (nil) thinks until it is stopped.
    /// `next` waits until the next such turn.
    private func heldHandOff(on page: AgentBridge, turns: [String?]) -> (handOff: AgentHandOff, next: () async -> Void) {
        let client = RecordedModelClient(turns.enumerated().map { index, code in
            .success(AgentModelTurnResponse(text: "", toolCalls: code.map {
                [AgentModelToolCall(id: "c\(index)", name: "run_js", arguments: ["code": .string($0)])]
            } ?? []))
        })
        let (thinking, thinks) = AsyncStream.makeStream(of: Void.self)
        client.onRequest = { turn in
            guard turns[turn - 1] == nil else { return }
            thinks.yield()
            try await Task.sleep(for: .seconds(600)) // Until Stop cancels it.
        }
        let agent = Self.agentSession(client: client, page: page, maxSteps: turns.count)
        return (AgentHandOff(agent: agent), { for await _ in thinking { return } })
    }

    func testTheSessionDeclaresTheRegistrysVoiceToolsAndRefusesOthers() async throws {
        let session = try await started()
        let declared = transports[0].declaredNames
        let browse = BrowseToolContext(navigator: navigator, isOnForum: true)
        XCTAssertEqual(declared, FakeVoiceNavigator.forumRegistry(browse).definitions.map(\.name) + ["end", "hand_off_to_agent"])
        XCTAssertFalse(declared.contains("find"))
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_f","name":"find","args":{"query":"fan"}}]}}"#))
        await settle()
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        XCTAssertEqual(try lastResponse()["shown"] as? String, "There is no tool called find.")
        XCTAssertTrue(navigator.calls.isEmpty)
    }

    func testFinishedVoiceTurnsGoToTheConversation() async throws {
        let session = try await started()
        var turns: [String] = []
        session.onTranscript = { role, text, _ in turns.append("\(role.rawValue): \(text)") }
        session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"Next "}}}"#))
        session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"post."}}}"#))
        XCTAssertTrue(turns.isEmpty, "Not before the turn ends")
        session.receive(frame(#"{"serverContent":{"outputTranscription":{"text":"You're on post 4."}}}"#))
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        XCTAssertEqual(turns, ["voiceUser: Next post.", "voiceReply: You're on post 4."])
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        XCTAssertEqual(turns.count, 2, "Nothing twice")

        // An interrupted reply is finished where it was cut; the next turn's reply is whole.
        session.receive(frame(#"{"serverContent":{"outputTranscription":{"text":"The long story is"}}}"#))
        session.receive(frame(#"{"serverContent":{"interrupted":true}}"#))
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        session.receive(frame(#"{"serverContent":{"outputTranscription":{"text":"Short version."}}}"#))
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        XCTAssertEqual(turns.suffix(2), ["voiceReply: The long story is", "voiceReply: Short version."])

        // Typed input ends the reply in progress before its own words.
        session.receive(frame(#"{"serverContent":{"outputTranscription":{"text":"Half a"}}}"#))
        session.sendText("Stop, go back")
        session.receive(frame(#"{"serverContent":{"outputTranscription":{"text":"Going back."}}}"#))
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        XCTAssertEqual(turns.suffix(3), ["voiceReply: Half a", "voiceUser: Stop, go back", "voiceReply: Going back."])
    }

    static func agentSession(client: RecordedModelClient, page: AgentPageDriving? = nil, maxSteps: Int = 6) -> BrowserAgentSession {
        BrowserAgentSession(
            pageDriver: page ?? FixturePageDriver(page: .init(url: "https://forum.example/t/fan-noise/42", title: "Fan noise")),
            modelClient: client,
            configProvider: {
                var cfg = ProviderConfiguration(provider: .ollama); cfg.model = "agent-model"
                return BrowserAgentRuntimeConfig(
                    selection: ModelSelection(provider: .ollama, model: "agent-model"), configuration: cfg,
                    maxSteps: maxSteps, truncationLimit: 20_000, customInstructions: "", redactedSecrets: []
                )
            }
        )
    }

    func testToolMarkupSpokenAsTextIsCutAndCorrected() async throws {
        let session = try await started()
        session.receive(frame(#"{"serverContent":{"outputTranscription":{"text":"Sure. <tool_call>find(query"}}}"#))
        XCTAssertEqual(audio.flushes, 1)
        XCTAssertEqual(session.lastModelText, "Sure.")
        session.receive(audioFrame())
        XCTAssertTrue(audio.played.isEmpty, "The rest of the turn is dropped")
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        XCTAssertEqual(sent().last?.turnText, VoiceWatchdog.markupCorrection)
    }

    // MARK: Silent notes and grounding

    func testNotesWaitForQuietAndSendOnlyTheChange() async throws {
        navigator.pageContext = FakeVoiceNavigator.topicPage(post: 3, visible: [3])
        navigator.brief = brief()
        navigator.visible = [VisiblePost(number: 3, username: "bob", excerpt: "Try the quiet profile.")]
        let session = try await started()
        await settle()
        let before = sent().compactMap(\.noteText).count

        // The model speaks: the next note waits.
        session.receive(audioFrame())
        navigator.pageContext = FakeVoiceNavigator.topicPage(post: 4, visible: [4])
        navigator.visible = [VisiblePost(number: 4, username: "carol", excerpt: "Mine is louder after the update.")]
        session.pageChanged(navigator.pageContext)
        await settle()
        XCTAssertEqual(sent().compactMap(\.noteText).count, before)
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        session.tick()
        let delta = try XCTUnwrap(sent().compactMap(\.noteText).last)
        XCTAssertTrue(delta.contains("At Post 4 of 9 by carol."), delta)
        XCTAssertFalse(delta.contains("is on the topic"), "The brief isn't sent again")

        // Nothing changed: no note.
        session.pageChanged(navigator.pageContext)
        await settle()
        session.tick()
        XCTAssertEqual(sent().compactMap(\.noteText).count, before + 1)
    }

    func testScreenReferenceSendsTheFocusedPostBeforeTheAnswer() async throws {
        for words in ["Is this post right?", "他说的对吗", "這一樓在說什麼"] {
            transports = []
            navigator = FakeVoiceNavigator()
            navigator.pageContext = FakeVoiceNavigator.topicPage(post: 5)
            let session = try await started()
            await settle()
            session.captureGate(open: true)
            session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"\#(words)"}}}"#))
            await settle()
            XCTAssertEqual(navigator.calls.filter { $0.hasPrefix("read") }, ["read 5"], words)
            let note = try XCTUnwrap(sent().compactMap(\.noteText).last, words)
            XCTAssertTrue(note.hasPrefix("[Screen: full text of Post 5"), note)
            // Once per post.
            session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":" this one"}}}"#))
            await settle()
            XCTAssertEqual(navigator.calls.filter { $0.hasPrefix("read") }.count, 1)
            session.stop()
        }
        XCTAssertFalse(VoiceContext.refersToScreen("Find posts about fan noise"))
        XCTAssertFalse(VoiceContext.refersToScreen("thispostman"), "Whole words in English")
    }

    func testGroundingSwitchesTurnItOff() async throws {
        var settings = VoiceSettings()
        settings.groundsOnScreenReference = false
        settings.groundsOnDwell = false
        navigator.pageContext = FakeVoiceNavigator.topicPage(post: 5)
        let session = try await started(settings: settings)
        session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"what did he say"}}}"#))
        session.pageChanged(navigator.pageContext)
        clock.advance(3)
        session.tick()
        await settle()
        XCTAssertFalse(navigator.calls.contains { $0.hasPrefix("read") })
    }

    func testDwellingOnAPostSendsItsText() async throws {
        navigator.pageContext = FakeVoiceNavigator.topicPage(post: 6)
        let session = try await started()
        session.pageChanged(navigator.pageContext)
        await settle()
        clock.advance(1)
        session.tick()
        XCTAssertFalse(navigator.calls.contains { $0.hasPrefix("read") })
        clock.advance(1.1)
        session.tick()
        await settle()
        session.tick()
        XCTAssertEqual(navigator.calls.filter { $0.hasPrefix("read") }, ["read 6"])
        XCTAssertTrue(sent().compactMap(\.noteText).last?.contains("full text of Post 6") ?? false)
    }

    // MARK: Network gaps

    func testAShortNetworkGapIsWaitedOutBetweenReconnects() async throws {
        let session = try await started()
        refusedConnections = 2
        transports[0].drop()
        try await waitForTransports(4)
        XCTAssertEqual(clock.sleeps, [0.5, 2, 5])
        session.receive(frame(#"{"setupComplete":{}}"#))
        XCTAssertEqual(session.state, .listening)
    }

    func testStopEndsTheWaitBeforeAReconnect() async throws {
        let session = try await started()
        clock.holdsSleeps = true
        transports[0].drop()
        try await waitUntil { self.clock.sleeps.count == 1 }
        session.stop()
        await settle()
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(session.state, .ended(.user))
        XCTAssertEqual(transports.count, 1, "No connection after Stop")
    }

    // MARK: Resumption

    func testAIStudioResumesWithTheHandleAfterClosingAndResendsTheContext() async throws {
        navigator.pageContext = FakeVoiceNavigator.topicPage(post: 3)
        navigator.brief = brief()
        let session = try await started()
        await settle()
        session.receive(frame(#"{"sessionResumptionUpdate":{"newHandle":"h-1","resumable":true}}"#))
        session.receive(frame(#"{"sessionResumptionUpdate":{"resumable":false}}"#))
        XCTAssertEqual(session.resumptionHandle, "h-1", "A non-resumable update keeps the last handle")

        session.receive(frame(#"{"goAway":{"timeLeft":"50s"}}"#))
        session.tick()
        try await waitForTransports(2)
        XCTAssertEqual(transports.count, 2)
        XCTAssertTrue(transports[0].closed, "Close before resume: AI Studio allows one connection")
        XCTAssertEqual(transports[1].messages.first, .setup(model: "models/gemini-live-1", handle: "h-1"))
        session.receive(frame(#"{"setupComplete":{}}"#))
        let notes = transports[1].messages.compactMap(\.noteText)
        XCTAssertTrue(notes.first?.contains("is on the topic") ?? false, "The whole context again: \(notes)")
    }

    func testAIStudioRefreshesFreshBeforeTheHourAndAfterAGoAwayPastIt() async throws {
        let session = try await started(settings: longIdle)
        session.receive(frame(#"{"sessionResumptionUpdate":{"newHandle":"h-1","resumable":true}}"#))
        clock.advance(53 * 60)
        session.tick()
        XCTAssertEqual(transports.count, 1)
        clock.advance(60)
        session.tick()
        try await waitForTransports(2)
        XCTAssertEqual(transports.count, 2)
        XCTAssertEqual(transports[1].messages.first, .setup(model: "models/gemini-live-1", handle: nil), "A fresh session")
        XCTAssertTrue(transports[0].closed)
        session.receive(frame(#"{"setupComplete":{}}"#))
        XCTAssertNil(session.handleForReconnect(.goAway))

        // A GoAway past the age opens a fresh session too.
        session.receive(frame(#"{"sessionResumptionUpdate":{"newHandle":"h-2","resumable":true}}"#))
        XCTAssertEqual(session.handleForReconnect(.goAway), "h-2")
        clock.advance(55 * 60)
        XCTAssertNil(session.handleForReconnect(.goAway))
    }

    func testVertexNeverResumesAResumedSession() async throws {
        let session = try await started(endpoint: .vertex(project: "p", location: "us-central1"), settings: longIdle)
        let model = "projects/p/locations/us-central1/publishers/google/models/gemini-3.8-live"
        session.receive(frame(#"{"sessionResumptionUpdate":{"newHandle":"v-0","resumable":true}}"#))
        transports[0].drop()
        try await waitForTransports(2)
        XCTAssertEqual(transports[1].messages.first, .setup(model: model, handle: "v-0"))
        session.receive(frame(#"{"setupComplete":{}}"#))
        XCTAssertEqual(session.connectionGeneration, 1)
        // A handle from the resumed connection is never used, and the
        // generation-0 one no longer covers this connection's turns.
        session.receive(frame(#"{"sessionResumptionUpdate":{"newHandle":"v-1","resumable":true}}"#))
        XCTAssertNil(session.resumptionHandle)
        transports[1].drop()
        try await waitForTransports(3)
        XCTAssertEqual(transports[2].messages.first, .setup(model: model, handle: nil), "Fresh, seeded with the context")
        // No 54-minute refresh on Vertex.
        session.receive(frame(#"{"setupComplete":{}}"#))
        clock.advance(70 * 60)
        session.receive(frame("{}"))
        session.tick()
        XCTAssertEqual(transports.count, 3)
    }

    func testAnExpiredSessionStartsFreshAndARefusalFails() async throws {
        let session = try await started()
        session.receive(frame(#"{"sessionResumptionUpdate":{"newHandle":"h-1","resumable":true}}"#))
        transports[0].drop(LiveClose(code: 1008, reason: "Requested entity was not found."))
        try await waitForTransports(2)
        XCTAssertEqual(transports[1].messages.first, .setup(model: "models/gemini-live-1", handle: nil))
        session.receive(frame(#"{"setupComplete":{}}"#))

        let refused = makeSession()
        await refused.start()
        transports.last?.drop(LiveClose(code: 1008, reason: "API keys are not supported by this API."))
        try await waitUntil { refused.state == .failed(.refused("API keys are not supported by this API.")) }
        XCTAssertEqual(refused.state, .failed(.refused("API keys are not supported by this API.")))
    }

    func testStalledTurnRecyclesTheConnectionWithTheHandle() async throws {
        let session = try await started()
        session.receive(frame(#"{"sessionResumptionUpdate":{"newHandle":"h-1","resumable":true}}"#))
        session.captureGate(open: true)
        session.microphoneFrame(Data(repeating: 1, count: 1280))
        session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"next one"}}}"#))
        session.captureGate(open: false)
        clock.advance(1.0)
        session.tick()
        XCTAssertEqual(sent().last, .audioStreamEnd)
        XCTAssertEqual(session.state, .thinking)
        clock.advance(9)
        session.tick()
        XCTAssertEqual(transports.count, 1)
        clock.advance(1.1)
        session.tick()
        try await waitForTransports(2)
        XCTAssertEqual(transports.count, 2)
        XCTAssertEqual(transports[1].messages.first, .setup(model: "models/gemini-live-1", handle: "h-1"))
    }

    func testNoiseWithoutWordsIsNoStall() async throws {
        let session = try await started()
        session.captureGate(open: true)
        session.microphoneFrame(Data(repeating: 1, count: 1280))
        session.captureGate(open: false)
        clock.advance(1.0)
        session.tick()
        XCTAssertEqual(sent().last, .audioStreamEnd)
        XCTAssertEqual(session.state, .listening, "A cough owes no reply")
        session.queueNote("[Screen: x]")
        XCTAssertEqual(sent().last?.noteText, "[Screen: x]", "Quiet again: notes flow")
        clock.advance(11)
        session.tick()
        XCTAssertEqual(transports.count, 1)

        // Words transcribed after the stream ended: now a reply is owed.
        session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"go back"}}}"#))
        XCTAssertEqual(session.state, .thinking)
    }

    func testAFailedGroundingReadIsRetried() async throws {
        navigator.pageContext = FakeVoiceNavigator.topicPage(post: 5)
        navigator.results["read"] = BrowseResult(status: .notFound, shown: "Post 5 couldn't be read.")
        let session = try await started()
        session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"is this post right"}}}"#))
        await settle()
        navigator.results["read"] = nil
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"what about this one"}}}"#))
        await settle()
        XCTAssertEqual(navigator.calls.filter { $0.hasPrefix("read") }.count, 2)
        XCTAssertTrue(sent().compactMap(\.noteText).last?.contains("full text of Post 5") ?? false)
    }

    // MARK: Idle, end, usage

    func testIdleSessionCloses() async throws {
        var settings = VoiceSettings()
        settings.idleTimeout = 60
        let session = try await started(settings: settings)
        clock.advance(59)
        session.tick()
        XCTAssertEqual(session.state, .listening)
        clock.advance(2)
        session.tick()
        XCTAssertEqual(session.state, .ended(.idle))
        XCTAssertTrue(transports[0].closed)
        XCTAssertTrue(audio.stopped)
        XCTAssertGreaterThan(session.connectedSeconds, 0)
    }

    /// WUKO-124: an idle close leaves the handle; the next tap resumes with
    /// it and sends the page note itself (the new session's context is empty).
    func testIdleCloseResumesOnTheNextTapWithThePageNote() async throws {
        navigator.pageContext = PageContext(url: URL(string: "https://news.example.org/a")!, state: .notForum)
        navigator.explicitPageTitle = "Markets"
        let first = try await started()
        first.receive(frame(#"{"sessionResumptionUpdate":{"newHandle":"h-1","resumable":true}}"#))
        clock.advance(VoiceSettings.defaultIdleTimeout + 1)
        first.tick()
        XCTAssertEqual(first.state, .ended(.idle))
        XCTAssertTrue(transports[0].closed, "The socket closes when idle")
        let resumption = try XCTUnwrap(first.resumption)
        XCTAssertEqual(resumption.handle, "h-1")

        clock.advance(60)
        let second = makeSession()
        await second.start(resuming: resumption)
        XCTAssertEqual(transports[1].messages.first, .setup(model: "models/gemini-live-1", handle: "h-1"))
        second.receive(frame(#"{"setupComplete":{}}"#))
        await settle()
        let notes = transports[1].messages.compactMap(\.noteText).joined(separator: "\n")
        XCTAssertTrue(notes.contains("[Screen: the user is on \"Markets\" at news.example.org"), notes)

        // A user's own stop, or a handle past the window, starts fresh.
        second.stop()
        XCTAssertNil(second.resumption)
        clock.advance(VoiceSession.Resumption.window)
        let third = makeSession()
        await third.start(resuming: resumption)
        XCTAssertEqual(transports[2].messages.first, .setup(model: "models/gemini-live-1", handle: nil))
        // Another key or endpoint never takes the handle either.
        XCTAssertFalse(resumption.usable(by: .init(endpoint: .aiStudio, apiKey: "other"), at: resumption.endedAt))
    }

    /// The handle an idle close leaves belongs to the model of that session.
    func testIdleCloseHandleIsOnlyForTheSameModel() async throws {
        let session = makeSession(model: "gemini-3.8-live")
        await session.start()
        XCTAssertEqual(transports[0].messages.first, .setup(model: "models/gemini-3.8-live", handle: nil))
        session.receive(frame(#"{"setupComplete":{}}"#))
        session.receive(frame(#"{"sessionResumptionUpdate":{"newHandle":"h-1","resumable":true}}"#))
        clock.advance(VoiceSettings.defaultIdleTimeout + 1)
        session.tick()
        let resumption = try XCTUnwrap(session.resumption)
        let key = "test-key"
        XCTAssertTrue(resumption.usable(by: .init(endpoint: .aiStudio, apiKey: key, model: "gemini-3.8-live"), at: resumption.endedAt))
        XCTAssertFalse(resumption.usable(by: .init(endpoint: .aiStudio, apiKey: key), at: resumption.endedAt))
    }

    /// On Vertex a resumed connection's handles are dropped, so a session
    /// that itself resumed leaves nothing to resume; a dead handle starts fresh.
    func testVertexResumedSessionLeavesNoHandleAndADeadHandleStartsFresh() async throws {
        let vertex = GeminiLive.Endpoint.vertex(project: "p", location: "us-central1")
        let model = "projects/p/locations/us-central1/publishers/google/models/gemini-3.8-live"
        let first = try await started(endpoint: vertex)
        first.receive(frame(#"{"sessionResumptionUpdate":{"newHandle":"v-0","resumable":true}}"#))
        clock.advance(VoiceSettings.defaultIdleTimeout + 1)
        first.tick()
        let resumption = try XCTUnwrap(first.resumption)

        let second = makeSession(endpoint: vertex)
        await second.start(resuming: resumption)
        XCTAssertEqual(transports[1].messages.first, .setup(model: model, handle: "v-0"))
        transports[1].drop(LiveClose(code: 1008, reason: "Requested entity was not found."))
        try await waitForTransports(3)
        XCTAssertEqual(transports[2].messages.first, .setup(model: model, handle: nil), "A dead handle: fresh")
        second.receive(frame(#"{"setupComplete":{}}"#))
        XCTAssertEqual(second.state, .listening)
        second.receive(frame(#"{"sessionResumptionUpdate":{"newHandle":"v-1","resumable":true}}"#))

        let third = makeSession(endpoint: vertex)
        await third.start(resuming: resumption)
        XCTAssertEqual(transports[3].messages.first, .setup(model: model, handle: "v-0"))
        third.receive(frame(#"{"setupComplete":{}}"#))
        third.receive(frame(#"{"sessionResumptionUpdate":{"newHandle":"v-2","resumable":true}}"#))
        clock.advance(VoiceSettings.defaultIdleTimeout + 1)
        third.tick()
        XCTAssertEqual(third.state, .ended(.idle))
        XCTAssertNil(third.resumption, "A resumed Vertex connection's handle is never used")
    }

    /// The idle clock starts when the session goes quiet: a reply still
    /// playing, or a hand-off still running, never counts toward it.
    func testIdleCountsFromTheEndOfPlaybackAndOfAHandOff() async throws {
        let session = try await started()
        session.receive(audioFrame())
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        audio.isPlaying = true
        clock.advance(25)
        session.tick()
        XCTAssertEqual(session.state, .speaking)
        audio.isPlaying = false
        clock.advance(0.1)
        session.tick()
        XCTAssertEqual(session.state, .listening, "Not closed as the reply ends")
        clock.advance(VoiceSettings.defaultIdleTimeout - 1)
        session.tick()
        XCTAssertEqual(session.state, .listening)

        // A hand-off running longer than the timeout keeps it open.
        navigator.holdsHandOff = true
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_h","name":"hand_off_to_agent","args":{"request":"dark mode"}}]}}"#))
        await settle()
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        clock.advance(30)
        session.tick()
        XCTAssertFalse(session.state.isOver, "A hand-off still running is not idle")
        navigator.releaseHandOff()
        await settle()
        session.stop()
    }

    func testIdleDefaultIsShortAndAnOldSavedDefaultMovesToIt() throws {
        XCTAssertEqual(VoiceSettings().idleTimeout, 20)
        let old = try JSONDecoder().decode(VoiceSettings.self, from: Data(#"{"idleTimeout":60}"#.utf8))
        XCTAssertEqual(old.idleTimeout, 20, "60 was the old default, saved without a revision")
        var chosen = VoiceSettings()
        chosen.idleTimeout = 60
        let saved = try JSONDecoder().decode(VoiceSettings.self, from: JSONEncoder().encode(chosen))
        XCTAssertEqual(saved.idleTimeout, 60, "A 60 picked since then stays")
        let other = try JSONDecoder().decode(VoiceSettings.self, from: Data(#"{"idleTimeout":120}"#.utf8))
        XCTAssertEqual(other.idleTimeout, 120)
    }

    func testEndToolClosesAfterTheGoodbye() async throws {
        let session = try await started()
        session.receive(frame(#"{"serverContent":{"outputTranscription":{"text":"Bye for now."}}}"#))
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_e","name":"end","args":{}}]}}"#))
        await settle()
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        XCTAssertEqual(sent().last, .toolResponse(id: "call_e", name: "end", scheduling: "SILENT"))
        audio.isPlaying = true
        clock.advance(1)
        session.tick()
        XCTAssertFalse(session.state.isOver, "The goodbye is still playing")
        audio.isPlaying = false
        session.tick()
        XCTAssertEqual(session.state, .ended(.model))
    }

    func testMinutesAreCountedPerSessionAndPerDay() async throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "voice-usage-\(UUID().uuidString)"))
        let store = VoiceUsageStore(defaults: defaults)
        var settings = VoiceSettings()
        settings.idleTimeout = 600
        let session = try await started(settings: settings, usage: store)
        for _ in 0..<30 {
            clock.advance(2)
            session.tick()
        }
        session.stop()
        XCTAssertEqual(session.connectedSeconds, 60, accuracy: 0.01)
        XCTAssertEqual(store.minutes(on: clock.now), 1, accuracy: 0.01)
        XCTAssertEqual(store.lastSessionSeconds, 60, accuracy: 0.01)
        store.add(seconds: 30, at: clock.now, sessionTotal: 30)
        XCTAssertEqual(store.seconds(on: clock.now), 90, accuracy: 0.01)
        XCTAssertEqual(store.seconds(on: clock.now.addingTimeInterval(-86_400 * 2)), 0)
    }

    // MARK: Cost guard

    func testTheSessionLimitEndsAfterTheCurrentAnswer() async throws {
        var settings = VoiceSettings()
        settings.idleTimeout = 100_000
        settings.sessionLimitMinutes = 5
        let session = try await started(settings: settings)
        for _ in 0..<149 {
            clock.advance(2)
            session.tick()
        }
        XCTAssertEqual(session.state, .listening, "Just under five minutes")
        session.receive(audioFrame())
        audio.isPlaying = true
        clock.advance(2)
        session.tick()
        XCTAssertEqual(session.limitReached, .sessionLimit)
        XCTAssertFalse(session.state.isOver, "The answer that is playing finishes")
        audio.isPlaying = false
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        clock.advance(1.1)
        session.tick()
        XCTAssertEqual(session.state, .ended(.sessionLimit))
        XCTAssertTrue(transports[0].closed)
    }

    func testTheDailyLimitRefusesANewSessionAndEndsARunningOne() async throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "voice-usage-\(UUID().uuidString)"))
        let store = VoiceUsageStore(defaults: defaults)
        var settings = VoiceSettings()
        settings.idleTimeout = 100_000
        settings.dailyLimitMinutes = 30
        settings.sessionLimitMinutes = 0
        store.add(seconds: 29 * 60, at: clock.now, sessionTotal: 0)
        let session = try await started(settings: settings, usage: store)
        for _ in 0..<35 {
            clock.advance(2)
            session.tick()
        }
        XCTAssertEqual(session.state, .ended(.dailyLimit))

        let next = makeSession(settings: settings, usage: store)
        await next.start()
        XCTAssertEqual(next.state, .ended(.dailyLimit))
        XCTAssertEqual(transports.count, 1, "Nothing connects once today's minutes are used")

        settings.dailyLimitMinutes = 0
        let unlimited = makeSession(settings: settings, usage: store)
        await unlimited.start()
        XCTAssertEqual(unlimited.state, .connecting)
    }

    func testLimitsDecodeAndZeroMeansNone() throws {
        XCTAssertEqual(VoiceSettings().sessionLimitMinutes, 15)
        XCTAssertEqual(VoiceSettings().dailyLimitMinutes, 30)
        XCTAssertEqual(VoiceSettings().voiceName, VoiceCatalog.defaultVoice)
        XCTAssertTrue(VoiceCatalog.voices.contains { $0.name == VoiceCatalog.defaultVoice })
        XCTAssertEqual(Set(VoiceCatalog.voices.map(\.name)).count, VoiceCatalog.voices.count)
        let decoded = try JSONDecoder().decode(VoiceSettings.self, from: Data(#"{"sessionLimitMinutes":0,"dailyLimitMinutes":-4}"#.utf8))
        XCTAssertEqual(decoded.sessionLimitMinutes, 0)
        XCTAssertEqual(decoded.dailyLimitMinutes, 0)
        XCTAssertNil(VoiceSettings.limit(0))
        XCTAssertEqual(VoiceSettings.limit(15), 900)
    }

    // MARK: Typed input

    func testTypedTextGoesAsRealtimeTextAndAReplyIsOwed() async throws {
        let session = try await started()
        session.sendText("  take me to the solution ")
        let last = try XCTUnwrap(transports[0].sent.last)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(last.utf8)) as? [String: Any])
        XCTAssertEqual((object["realtimeInput"] as? [String: Any])?["text"] as? String, "take me to the solution")
        XCTAssertEqual(session.lastUserText, "take me to the solution", "No input transcription comes back for text")
        XCTAssertEqual(session.state, .thinking)
        session.receive(frame(#"{"serverContent":{"outputTranscription":{"text":"Opening it."}}}"#))
        XCTAssertEqual(session.lastModelText, "Opening it.")
        session.sendText("   ")
        XCTAssertEqual(transports[0].sent.last, last, "Blank text is not sent")
    }

    func testATypedScreenReferenceReadsTheFocusedPost() async throws {
        navigator.pageContext = FakeVoiceNavigator.topicPage(post: 3, visible: [3])
        let session = try await started()
        await settle()
        session.sendText("is this post right?")
        await settle()
        XCTAssertTrue(navigator.calls.contains("read 3"), "\(navigator.calls)")
    }

    // MARK: Audio

    func testMuteSendsNothing() async throws {
        let session = try await started()
        session.setMuted(true)
        session.captureGate(open: true)
        session.microphoneFrame(Data(repeating: 1, count: 1280))
        session.captureGate(open: false)
        clock.advance(2)
        session.tick()
        XCTAssertFalse(sent().contains { $0.isAudio || $0 == .audioStreamEnd })

        // Muting mid-utterance ends the turn at once, without noise.
        session.setMuted(false)
        session.captureGate(open: true)
        session.microphoneFrame(Data(repeating: 1, count: 1280))
        session.setMuted(true)
        XCTAssertEqual(sent().suffix(2), [.audio(1280), .audioStreamEnd])
    }

    /// Muted on purpose is not quiet: 20 s don't end it. After a minute only the connection closes, and unmuting goes
    /// on with the same conversation.
    func testMutedForAMinuteItDisconnectsAndUnmutingResumes() async throws {
        let session = try await started()
        session.receive(frame(#"{"sessionResumptionUpdate":{"newHandle":"h-1","resumable":true}}"#))
        session.setMuted(true)
        clock.advance(59)
        session.tick()
        XCTAssertEqual(session.state, .listening)
        XCTAssertFalse(transports[0].closed)
        clock.advance(2)
        session.tick()
        XCTAssertTrue(session.isParked)
        XCTAssertTrue(transports[0].closed)
        let billed = session.connectedSeconds
        clock.advance(300)
        session.tick()
        XCTAssertFalse(session.state.isOver, "Only the person ends it")
        XCTAssertEqual(session.connectedSeconds, billed, "No minutes while disconnected")

        session.setMuted(false)
        try await waitForTransports(2)
        XCTAssertFalse(session.isParked)
        await settle()
        XCTAssertEqual(transports[1].messages.first, .setup(model: "models/gemini-live-1", handle: "h-1"))
        session.receive(frame(#"{"setupComplete":{}}"#))
        XCTAssertEqual(session.state, .listening)
        session.tick()
        XCTAssertEqual(session.state, .listening, "The quiet counts from the unmuting")
    }

    /// Muting stops the microphone, not the work.
    func testMutedTheConnectionStaysWhileTheAgentWorks() async throws {
        let session = try await started()
        navigator.holdsHandOff = true
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_h","name":"hand_off_to_agent","args":{"request":"dark mode"}}]}}"#))
        await settle()
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        session.setMuted(true)
        clock.advance(120)
        session.tick()
        XCTAssertFalse(session.isParked)
        XCTAssertFalse(transports[0].closed)
        navigator.releaseHandOff()
        await settle()
        session.stop()
    }

    /// What is said before the connection is up is sent after the context: the last 3 seconds of it.
    func testSpeechBeforeTheConnectionIsKeptAndSentAfterTheContext() async throws {
        navigator.pageContext = PageContext(url: URL(string: "https://news.example.org/a")!, state: .notForum)
        navigator.explicitPageTitle = "Markets"
        let session = makeSession()
        await session.start()
        session.captureGate(open: true)
        for _ in 0..<100 { session.microphoneFrame(Data(repeating: 1, count: 1280)) }
        XCTAssertFalse(sent().contains(where: \.isAudio))
        session.receive(frame(#"{"setupComplete":{}}"#))
        let messages = sent()
        XCTAssertEqual(messages.filter(\.isAudio).count, 75, "3 s of 40 ms frames")
        let context = try XCTUnwrap(messages.firstIndex { $0.noteText?.contains("Markets") == true })
        XCTAssertLessThan(context, try XCTUnwrap(messages.firstIndex(where: \.isAudio)))
        session.microphoneFrame(Data(repeating: 1, count: 1280))
        XCTAssertEqual(sent().filter(\.isAudio).count, 76, "Sent once, then as it comes")
    }

    func testEarlySpeechIsDroppedWhenMutedOrNotConnected() async throws {
        let session = makeSession()
        await session.start()
        session.captureGate(open: true)
        session.microphoneFrame(Data(repeating: 1, count: 1280))
        session.setMuted(true)
        session.receive(frame(#"{"setupComplete":{}}"#))
        XCTAssertFalse(sent().contains(where: \.isAudio))

        let failing = makeSession()
        await failing.start()
        failing.captureGate(open: true)
        failing.microphoneFrame(Data(repeating: 1, count: 1280))
        failing.stop()
        failing.receive(frame(#"{"setupComplete":{}}"#))
        XCTAssertFalse(sent().contains(where: \.isAudio))
    }

    func testTheLastMinutesAreSaidOnce() async throws {
        var settings = VoiceSettings()
        settings.idleTimeout = 100_000
        settings.sessionLimitMinutes = 5
        let session = try await started(settings: settings)
        for _ in 0..<89 { clock.advance(2); session.tick() }
        XCTAssertNil(session.minutesLeft)
        for _ in 0..<35 { clock.advance(2); session.tick() }
        XCTAssertEqual(session.minutesLeft, 1)
        XCTAssertEqual(sent().compactMap(\.noteText).filter { $0.contains("minutes of voice are left") }.count, 1)
    }

    // MARK: Paused while the user types

    /// The keyboard mutes, and undoes only its own mute.
    func testTypingPausesTheMicrophoneAndTheConversationGoesOnAfterIt() async throws {
        let session = try await started()
        session.captureGate(open: true)
        session.microphoneFrame(Data(repeating: 1, count: 1280))
        session.setPausedForTyping(true)
        XCTAssertEqual(sent().suffix(2), [.audio(1280), .audioStreamEnd])
        XCTAssertTrue(audio.muted, "The capture itself is off")
        XCTAssertTrue(session.isPausedForTyping)
        session.captureGate(open: false)
        session.captureGate(open: true)
        session.microphoneFrame(Data(repeating: 1, count: 1280))
        session.captureGate(open: false)
        XCTAssertEqual(sent().last, .audioStreamEnd, "Nothing is sent while it is paused")
        clock.advance(VoiceSettings.defaultIdleTimeout + 5)
        session.tick()
        XCTAssertEqual(session.state, .listening, "Typing is not silence")

        session.setPausedForTyping(false)
        XCTAssertFalse(audio.muted)
        clock.advance(VoiceSettings.defaultIdleTimeout - 1)
        session.tick()
        XCTAssertEqual(session.state, .listening, "The idle timeout starts again")
        session.captureGate(open: true)
        session.microphoneFrame(Data(repeating: 1, count: 1280))
        XCTAssertEqual(sent().last, .audio(1280))
        XCTAssertEqual(transports.count, 1)

        // Mute stays as the user left it; the microphone button ends the pause.
        session.captureGate(open: false)
        session.setMuted(true)
        session.setPausedForTyping(true)
        session.setPausedForTyping(false)
        XCTAssertTrue(audio.muted)
        session.setMuted(false)
        session.setPausedForTyping(true)
        session.setMuted(false)
        XCTAssertFalse(session.isPausedForTyping)
        XCTAssertFalse(audio.muted)
    }

    func testAPauseOverAMinuteDisconnectsAndTheReturnResumesTheConversation() async throws {
        navigator.pageContext = PageContext(url: URL(string: "https://news.example.org/a")!, state: .notForum)
        navigator.explicitPageTitle = "Markets"
        let session = try await started()
        session.receive(frame(#"{"sessionResumptionUpdate":{"newHandle":"h-1","resumable":true}}"#))
        session.setPausedForTyping(true)
        clock.advance(59)
        session.tick()
        XCTAssertFalse(transports[0].closed)
        clock.advance(1)
        session.tick()
        XCTAssertTrue(transports[0].closed, "A minute without a microphone is not paid for")
        XCTAssertTrue(session.state.isActive, "Voice is still on for the user")
        let connected = session.connectedSeconds
        clock.advance(300)
        session.tick()
        XCTAssertEqual(session.connectedSeconds, connected)
        XCTAssertEqual(transports.count, 1, "It stays closed while the user types")
        // The Agent's answer meanwhile waits.
        session.brief(VoiceBriefing(kind: .handOffAnswer, facts: ["answer": "Two boxes."], scheduling: .whenIdle, spokenText: "Two boxes."))

        session.setPausedForTyping(false)
        try await waitForTransports(2)
        try await waitUntil { !self.sent().isEmpty }
        XCTAssertEqual(sent().first, .setup(model: "models/gemini-live-1", handle: "h-1"))
        session.receive(frame(#"{"setupComplete":{}}"#))
        XCTAssertEqual(briefing(kinds: ["agent answer"])?["answer"] as? String, "Two boxes.")
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        session.captureGate(open: true)
        session.microphoneFrame(Data(repeating: 1, count: 1280))
        XCTAssertEqual(sent().last, .audio(1280))
    }

    // MARK: Correcting what was heard

    /// "Order the toffee", handed off to a real Agent session, then corrected to coffee.
    private func correctedHandOff(
        _ client: RecordedModelClient, to meant: String = "Order the coffee", secrets: [String] = [], correctWhen ready: @escaping (BrowserAgentSession) -> Bool
    ) async throws -> (agent: BrowserAgentSession, session: VoiceSession) {
        let agent = Self.agentSession(client: client)
        let handOff = AgentHandOff(agent: agent)
        handOff.secrets = { secrets }
        navigator.agentHandOff = handOff
        let session = try await started()
        session.tools.progressInterval = .seconds(60)
        session.onTranscript = { role, text, date in agent.appendVoiceTurn(role, text: text, at: date) }
        session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"Order the toffee"}}}"#))
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"h","name":"hand_off_to_agent","args":{"request":"Order the toffee"}}]}}"#))
        await settle()
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        try await waitUntil { ready(agent) }
        clock.advance(2)
        let id = try XCTUnwrap(agent.spokenMessageID)
        XCTAssertTrue(handOff.correctSpoken(id, to: meant, in: agent, live: session))
        return (agent, session)
    }

    func testACorrectedSentenceStopsTheOldRequestAndNeverRunsItAgain() async throws {
        let client = RecordedModelClient([
            .success(AgentModelTurnResponse(text: "never")), .success(AgentModelTurnResponse(text: "Coffee is on its way."))
        ])
        client.onRequest = { turn in if turn == 1 { try await Task.sleep(for: .seconds(600)) } } // Until the correction stops it.
        let (agent, session) = try await correctedHandOff(client) { _ in client.recordedRequests.count == 1 }
        try await waitUntil(timeout: 15) { self.briefing(kinds: ["agent answer"]) != nil }

        XCTAssertEqual(agent.runs.map(\.prompt), ["Order the toffee", "Order the coffee"])
        XCTAssertEqual(agent.runs[0].state, .stopped(step: 0))
        XCTAssertEqual(client.recordedRequests.count, 2)
        guard case .user(let turn)? = client.recordedRequests.last?.messages.last else { return XCTFail("no user turn") }
        XCTAssertTrue(turn.contains("The app had heard: \"Order the toffee\". They meant: \"Order the coffee\"."), turn)
        XCTAssertTrue(turn.contains("do not do, repeat or finish it"), turn)
        XCTAssertFalse(turn.contains("Also do it"), "The old request must not go along: \(turn)")
        XCTAssertTrue(turn.hasSuffix("The user's message:\nOrder the coffee"), turn)

        let message = try XCTUnwrap(agent.voiceTurns.first)
        XCTAssertEqual([message.text, message.originalText], ["Order the coffee", "Order the toffee"])
        // Voice learns of it without a reply, and briefs the new answer.
        let briefed = briefing(kinds: ["agent answer"])
        XCTAssertEqual(briefed?["request"] as? String, "Order the coffee")
        XCTAssertEqual(briefed?["answer"] as? String, "Coffee is on its way.")
        let note = try XCTUnwrap(sent().compactMap(\.noteText).last { $0.contains("corrected") })
        XCTAssertTrue(note.contains("They meant: \"Order the coffee\""), note)
        XCTAssertTrue(note.contains("don't hand it off again"), note)
        XCTAssertFalse(sent().contains { $0.turnText != nil }, "Voice is not asked to act")
        XCTAssertEqual(session.lastUserText, "Order the coffee")
    }

    /// "Never mind" after a correction: the user hears of the misheard request's steps too.
    func testACancelAfterACorrectionReportsWhatTheMisheardRequestDid() async throws {
        let client = RecordedModelClient([
            .success(AgentModelTurnResponse(text: "", toolCalls: [AgentModelToolCall(id: "a", name: "read_page", arguments: ["mode": "text"])])),
            .success(AgentModelTurnResponse(text: "never")), .success(AgentModelTurnResponse(text: "never"))
        ])
        client.onRequest = { turn in if turn > 1 { try await Task.sleep(for: .seconds(600)) } } // Until they are stopped.
        let (agent, session) = try await correctedHandOff(client) { _ in client.recordedRequests.count == 2 }
        try await waitUntil { client.recordedRequests.count == 3 }
        let report = try XCTUnwrap(navigator.agentHandOff?.cancel())
        XCTAssertTrue(report.hasPrefix("Request: Order the toffee / Order the coffee\n"), report)
        XCTAssertTrue(report.contains("- read_page"), report)
        XCTAssertFalse(agent.isRunning)
        XCTAssertTrue(session.state.isActive)
    }

    /// The page promises it: a password typed into a correction goes to the Agent, not to voice, on no way there.
    func testAPasswordInACorrectionStaysWithTheAgent() async throws {
        let client = RecordedModelClient([
            .success(AgentModelTurnResponse(text: "never")), .success(AgentModelTurnResponse(text: "Signed in.")),
            .success(AgentModelTurnResponse(text: "never")), .success(AgentModelTurnResponse(text: "never"))
        ])
        client.onRequest = { turn in if turn != 2 { try await Task.sleep(for: .seconds(600)) } } // Until they are stopped.
        let meant = "Sign in to the shop. My password is Tr0ub4dor. The saved one is plum-rain-key."
        let (agent, session) = try await correctedHandOff(client, to: meant, secrets: ["plum-rain-key"]) { _ in
            client.recordedRequests.count == 1
        }
        try await waitUntil(timeout: 15) { self.briefing(kinds: ["agent answer"]) != nil }
        guard case .user(let turn)? = client.recordedRequests.last?.messages.last else { return XCTFail("no user turn") }
        XCTAssertTrue(turn.hasSuffix(meant), "The Agent needs it: \(turn)")

        // Edited again: the words before this edit were typed too.
        let handOff = try XCTUnwrap(navigator.agentHandOff)
        let id = try XCTUnwrap(agent.spokenMessageID)
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#)) // Quiet, so the note goes at once.
        XCTAssertTrue(handOff.correctSpoken(id, to: "Sign in as a guest.", in: agent, live: session))
        try await waitUntil { client.recordedRequests.count == 3 }
        XCTAssertTrue(transports.flatMap(\.sent).contains { $0.contains("They meant: \\\"Sign in as a guest.") }, "Voice learns of the second edit")

        // Handed to it, not yet done, and withdrawn: the report names the request.
        XCTAssertNil(handOff.start(meant))
        let report = try XCTUnwrap(handOff.cancel())
        for secret in ["Tr0ub4dor", "plum-rain-key"] {
            XCTAssertEqual(transports.flatMap(\.sent).filter { $0.contains(secret) }, [])
            XCTAssertFalse(report.contains(secret), report)
        }
        XCTAssertTrue(transports.flatMap(\.sent).contains { $0.contains("They meant: \\\"Sign in to the shop.") }, "The rest is told")
        XCTAssertFalse(agent.isRunning)
        XCTAssertTrue(session.state.isActive)
    }

    /// The Agent was done: what it did cannot be taken back by the app, so the next run must say what stands.
    func testACorrectionAfterTheAnswerSaysWhatCannotBeUndone() async throws {
        let client = RecordedModelClient([
            .success(AgentModelTurnResponse(text: "Ordered the toffee.")), .success(AgentModelTurnResponse(text: "The toffee stays ordered; I added coffee."))
        ])
        let (agent, _) = try await correctedHandOff(client) { !$0.isRunning && $0.runs.last?.assistantText.isEmpty == false }
        try await waitUntil(timeout: 15) { !agent.isRunning && client.recordedRequests.count == 2 }
        XCTAssertEqual(agent.runs.map(\.prompt), ["Order the toffee", "Order the coffee"])
        guard let messages = client.recordedRequests.last?.messages, case .user(let turn)? = messages.last else { return XCTFail("no user turn") }
        XCTAssertTrue(messages.contains(.assistant(text: "Ordered the toffee.", toolCalls: [])), "It sees what was done")
        XCTAssertTrue(turn.contains("If it can't be undone (something sent, posted, bought or deleted), say so plainly"), turn)
        XCTAssertTrue(turn.contains("never say or suggest that it was undone or didn't happen"), turn)
    }

    /// Voice had answered by itself: it acts on the new words, over a new connection too.
    func testACorrectionVoiceHandledItselfAsksVoiceToActAgain() async throws {
        let client = RecordedModelClient([])
        let agent = Self.agentSession(client: client)
        let handOff = AgentHandOff(agent: agent)
        navigator.agentHandOff = handOff
        let session = try await started()
        session.onTranscript = { role, text, date in agent.appendVoiceTurn(role, text: text, at: date) }
        func hear(_ words: String) {
            session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"\#(words)"}}}"#))
            session.receive(frame(#"{"serverContent":{"outputTranscription":{"text":"Sure."}}}"#))
            session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        }
        hear("Go to the next toast")
        clock.advance(2)
        let id = try XCTUnwrap(agent.spokenMessageID)
        XCTAssertFalse(handOff.correctSpoken(id, to: " Go to the next toast ", in: agent, live: session), "Unchanged")
        XCTAssertTrue(handOff.correctSpoken(id, to: "Go to the next post", in: agent, live: session))
        let turn = try XCTUnwrap(sent().compactMap(\.turnText).last, "Voice must be asked to act")
        XCTAssertTrue(turn.contains("You heard: \"Go to the next toast\". They meant: \"Go to the next post\""), turn)
        XCTAssertTrue(turn.contains("Act on the corrected sentence now"), turn)
        XCTAssertEqual(session.state, .thinking)
        XCTAssertTrue(agent.runs.isEmpty)

        // The edit took longer than the pause keeps the connection.
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        hear("And the first toast")
        session.setPausedForTyping(true)
        clock.advance(61)
        session.tick()
        XCTAssertTrue(transports[0].closed)
        let second = try XCTUnwrap(agent.spokenMessageID)
        XCTAssertTrue(handOff.correctSpoken(second, to: "And the first post", in: agent, live: session))
        try await waitForTransports(2)
        session.receive(frame(#"{"setupComplete":{}}"#))
        XCTAssertEqual(sent().compactMap(\.turnText).count, 1)
        XCTAssertTrue(sent().compactMap(\.turnText).last?.contains("And the first post") == true)
        XCTAssertTrue(session.isMuted, "Still typing: it answers without listening")
    }

    /// The consent page names corrections, not text added to a request: that goes to the Agent alone.
    func testTextAddedToAHandOffNeverReachesVoice() async throws {
        let client = RecordedModelClient([
            .success(AgentModelTurnResponse(text: "", toolCalls: [AgentModelToolCall(id: "a", name: "read_page", arguments: ["mode": "text"])])),
            .success(AgentModelTurnResponse(text: "", toolCalls: [AgentModelToolCall(id: "b", name: "read_page", arguments: ["mode": "text"])])),
            .success(AgentModelTurnResponse(text: "Room 12 is free."))
        ])
        let agent = Self.agentSession(client: client)
        let handOff = AgentHandOff(agent: agent)
        navigator.agentHandOff = handOff
        let session = try await started()
        session.tools.progressInterval = .milliseconds(10)
        client.onRequest = { @MainActor [weak agent] turn in
            if turn == 2 {
                _ = agent?.add("under 80 euros")
                try await self.waitUntil { self.briefing(kinds: ["agent progress"]) != nil }
            } else if turn == 3 { // The run has it now.
                XCTAssertFalse(try XCTUnwrap(handOff.progress).contains("under 80 euros"))
            }
        }
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"h","name":"hand_off_to_agent","args":{"request":"Find a room"}}]}}"#))
        try await waitUntil(timeout: 15) { self.briefing(kinds: ["agent answer"]) != nil }
        guard case .user(let added)? = client.recordedRequests.last?.messages.last else { return XCTFail("no added text") }
        XCTAssertTrue(added.contains("under 80 euros"), "The Agent has it: \(added)")
        XCTAssertEqual(transports.flatMap(\.sent).filter { $0.contains("under 80 euros") }, [])
        XCTAssertTrue(session.state.isActive)
    }

    /// Only the sentence just spoken, and only until something is typed after it.
    func testOnlyTheLastSpokenSentenceCanBeCorrected() async throws {
        let agent = Self.agentSession(client: RecordedModelClient([.success(AgentModelTurnResponse(text: "Hi."))]))
        agent.appendVoiceTurn(.voiceUser, text: "One")
        let first = try XCTUnwrap(agent.spokenMessageID)
        agent.appendVoiceTurn(.voiceUser, text: "Two")
        XCTAssertNil(agent.correctSpoken(first, to: "Won"))
        let second = try XCTUnwrap(agent.spokenMessageID)
        await agent.sendAndWait("Typed")
        XCTAssertNil(agent.spokenMessageID)
        XCTAssertNil(agent.correctSpoken(second, to: "Too"))
        XCTAssertEqual(agent.voiceTurns.map(\.text), ["One", "Two"])
    }

    func testComfortNoiseAtRealTimePaceThenStreamEnd() async throws {
        let session = try await started()
        session.captureGate(open: true)
        session.microphoneFrame(Data(repeating: 1, count: 1280))
        session.captureGate(open: false)
        clock.advance(0.5)
        session.tick()
        let halfway = sent().filter(\.isAudio).count
        XCTAssertEqual(halfway, 1 + 13, "About half a second of 40 ms frames")
        XCTAssertNotEqual(sent().last, .audioStreamEnd)
        clock.advance(0.6)
        session.tick()
        XCTAssertEqual(sent().filter(\.isAudio).count, 1 + 25)
        XCTAssertEqual(sent().last, .audioStreamEnd)
        let noise = ComfortNoise.frame(seed: &seed)
        XCTAssertEqual(noise.count, 1280)
        let samples = noise.withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }
        XCTAssertTrue(samples.allSatisfy { abs($0) <= 8 })
        XCTAssertTrue(samples.contains { $0 != 0 }, "Never zeros")
    }

    func testModelAudioPlaysAndInterruptionFlushes() async throws {
        let session = try await started()
        session.receive(audioFrame())
        XCTAssertEqual(audio.played.count, 1)
        XCTAssertEqual(session.state, .speaking)
        session.receive(frame(#"{"serverContent":{"interrupted":true}}"#))
        XCTAssertEqual(audio.flushes, 1)
        session.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))
        XCTAssertEqual(session.state, .listening)
    }

    // MARK: Talking over a reading

    func testAnInterruptionPausesTheReading() async throws {
        let session = try await started()
        session.receive(frame(#"{"serverContent":{"interrupted":true}}"#))
        XCTAssertEqual(navigator.readAloudPauses, 1)
    }

    func testTheUsersWordsPauseTheReadingButAnEmptyTranscriptionDoesNot() async throws {
        let session = try await started()
        session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":" "}}}"#))
        XCTAssertEqual(navigator.readAloudPauses, 0)
        session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"wait"}}}"#))
        XCTAssertEqual(navigator.readAloudPauses, 1)
    }

    func testTheLastWordsOfTheRequestDoNotPauseTheReadingTheyStarted() async throws {
        let session = makeSession()
        session.tools.registryBuilder = { _ in
            ToolRegistry(tools: [AgentTool(
                definition: AgentToolDefinition(name: "read_aloud", description: "", parameters: [
                    ToolParameterSchema(name: "text", type: .string, description: "", minLength: 1)
                ]),
                summarizeArguments: { _ in "" },
                execute: { _ in ToolExecutionOutput(content: "ok") },
                surfaces: [.voice],
                spokenResult: { _, _ in ["status": "started"] }
            )])
        }
        await session.start()
        session.receive(frame(#"{"setupComplete":{}}"#))
        session.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"call_a","name":"read_aloud","args":{"text":"Story"}}]}}"#))
        try await waitUntil(for: "the reading to start") { session.debugToolEvents.last?.status == "started" }
        let words = frame(#"{"serverContent":{"inputTranscription":{"text":" to me"}}}"#)
        clock.advance(1.4)
        session.receive(words)
        XCTAssertEqual(navigator.readAloudPauses, 0)
        clock.advance(0.2)
        session.receive(words)
        XCTAssertEqual(navigator.readAloudPauses, 1)
    }

    // MARK: Voice anywhere (fixed tool set and settled page notes)

    func testSettledPagesSendOneNoteWithTitleAndHostAndNeverPathOrQuery() async throws {
        // Loading and `.maybe` states send nothing before the page settles.
        navigator.pageContext = PageContext(url: URL(string: "https://news.example.org/private/99?token=s3cr3t")!, state: .loading)
        navigator.explicitPageTitle = "Quarterly Outlook at WTO"
        let session = try await started()
        await settle()
        XCTAssertTrue(sent().compactMap(\.noteText).isEmpty)

        navigator.pageContext.state = .maybe
        session.pageChanged(navigator.pageContext)
        await settle()
        XCTAssertTrue(sent().compactMap(\.noteText).isEmpty)

        // Settled ordinary page: title + host only, never scheme, path, query or fragment.
        let ordinaryURL = URL(string: "https://news.example.org/private/room/99?token=s3cr3t&session=abc#section-2")!
        navigator.pageContext = PageContext(url: ordinaryURL, state: .notForum)
        session.pageChanged(navigator.pageContext)
        await settle()
        let notes1 = sent().compactMap(\.noteText)
        XCTAssertEqual(notes1, [
            "[Screen: the user is on \"Quarterly Outlook at WTO\" at news.example.org, an ordinary web page.]"
        ])
        for forbidden in ["https://", "private", "room", "99", "token", "s3cr3t", "session", "section-2"] {
            XCTAssertFalse(notes1[0].contains(forbidden), "Leaked \(forbidden) in \(notes1[0])")
        }

        // Transcription vocabulary takes words from the ordinary page's title.
        let vocab = VoiceSession.vocabulary(page: navigator.pageContext, title: navigator.pageTitle)
        XCTAssertTrue(vocab.contains("Quarterly Outlook at WTO"))
        XCTAssertTrue(vocab.contains("Quarterly"))
        XCTAssertTrue(vocab.contains("Outlook"))

        let keyed = VoiceSession.vocabulary(page: navigator.pageContext, title: "Settings for sk-live-Abcd1234 Keys", secrets: ["sk-live-Abcd1234"])
        XCTAssertFalse(keyed.contains { $0.contains("Abcd") || $0.contains("REDACTED") }, "\(keyed)")
        XCTAssertTrue(keyed.contains("Settings"))

        // Same settled document (including a fragment jump): no duplicate note.
        navigator.pageContext.url = URL(string: "https://news.example.org/private/room/99?token=s3cr3t&session=abc#other")!
        session.pageChanged(navigator.pageContext)
        await settle()
        XCTAssertEqual(sent().compactMap(\.noteText).count, 1)

        // A reconnect on an ordinary page re-sends that settled note once.
        session.receive(frame(#"{"sessionResumptionUpdate":{"newHandle":"h-ord","resumable":true}}"#))
        session.receive(frame(#"{"goAway":{"timeLeft":"50s"}}"#))
        session.tick()
        try await waitForTransports(2)
        session.receive(frame(#"{"setupComplete":{}}"#))
        await settle()
        XCTAssertEqual(transports[1].messages.compactMap(\.noteText), notes1)

        // Settled forum page: forum name + kind, title + host, and no path or query.
        let forumURL = URL(string: "https://forum.example.org/u/alice/messages?api_key=topsecret#inbox")!
        navigator.voiceSite = VoiceSite(platformName: "Discourse")
        navigator.explicitPageTitle = "Latest Discussions"
        navigator.pageContext = PageContext(
            url: forumURL, site: .discourse, siteURL: "https://forum.example.org", forumName: "Example", state: .forumHome
        )
        session.pageChanged(navigator.pageContext)
        await settle()
        let forumNote = try XCTUnwrap(sent().compactMap(\.noteText).last)
        XCTAssertTrue(forumNote.hasPrefix("[Screen: the user is on the forum Example (Discourse), \"Latest Discussions\" at forum.example.org.]"), forumNote)
        for forbidden in ["https://", "alice", "messages", "api_key", "topsecret", "inbox"] {
            XCTAssertFalse(forumNote.contains(forbidden), "Leaked \(forbidden) in \(forumNote)")
        }

        // Another settled ordinary page on the earlier host sends one new note.
        navigator.voiceSite = SiteRegistry.standard.voiceFallback
        navigator.explicitPageTitle = "Second Story"
        navigator.pageContext = PageContext(url: URL(string: "https://news.example.org/another/path?k=v")!, state: .notForum)
        session.pageChanged(navigator.pageContext)
        await settle()
        XCTAssertEqual(
            sent().compactMap(\.noteText).last,
            "[Screen: the user is on \"Second Story\" at news.example.org, an ordinary web page.]"
        )
    }

    func testSessionMovesBetweenOrdinaryPageAndForumWithoutReconnecting() async throws {
        let app = makeStubbedApp()
        app.recordVisit(siteURL: "https://forum.example", kind: .discourse, name: "Example", iconURL: nil)

        let ordinaryURL = URL(string: "https://bbc.example/news/story-1?token=priv#top")!
        // The load's own probe answers after the title is set, late on a busy machine, and would then replace
        // the forum page this test sets below. This callback follows the answer.
        var probed = false
        let finished = app.browser.onDidFinishPageLoad
        app.browser.onDidFinishPageLoad = { finished?(); probed = true }
        app.browser.webView.loadHTMLString(
            "<html><head><title>Tariff Talks</title></head><body><h1>Tariff Talks</h1><p>Markets held steady today.</p></body></html>",
            baseURL: ordinaryURL
        )
        // A hosted CI runner has taken more than 20 seconds to load it.
        try await waitUntil(timeout: 60, for: "the ordinary page to load") { probed && app.browser.webView.title == "Tariff Talks" }
        let ordinaryPage = PageContext(url: ordinaryURL, state: .notForum)
        let forumPage = PageContext(
            url: URL(string: "https://forum.example/latest")!, site: .discourse,
            siteURL: "https://forum.example", forumName: "Example", state: .forumHome
        )
        var appTransports: [FakeLiveTransport] = []
        func startAppSession(on page: PageContext) async throws -> VoiceSession {
            app.browser.setPageContext(page)
            appTransports = []
            let s = try app.makeVoiceSession(audio: FakeVoiceAudio(), transport: {
                let t = FakeLiveTransport(); appTransports.append(t); return t
            }).get()
            await s.start()
            s.receive(frame(#"{"setupComplete":{}}"#))
            await settle()
            return s
        }

        // A tool runs on its own task: end turns until its answer is on the wire.
        func waitForToolResponses(_ count: Int, in session: VoiceSession) async throws {
            try await waitUntil(timeout: 20, for: "\(count) tool responses") {
                session.receive(self.frame(#"{"serverContent":{"turnComplete":true}}"#))
                return appTransports[0].sent.filter { $0.contains("toolResponse") }.count >= count
            }
        }

        // 1. Start on an ordinary page, then move to a forum: the same tool answers for the page as it is.
        let session1 = try await startAppSession(on: ordinaryPage)
        XCTAssertEqual(appTransports[0].messages.compactMap(\.noteText), [
            "[Screen: the user is on \"Tariff Talks\" at bbc.example, an ordinary web page.]"
        ])
        session1.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"c1","name":"browse_move","args":{"action":"next"}}]}}"#))
        try await waitForToolResponses(1, in: session1)
        XCTAssertEqual(try decodeLastResponse(in: appTransports[0])["shown"] as? String, VoiceToolBridge.notForumMessage)
        session1.receive(frame(#"{"serverContent":{"turnComplete":true}}"#))

        app.browser.setPageContext(forumPage)
        session1.pageChanged(forumPage)
        await settle()
        XCTAssertEqual(appTransports.count, 1, "No reconnect when switching page kinds")
        XCTAssertTrue(appTransports[0].messages.compactMap(\.noteText).last?.contains("is on the forum Example (Discourse)") == true,
                      "\(appTransports[0].messages.compactMap(\.noteText))")

        session1.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"c2","name":"browse_move","args":{"action":"next"}}]}}"#))
        try await waitForToolResponses(2, in: session1)
        XCTAssertEqual(try decodeLastResponse(in: appTransports[0])["status"] as? String, "emptyList", "A forum, with no cards yet")
        session1.stop()
        app.voiceSessionEnded()

        // 2. Start on a forum, then move to an ordinary page.
        let session2 = try await startAppSession(on: forumPage)
        app.browser.setPageContext(ordinaryPage)
        session2.pageChanged(ordinaryPage)
        await settle()
        XCTAssertEqual(appTransports.count, 1, "No reconnect when moving from forum to ordinary page")
        XCTAssertTrue(appTransports[0].messages.compactMap(\.noteText).last?.contains("an ordinary web page.") == true,
                      "\(appTransports[0].messages.compactMap(\.noteText))")

        session2.receive(frame(#"{"toolCall":{"functionCalls":[{"id":"c4","name":"browse_move","args":{"action":"next"}}]}}"#))
        try await waitForToolResponses(1, in: session2)
        XCTAssertEqual(try decodeLastResponse(in: appTransports[0])["shown"] as? String, VoiceToolBridge.notForumMessage)
        session2.stop()
        app.voiceSessionEnded()
    }

    /// Opt-in live Gemini Live routing check (voice-review.md §6 "For task 2"):
    /// tries VERTEX_API_KEY first when set, falls back to GEMINI_LIVE_KEY.
    func testLiveGeminiAnywhereRoutingOnForumAndOrdinaryPage() async throws {
        let env = ProcessInfo.processInfo.environment
        let vertexKey = (env["VERTEX_API_KEY"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let studioKey = (env["GEMINI_LIVE_KEY"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !vertexKey.isEmpty || !studioKey.isEmpty else {
            throw XCTSkip("Neither VERTEX_API_KEY nor GEMINI_LIVE_KEY is set for the test runner.")
        }

        var chosenEndpoint: GeminiLive.Endpoint?
        var chosenKey = ""
        var endpointNote = ""
        if !vertexKey.isEmpty {
            let project = GeminiLive.Endpoint.vertexProject(fromBaseURL: env["VERTEX_BASE_URL"] ?? "")
                ?? (env["VERTEX_PROJECT"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let candidate = GeminiLive.Endpoint.vertex(project: project, location: GeminiLive.Endpoint.vertexLocation)
            let probe = VoiceSession(configuration: .init(endpoint: candidate, apiKey: vertexKey), audio: FakeVoiceAudio(), navigator: nil, usage: nil, runsLoop: false)
            await probe.start()
            let deadline = Date().addingTimeInterval(10)
            while Date() < deadline, probe.state == .connecting { try await Task.sleep(for: .milliseconds(50)) }
            if probe.state == .listening {
                chosenEndpoint = candidate
                chosenKey = vertexKey
                endpointNote = project.isEmpty ? "vertex express (us-central1)" : "vertex (\(project))"
            } else {
                endpointNote = "vertex failed (\(probe.state)); "
            }
            probe.stop()
        }
        if chosenEndpoint == nil {
            guard !studioKey.isEmpty else { throw XCTSkip("Vertex Live could not connect (\(endpointNote)) and GEMINI_LIVE_KEY is not set.") }
            chosenEndpoint = .aiStudio; chosenKey = studioKey; endpointNote += "aiStudio (GEMINI_LIVE_KEY)"
        }
        let endpoint = try XCTUnwrap(chosenEndpoint)
        print("[LIVE-VOICE] model=\(endpoint.defaultModel) endpoint=\(endpointNote)")

        let app = makeStubbedApp()
        app.recordVisit(siteURL: "https://forum.example", kind: .discourse, name: "Home Lab Talk", iconURL: nil)
        var settings = VoiceSettings()
        settings.answerLength = .short

        // An ordinary page: scrolling and reading aloud are voice's own, everything else goes to the Agent.
        let fake = FakeVoiceNavigator()
        fake.pageContext = PageContext(url: URL(string: "https://heraldexample.com/2026/11/tariffs?token=secret")!, state: .notForum)
        fake.explicitPageTitle = "Markets steady as tariff talks resume"
        fake.readableText = "Markets steady as tariff talks resume\n\nNegotiators met in Geneva on Thursday and agreed to pause new port levies for ninety days while technical teams review customs rules."
        var navReplies: [String] = []
        let navSession = VoiceSession(
            configuration: .init(endpoint: endpoint, apiKey: chosenKey, settings: settings),
            audio: FakeVoiceAudio(), navigator: fake, usage: nil, runsLoop: false
        )
        navSession.tools.registryBuilder = { browse in app.voiceToolRegistry(browse: browse) }
        navSession.onTranscript = { role, text, _ in if role == .voiceReply { navReplies.append(text) } }
        await navSession.start()
        try await waitUntil(timeout: 12) { navSession.state == .listening }
        try await Task.sleep(for: .milliseconds(250))

        navSession.sendText("Open bbc.com.")
        try await waitUntil(timeout: 20) { navSession.tick(); return !navReplies.isEmpty && navSession.state == .listening }
        print("[LIVE-VOICE] ordinary open calls=\(fake.calls) reply=\(navReplies.last ?? "")")
        func handOffs() -> [String] { fake.calls.filter { $0.hasPrefix("hand off ") } }
        XCTAssertEqual(handOffs().count, 1, "Expected a hand-off for 'Open bbc.com.', got \(fake.calls)")

        let beforeScroll = navReplies.count
        navSession.sendText("Scroll down.")
        try await waitUntil(timeout: 20) { navSession.tick(); return navReplies.count > beforeScroll && navSession.state == .listening }
        print("[LIVE-VOICE] ordinary scroll_down calls=\(fake.calls) reply=\(navReplies.last ?? "")")
        XCTAssertTrue(fake.calls.contains("scroll down"), "Expected browse_move down for 'Scroll down.', got \(fake.calls)")

        for request in ["Open the third link.", "Open the one about tariffs.", "Summarize this."] {
            let before = navReplies.count, handedOff = handOffs().count
            navSession.sendText(request)
            try await waitUntil(timeout: 20) { navSession.tick(); return navReplies.count > before && navSession.state == .listening }
            print("[LIVE-VOICE] ordinary \(request) calls=\(fake.calls) reply=\(navReplies.last ?? "")")
            XCTAssertEqual(handOffs().count, handedOff + 1, "Expected a hand-off for '\(request)', got \(fake.calls)")
        }

        let beforeListen = navReplies.count
        navSession.sendText("Read it to me.")
        try await waitUntil(timeout: 20) { navSession.tick(); return navReplies.count > beforeListen && navSession.state == .listening }
        let readsAfterListen = fake.calls.filter { $0 == "pageReadableText" }.count
        print("[LIVE-VOICE] ordinary read_aloud pageReadableText=\(readsAfterListen) reply=\(navReplies.last ?? "")")
        XCTAssertGreaterThan(readsAfterListen, 0, "Expected read_aloud({}) to read pageReadableText, got \(fake.calls)")
        XCTAssertEqual(app.podcast.player.playlist?.title, "Markets steady as tariff talks resume")
        navSession.stop()
        app.podcast.cancelReadAloud()
    }

    func testPendingPageNoteFlushesBeforeImmediateNextUserSpeech() async throws {
        navigator.pageContext = PageContext(url: URL(string: "https://www.bbc.com/news")!, state: .notForum)
        navigator.explicitPageTitle = "BBC News"
        let session = try await started()
        await settle()
        XCTAssertEqual(sent().compactMap(\.noteText).count, 1)

        // User says "go back", server transcribes and finishes its turn, leaving
        // `lastUserSpeechAt` < 1s ago so `isQuiet` has not opened yet.
        session.captureGate(open: true)
        session.microphoneFrame(Data(repeating: 1, count: 1280))
        session.receive(frame(#"{"serverContent":{"inputTranscription":{"text":"go back"}}}"#))
        session.captureGate(open: false)
        clock.advance(0.45)
        session.tick()
        session.receive(frame(#"{"serverContent":{"outputTranscription":{"text":"Went back."},"turnComplete":true}}"#))
        XCTAssertEqual(session.state, .listening)

        // The browser finishes settling back onto the forum within that 1s window.
        navigator.voiceSite = VoiceSite(platformName: "Discourse")
        navigator.explicitPageTitle = "Discourse Meta"
        navigator.pageContext = PageContext(
            url: URL(string: "https://meta.discourse.org/latest")!,
            site: .discourse,
            siteURL: "https://meta.discourse.org",
            forumName: "Discourse Meta",
            state: .forumHome
        )
        session.pageChanged(navigator.pageContext)
        XCTAssertEqual(sent().compactMap(\.noteText).count, 1, "Held while within 1s of prior speech")

        // User immediately starts speaking ("Search for plugins."): the queued
        // forum `[Screen: …]` note must go out before the new audio frames.
        let countBeforeGate = sent().count
        session.captureGate(open: true)
        session.microphoneFrame(Data(repeating: 2, count: 1280))
        let tail = Array(sent().dropFirst(countBeforeGate))
        XCTAssertEqual(tail.count, 2, "Expected note then audio, got \(tail)")
        XCTAssertTrue(tail[0].noteText?.contains("is on the forum Discourse Meta (Discourse)") == true, "Got \(tail)")
        XCTAssertEqual(tail[1], .audio(1280))
    }

    private func makeStubbedApp() -> AppModel {
        PostLevelURLStub.requests = []
        PostLevelURLStub.cookies = []
        PostLevelURLStub.handler = { request in
            PostLevelURLStub.requests.append(request.url!)
            return (200, DiscourseFixtures.search)
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [PostLevelURLStub.self]
        let urlSession = URLSession(configuration: configuration)
        let ai = StateAIStub()
        ai.gated = false
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("VoiceSessionTests-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        let browser = ForumBrowserModel(
            contentRules: ContentRuleLibrary(store: nil, directory: nil),
            websiteDataStore: Self.sharedDataStore
        )
        let app = AppModel(
            store: PersistentStore(
                fileURL: tempDir.appendingPathComponent("state.json"),
                keys: InMemoryProviderKeyStore()
            ),
            forumService: ForumService(session: urlSession, pacer: ForumRequestPacer(clock: InstantPacingClock())),
            aiService: ai,
            browser: browser,
            websiteDataStore: Self.sharedDataStore,
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            podcastDirectory: tempDir.appendingPathComponent("Podcasts", isDirectory: true),
            workspaceDirectory: tempDir.appendingPathComponent("Workspace", isDirectory: true),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor()
        )
        app.usesDirectForumRequests = true
        app.allowAllAIProviders()
        app.settings.assistantModel = ModelSelection(provider: .ollama, model: "summary-model")
        var ollama = app.settings.configuration(for: .ollama); ollama.model = "summary-model"
        app.setConfiguration(ollama, for: .ollama)
        app.settings.podcast.engine = .onDevice
        app.podcast.makeEngine = { _, _, _ in InstantSpeechStub() }
        app.settings.voiceEnabled = true
        var gemini = app.settings.configuration(for: .gemini)
        gemini.apiKey = "test-key"
        app.settings.setConfiguration(gemini, for: .gemini)
        app.browser.onPageContextChanged = nil

        // Host the WKWebView in a visible window so WebKit does not treat its
        // WebContent process as background/freezable on headless CI runners.
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map(UIWindow.init(windowScene:))
            ?? UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        let hostVC = UIViewController()
        hostVC.view.frame = window.bounds
        app.browser.webView.frame = window.bounds
        hostVC.view.addSubview(app.browser.webView)
        window.rootViewController = hostVC
        window.isHidden = false
        window.layoutIfNeeded()

        addTeardownBlock { @MainActor in
            PostLevelURLStub.handler = nil
            app.browser.stopLoading()
            app.browser.detachCallbacks()
            app.browser.existingWebView?.removeFromSuperview()
            app.podcast.cancelReadAloud()
            app.podcast.cancelReadAloud()
            window.isHidden = true
            window.rootViewController = nil
            window.windowScene = nil
            urlSession.invalidateAndCancel()
            try? FileManager.default.removeItem(at: tempDir)
        }
        return app
    }

    // MARK: Helpers

    private var seed: UInt64 = 42

    /// An idle timeout past the hour-long tests.
    private var longIdle: VoiceSettings {
        var settings = VoiceSettings()
        settings.idleTimeout = 100_000
        settings.sessionLimitMinutes = 0
        settings.dailyLimitMinutes = 0
        return settings
    }

    private func makeSession(
        endpoint: GeminiLive.Endpoint = .aiStudio,
        key: String = "test-key",
        model: String? = nil,
        settings: VoiceSettings = VoiceSettings(),
        usage: VoiceUsageStore? = nil
    ) -> VoiceSession {
        let session = VoiceSession(
            configuration: .init(endpoint: endpoint, apiKey: key, model: model, settings: settings),
            transport: { [unowned self] in
                let transport = FakeLiveTransport()
                if self.refusedConnections > 0 {
                    self.refusedConnections -= 1
                    transport.connectError = URLError(.notConnectedToInternet)
                }
                self.transports.append(transport)
                return transport
            },
            audio: audio,
            navigator: navigator,
            clock: clock,
            usage: usage,
            runsLoop: false
        )
        session.tools.registryBuilder = FakeVoiceNavigator.forumRegistry
        return session
    }

    /// A session past `setupComplete`.
    private func started(
        endpoint: GeminiLive.Endpoint = .aiStudio,
        settings: VoiceSettings = VoiceSettings(),
        usage: VoiceUsageStore? = nil
    ) async throws -> VoiceSession {
        let session = makeSession(endpoint: endpoint, settings: settings, usage: usage)
        await session.start()
        session.receive(frame(#"{"setupComplete":{}}"#))
        XCTAssertEqual(session.state, .listening)
        return session
    }

    private func brief() -> VoiceTopicBrief {
        VoiceTopicBrief(
            topicKey: navigator.pageContext.topic?.topicKey ?? "k",
            title: "Fan noise after the update",
            forumName: "Example",
            opening: "Since the last update the fan is loud. Anyone else?",
            openingPoster: "alice",
            postCount: 9,
            solution: .init(number: 3, username: "bob")
        )
    }

    /// Everything sent on the newest connection.
    private func sent() -> [VoiceSent] {
        transports.last?.messages ?? []
    }

    /// The newest tool response's `response` object.
    private func lastResponse() throws -> [String: Any] {
        try decodeLastResponse(in: try XCTUnwrap(transports.last))
    }

    private func decodeLastResponse(in transport: FakeLiveTransport) throws -> [String: Any] {
        let text = try XCTUnwrap(transport.sent.last { $0.contains("toolResponse") })
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
        let item = (((object["toolResponse"] as? [String: Any])?["functionResponses"] as? [[String: Any]])?.first)
        return try XCTUnwrap(item?["response"] as? [String: Any])
    }

    /// The newest briefing of one of `kinds`.
    private func briefing(kinds: Set<String>) -> [String: Any]? {
        for text in (transports.last?.sent ?? []).reversed() where text.contains("toolResponse") {
            guard let object = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
                  let item = ((object["toolResponse"] as? [String: Any])?["functionResponses"] as? [[String: Any]])?.first,
                  let response = item["response"] as? [String: Any],
                  let kind = response["kind"] as? String, kinds.contains(kind)
            else { continue }
            return response
        }
        return nil
    }

    private func frame(_ text: String) -> Data { Data(text.utf8) }

    private func audioFrame() -> Data {
        frame(#"{"serverContent":{"modelTurn":{"parts":[{"inlineData":{"mimeType":"audio/pcm;rate=24000","data":"AAEC"}}]}}}"#)
    }

    /// Lets the session's tasks run (tool handlers, context reads).
    private func settle() async {
        for _ in 0..<30 { await Task.yield() }
    }

    /// Waits for the session to open its `count`th connection. A reconnect
    /// runs on tasks woken by the old stream ending, so how many yields it
    /// takes depends on the machine; indexing `transports` after a fixed
    /// number of yields crashed on a slow CI runner.
    private func waitForTransports(_ count: Int) async throws {
        try await waitUntil { self.transports.count >= count }
        _ = try XCTUnwrap(transports.count >= count ? true : nil, "No connection \(count)")
    }

    private func waitUntil(timeout: TimeInterval = 5, for what: String = "the condition", _ condition: () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline, !condition() {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(condition(), "Timed out waiting for \(what)")
    }
}
