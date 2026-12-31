import XCTest
@testable import WukongMind

/// "This went wrong" (developer mode): what is kept of a voice turn, when it changes, and that nothing kept is lost.
@MainActor
final class VoiceMissTests: XCTestCase {
    private static let key = "Zq4v-saved-key-8Kp2"
    private var folder = FileManager.default.temporaryDirectory
    private var clock = ManualVoiceClock()
    private var navigator = FakeVoiceNavigator()
    /// The user's sentences in the chat, in order.
    private var sentences: [UUID] = []
    private var transports: [FakeLiveTransport] = []

    override func setUp() async throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("VoiceMissTests-\(UUID().uuidString)", isDirectory: true)
        clock = ManualVoiceClock()
        navigator = FakeVoiceNavigator()
        sentences = []
        transports = []
    }

    override func tearDown() async throws { try? FileManager.default.removeItem(at: folder) }

    /// Marked while the Agent still works: its end is added, and what the user wrote about it stays.
    func testAMarkedTurnHoldsWhatHappenedAndIsCompletedWhenItsRunEnds() async throws {
        let app = makeApp()
        var run = makeRun(.running(step: 1, maxSteps: 25))
        app.voiceLog.newestRun = { run }
        navigator.holdsHandOff = true
        let session = try await makeSession(app)
        hear("Order the ", in: session)
        clock.advance(1)
        hear("toffee", in: session)
        clock.advance(0.5)
        receive(#"{"toolCall":{"functionCalls":[{"id":"c1","name":"hand_off_to_agent","args":{"request":"Order the toffee"}}]}}"#, in: session)
        try await waitUntil { app.voiceLog.conversations.first?.calls.first?.finishedAt != nil }
        clock.advance(0.3)
        receive(Self.speech("On it."), in: session)
        let turn = try XCTUnwrap(app.voiceLog.turnOfMessage[XCTUnwrap(sentences.first)])
        let state = session.state
        XCTAssertTrue(app.keepVoiceTurn(turn))
        XCTAssertEqual(session.state, state)
        XCTAssertEqual(app.voiceMisses.miss(turn)?.agentSteps, [.init(name: "read_page", status: "running")])
        XCTAssertNil(app.voiceMisses.miss(turn)?.timing.doneMs)
        app.label(try XCTUnwrap(app.voiceMisses.miss(turn)), cause: .slow, note: "Too long")

        receive(#"{"serverContent":{"turnComplete":true}}"#, in: session)
        clock.advance(6.2)
        run = makeRun(.completed(steps: 1, duration: 6))
        app.voiceLog.runEnded(run)
        session.stop()

        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: app.voiceMisses.file)) as? [String: Any])
        XCTAssertEqual(object["version"] as? Int, 1)
        var kept = try XCTUnwrap((object["turns"] as? [[String: Any]])?.first)
        for name in ["id", "at", "build", "device", "agentModel"] { XCTAssertFalse((kept.removeValue(forKey: name) as? String ?? "").isEmpty, name) }
        var call = try XCTUnwrap((kept["calls"] as? [[String: Any]])?.first)
        XCTAssertNotNil(call.removeValue(forKey: "ms") as? Int)
        kept["calls"] = [call]
        XCTAssertEqual(kept as NSDictionary, [
            "voiceModel": "gemini-live-1", "page": ["url": "https://shop.example/sweets", "title": "Sweets"],
            "heard": "Order the toffee", "said": "On it.",
            "calls": [["name": "hand_off_to_agent", "arguments": ["request": "Order the toffee"], "status": "started", "by": "voice"]],
            "agentSteps": [["name": "read_page", "status": "done"]],
            "timing": ["firstCallMs": 500, "firstSoundMs": 800, "doneMs": 7_000], "cause": "slow", "note": "Too long"
        ] as NSDictionary)
    }

    /// The model does nothing. The turn can be marked before the app takes over, and says then that the app did it.
    func testATurnTheModelLeftSilentIsKept() async throws {
        let app = makeApp()
        app.voiceLog.newestRun = { self.makeRun(.running(step: 1, maxSteps: 25)) }
        navigator.holdsHandOff = true
        let session = try await makeSession(app)
        session.captureGate(open: true)
        hear("What's new here?", in: session)
        session.captureGate(open: false)
        receive(#"{"serverContent":{"turnComplete":true}}"#, in: session)
        let turn = try XCTUnwrap(app.voiceLog.turnOfMessage[XCTUnwrap(sentences.first, "No sentence in the chat")])
        app.keepVoiceTurn(turn)
        let silent = try XCTUnwrap(app.voiceMisses.miss(turn))
        XCTAssertEqual(silent.heard, "What's new here?")
        XCTAssertEqual(silent.said, "")
        XCTAssertEqual(silent.calls, [])
        XCTAssertEqual(silent.timing, .init())

        clock.advance(4.1)
        session.tick()
        try await waitUntil { app.voiceMisses.miss(turn)?.calls.isEmpty == false }
        let call = try XCTUnwrap(app.voiceMisses.miss(turn)?.calls.first)
        XCTAssertEqual(call.by, .app)
        XCTAssertEqual(call.arguments, ["request": "What's new here?"])
        XCTAssertEqual(app.voiceMisses.miss(turn)?.timing.firstCallMs, 4_100)
        session.stop()
    }

    // MARK: Whose words

    /// The Agent still works on the first request; the app does the second itself. The answer belongs to the first.
    func testTheAgentsAnswerGoesToTheTurnThatAskedForIt() async throws {
        let app = makeApp()
        app.voiceLog.newestRun = { self.makeRun(.running(step: 1, maxSteps: 25)) }
        navigator.holdsHandOff = true
        let session = try await makeSession(app)
        let first = try await handOff("Order the toffee", in: session, app)
        answer("On it.", in: session)
        app.keepVoiceTurn(first)

        hear("go back", in: session)
        receive(Self.turnComplete, in: session)
        let second = try newestTurn(app)
        clock.advance(4.1)
        session.tick()
        try await waitUntil { self.wasSent("routed") }
        answer("I went back.", in: session)

        navigator.releaseHandOff(.answered("Ordered."))
        try await waitUntil { self.wasSent("Ordered.") }
        answer("The toffee is ordered.", in: session)
        XCTAssertEqual(app.voiceLog.miss(second)?.said, "I went back.")
        XCTAssertEqual(app.voiceLog.miss(first)?.said, "On it.\nThe toffee is ordered.")
        XCTAssertEqual(app.voiceMisses.miss(first)?.said, "On it.\nThe toffee is ordered.")
        session.stop()
    }

    /// The later request is done first. What can be about more than one turn goes to none.
    func testTwoAnswersInTheOtherOrder() async throws {
        let app = makeApp()
        navigator.holdsHandOff = true
        let session = try await makeSession(app)
        func said(_ turn: UUID) -> String? { app.voiceLog.miss(turn)?.said }
        let first = try await handOff("Order the toffee", in: session, app)
        answer("On it.", in: session)
        let second = try await handOff("Find a recipe", in: session, app)
        answer("I look.", in: session)
        brief("Recipe found.", about: second, in: session)
        answer("I have a recipe.", in: session)
        brief("Ordered.", about: first, in: session)
        answer("The toffee is ordered.", in: session)
        XCTAssertEqual(said(first), "On it.\nThe toffee is ordered.")
        XCTAssertEqual(said(second), "I look.\nI have a recipe.")

        brief("Recipe changed.", about: second, in: session)
        brief("Order changed.", about: first, in: session)
        answer("Something changed.", in: session)
        brief("No turn known.", about: nil, in: session)
        answer("Something else.", in: session)
        // The user asks before it is told: the words can be the answer to that.
        brief("Shipped.", about: first, in: session)
        hear("What's new here?", in: session)
        answer("Well, it is here.", in: session)
        let third = try newestTurn(app)
        XCTAssertEqual(said(first), "On it.\nThe toffee is ordered.")
        XCTAssertEqual(said(second), "I look.\nI have a recipe.")
        XCTAssertEqual(said(third), "")
        session.stop()
    }

    /// What the model says when it connects answers nothing: a turn it left silent must not look answered.
    func testAGreetingIsNoAnswer() async throws {
        let app = makeApp()
        let session = try await makeSession(app)
        // The user already speaks when it greets.
        session.captureGate(open: true)
        session.microphoneFrame(Data([1, 0]))
        receive(Self.speech("Hi. I'm listening."), in: session)
        hear("Order the toffee", in: session)
        session.captureGate(open: false)
        receive(Self.turnComplete, in: session)
        let turn = try newestTurn(app)
        XCTAssertEqual(app.voiceLog.miss(turn)?.said, "")
        XCTAssertEqual(app.voiceLog.miss(turn)?.timing, .init())

        // Back after a drop, with the answer it had not told.
        brief("Ordered.", about: turn, in: session)
        try await reconnect(session)
        XCTAssertTrue(wasSent("Ordered."))
        clock.advance(0.7)
        answer("Where were we? I'm listening.", in: session)
        XCTAssertEqual(app.voiceLog.miss(turn)?.said, "")
        XCTAssertEqual(app.voiceLog.miss(turn)?.timing, .init())

        brief("Paid.", about: turn, in: session)
        clock.advance(0.3)
        answer("It is paid.", in: session)
        XCTAssertEqual(app.voiceLog.miss(turn)?.said, "It is paid.")
        XCTAssertEqual(app.voiceLog.miss(turn)?.timing.firstSoundMs, 1_000)
        session.stop()
    }

    /// Without a hand-off the newest turn is the one it answers: also first on a connection, and before the words come in.
    func testAPlainAnswerGoesToTheNewestTurn() async throws {
        let app = makeApp()
        let session = try await makeSession(app)
        for (words, reply) in [("What's new here?", "Three topics."), ("And there?", "Nothing.")] {
            session.captureGate(open: true)
            session.microphoneFrame(Data([1, 0]))
            session.captureGate(open: false)
            receive(Self.speech(reply), in: session)
            hear(words, in: session)
            receive(Self.turnComplete, in: session)
            let miss = try XCTUnwrap(app.voiceLog.miss(newestTurn(app)))
            XCTAssertEqual(miss.heard, words)
            XCTAssertEqual(miss.said, reply)
        }
        hear("Read it", in: session)
        clock.advance(0.5)
        answer("Here it is.", in: session)
        XCTAssertEqual(app.voiceLog.miss(try newestTurn(app))?.said, "Here it is.")
        XCTAssertEqual(app.voiceLog.miss(try newestTurn(app))?.timing.firstSoundMs, 500)
        session.stop()
    }

    func testNoSecretIsWritten() async throws {
        let app = makeApp()
        app.voiceLog.scene = { .init(url: "https://shop.example/?token=abc123def&q=fudge", title: "Notes on \(Self.key)") }
        let session = try await makeSession(app)
        hear("use Zq4v-saved", in: session)
        hear("-key-8Kp2", in: session)
        receive(#"{"toolCall":{"functionCalls":[{"id":"k","name":"no_such_tool","args":{"text":"Zq4v-saved-key-8Kp2","password":"rosebud","deep":{"note":"The password is hunter2"}}}]}}"#, in: session)
        try await waitUntil { app.voiceLog.conversations.first?.calls.first?.finishedAt != nil }
        receive(Self.speech("I used Zq4v-saved-key-8Kp2"), in: session)
        receive(#"{"serverContent":{"turnComplete":true}}"#, in: session)
        session.stop()
        let turn = try XCTUnwrap(app.voiceLog.turnOfMessage[XCTUnwrap(sentences.first)])
        app.keepVoiceTurn(turn)
        app.label(try XCTUnwrap(app.voiceMisses.miss(turn)), cause: nil, note: "The password is hunter2")
        let text = try String(contentsOf: app.voiceMisses.file, encoding: .utf8)
        XCTAssertTrue(text.contains("no_such_tool") && text.contains("fudge"), text)
        for secret in [Self.key, "abc123def", "rosebud", "hunter2"] { XCTAssertFalse(text.contains(secret), "\(secret) in \(text)") }
    }

    /// The log lets go of a turn's beginning: it is not offered any more, and what was kept of it does not change.
    func testATurnTheLogHoldsOnlyInPartCannotBeKept() throws {
        let log = makeApp().voiceLog
        func say(_ words: String) -> UUID {
            let message = UUID()
            log.received(GeminiLive.ServerMessage(inputTranscription: .init(text: words, finished: false)))
            log.heardWords(words)
            log.finishedWords(words, message: message)
            return message
        }
        log.begin()
        log.sent(.text("Hello"))
        let first = say("one"), firstTurn = try XCTUnwrap(log.turnOfMessage[first])
        log.called(GeminiLive.FunctionCall(id: "a", name: "end", args: [:]), heldBack: nil)
        let second = say("two")
        XCTAssertNotNil(log.miss(firstTurn))
        // The first turn's first entry goes, its call stays.
        for number in 0..<(VoiceDeveloperLog.entryLimit - 2) { log.sent(.text("\(number)")) }
        XCTAssertEqual(log.conversations.first?.entries.first?.kind, .toolCall)
        XCTAssertNil(log.turnOfMessage[first])
        XCTAssertNil(log.miss(firstTurn))
        XCTAssertNotNil(log.turnOfMessage[second].flatMap { log.miss($0) })

        for _ in 0..<VoiceDeveloperLog.conversationLimit {
            log.begin()
            log.sent(.text("Hello"))
        }
        XCTAssertTrue(log.turnOfMessage.isEmpty, "Its conversation is gone")
    }

    func testTheNewestTwoHundredSurviveARelaunch() throws {
        let store = VoiceMissStore(directory: folder)
        // Out of order: an older turn can be marked later.
        let numbers = [1] + Array(2...VoiceMissStore.limit).reversed() + [VoiceMissStore.limit + 1]
        for number in numbers { XCTAssertTrue(store.put(makeMiss(number))) }
        let again = VoiceMissStore(directory: folder)
        XCTAssertEqual(again.turns.map(\.heard), (2...VoiceMissStore.limit + 1).reversed().map { "\($0)" })
        XCTAssertEqual(again.turns, store.turns)
        let newest = try XCTUnwrap(again.turns.first?.id)
        again.remove([newest])
        XCTAssertNil(VoiceMissStore(directory: folder).miss(newest))
    }

    func testAFileThatCannotBeUsedIsNotOverwritten() throws {
        let store = VoiceMissStore(directory: folder)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let broken = Data(#"{"version":1,"turns":[{"heard":"#.utf8)
        try broken.write(to: store.file)
        XCTAssertTrue(store.put(makeMiss(1)))
        XCTAssertEqual(VoiceMissStore(directory: folder).turns.map(\.heard), ["1"])
        let aside = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil).filter { $0.lastPathComponent != "misses.json" }
        XCTAssertEqual(try aside.map { try Data(contentsOf: $0) }, [broken])

        // There, but it cannot be read at all.
        try FileManager.default.removeItem(at: store.file)
        try FileManager.default.createDirectory(at: store.file, withIntermediateDirectories: false)
        let blocked = VoiceMissStore(directory: folder)
        XCTAssertFalse(blocked.put(makeMiss(2)))
        XCTAssertTrue(FileManager.default.fileExists(atPath: store.file.path))
    }

    // MARK: Sound

    /// Off, nothing is held. On, the last three turns are, 30 s each, and a file is written only for a marked one.
    func testSoundIsKeptOnlyWhenAskedForAndOnlyOfAMarkedTurn() async throws {
        let app = makeApp()
        let session = try await makeSession(app)
        func say(_ words: String, _ sound: [UInt8]) throws -> UUID {
            session.captureGate(open: true)
            session.microphoneFrame(Data(sound))
            hear(words, in: session)
            session.captureGate(open: false)
            receive(#"{"serverContent":{"turnComplete":true}}"#, in: session)
            return try XCTUnwrap(app.voiceLog.turnOfMessage[XCTUnwrap(sentences.last)])
        }
        let off = try say("zero", [9, 9])
        XCTAssertNil(app.voiceLog.sound(of: off))
        app.voiceLog.holdsSound = true
        let turns = try [say("one", [1, 0]), say("two", [2, 0]), say("three", [3, 0]), say("Zq4v-saved-key-8Kp2", [4, 0])]
        XCTAssertNil(app.voiceLog.sound(of: turns[0]), "Three turns are the most")
        XCTAssertNil(app.voiceLog.sound(of: turns[3]), "It holds a saved key")
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.appendingPathComponent("misses.json").path))

        XCTAssertTrue(app.keepVoiceTurn(turns[1]) && app.keepVoiceTurn(turns[3]))
        let kept = try XCTUnwrap(app.voiceMisses.miss(turns[1]))
        XCTAssertEqual(kept.audio, "\(turns[1].uuidString).wav")
        XCTAssertNil(app.voiceMisses.miss(turns[3])?.audio)
        XCTAssertEqual(try soundFiles(), [kept.audio])
        let wav = try XCTUnwrap(WAVFile.parse(Data(contentsOf: app.voiceMisses.soundFile(of: kept))))
        XCTAssertEqual([wav.sampleRate, wav.channels], [16_000, 1])
        XCTAssertEqual(wav.samples, Data([2, 0]))

        // Long speech: its last 30 s.
        session.captureGate(open: true)
        session.microphoneFrame(Data(repeating: 7, count: 32_000))
        let long = try say("long", [UInt8](repeating: 1, count: 960_000))
        XCTAssertEqual(app.voiceLog.sound(of: long), Data(repeating: 1, count: 960_000))

        app.voiceLog.holdsSound = false
        XCTAssertNil(app.voiceLog.sound(of: long), "Switched off: nothing stays in memory")
        XCTAssertEqual(try soundFiles(), [kept.audio], "What was kept stays")
        session.stop()
    }

    /// The first sentence is a sentence only when the server reports the cut: the new one's sound is already coming in.
    func testCuttingInKeepsTheSoundsApart() async throws {
        let app = makeApp(), session = try await makeSession(app)
        app.voiceLog.holdsSound = true
        try cutIn("Order the toffee", "go back", in: session)
        let first = try turn(0, app), second = try turn(1, app)
        XCTAssertEqual(app.voiceLog.sound(of: first), Data([1, 0]))
        XCTAssertEqual(app.voiceLog.sound(of: second), Data([2, 0, 3, 0]))
        XCTAssertTrue(app.keepVoiceTurn(first))
        XCTAssertEqual(try keptSound(first, app), Data([1, 0]))
        session.stop()
    }

    func testAPauseDoesNotCutASentencesSound() async throws {
        let app = makeApp(), session = try await makeSession(app)
        app.voiceLog.holdsSound = true
        speak([1, 0], in: session)
        clock.advance(4)
        speak([2, 0], in: session)
        hear("Order the toffee", in: session)
        receive(Self.turnComplete, in: session)
        XCTAssertEqual(sentences.count, 1)
        XCTAssertEqual(app.voiceLog.sound(of: try turn(0, app)), Data([1, 0, 2, 0]))
        session.stop()
    }

    func testASecretInTheSentenceThatCutsInIsNotKept() async throws {
        let app = makeApp(), session = try await makeSession(app)
        app.voiceLog.holdsSound = true
        try cutIn("Order the toffee", "Zq4v-saved-key-8Kp2", in: session)
        for number in 0...1 { XCTAssertTrue(app.keepVoiceTurn(try turn(number, app))) }
        XCTAssertEqual(try soundFiles(), [])
        session.stop()
    }

    /// The turn and its sound are kept already when its last words come in: alone, or after the user has begun the next sentence.
    func testALateSecretDeletesTheKeptSound() async throws {
        for speaksAgain in [false, true] {
            sentences = []
            let app = makeApp(), session = try await makeSession(app)
            app.voiceLog.holdsSound = true
            speak([1, 0], in: session)
            hear("Use the key", in: session)
            receive(#"{"toolCall":{"functionCalls":[{"id":"k","name":"no_such_tool","args":{}}]}}"#, in: session)
            let first = try turn(0, app)
            XCTAssertTrue(app.keepVoiceTurn(first))
            XCTAssertEqual(try keptSound(first, app), Data([1, 0]))
            if speaksAgain { speak([2, 0], in: session) }
            hear("Zq4v-saved-", in: session)
            hear("key-8Kp2", in: session)
            XCTAssertEqual(try soundFiles(), [])
            XCTAssertNotNil(app.voiceMisses.miss(first))
            XCTAssertNil(app.voiceMisses.miss(first)?.audio)
            session.stop()
        }
    }

    /// Words that can be the end of one sentence or the beginning of the next: neither has a sound.
    func testASoundThatCanBeAnotherTurnsIsNotKept() async throws {
        let app = makeApp(), session = try await makeSession(app)
        app.voiceLog.holdsSound = true
        speak([1, 0], in: session)
        hear("Order the", in: session)
        receive(Self.speech("On it."), in: session)
        speak([2, 0], in: session)
        hear(" toffee", in: session)
        receive(Self.interrupted, in: session)
        hear("go back", in: session)
        receive(Self.turnComplete, in: session)
        for number in 0...1 { XCTAssertNil(app.voiceLog.sound(of: try turn(number, app))) }

        // It goes on after its first words became a sentence.
        session.captureGate(open: true)
        session.microphoneFrame(Data([3, 0]))
        hear("Order", in: session)
        receive(Self.turnComplete, in: session)
        let begun = try turn(2, app)
        XCTAssertTrue(app.keepVoiceTurn(begun))
        XCTAssertEqual(try keptSound(begun, app), Data([3, 0]))
        session.microphoneFrame(Data([4, 0]))
        hear("the fudge", in: session)
        session.captureGate(open: false)
        receive(Self.turnComplete, in: session)
        XCTAssertNil(app.voiceLog.sound(of: try turn(3, app)))
        XCTAssertEqual(try soundFiles(), [])
        session.stop()
    }

    func testATurnThatIsNotKeptLeavesNoSound() throws {
        let store = VoiceMissStore(directory: folder)
        for number in 2...VoiceMissStore.limit + 1 { store.put(makeMiss(number)) }
        XCTAssertFalse(store.put(makeMiss(1), sound: Data([1, 0])), "Older than the 200 that are kept")
        XCTAssertEqual(try soundFiles(), [])
        XCTAssertEqual(store.turns.count, VoiceMissStore.limit)
    }

    func testAFailedWriteLeavesNoSoundWithoutATurn() throws {
        let store = VoiceMissStore(directory: folder)
        var first = makeMiss(1)
        XCTAssertTrue(store.put(first, sound: Data([1, 0])))
        XCTAssertEqual(try soundFiles(), [first.soundName])
        // A folder in its place: the file cannot be written.
        try FileManager.default.removeItem(at: store.file)
        try FileManager.default.createDirectory(at: store.file, withIntermediateDirectories: false)
        XCTAssertFalse(store.put(makeMiss(2), sound: Data([2, 0])))
        XCTAssertEqual(try soundFiles(), [first.soundName])
        // A sound that is not allowed any more goes all the same.
        first.note = "changed"
        XCTAssertFalse(store.put(first))
        XCTAssertEqual(try soundFiles(), [])
    }

    func testSoundsLeftByACrashAreDeleted() throws {
        let kept = makeMiss(1), lost = makeMiss(2), orphan = "\(UUID().uuidString).wav"
        let store = VoiceMissStore(directory: folder)
        store.put(kept, sound: Data([1, 0]))
        store.put(lost, sound: Data([2, 0]))
        func leaveOrphan() throws { try Data([1]).write(to: folder.appendingPathComponent(orphan)) }
        try leaveOrphan()
        try FileManager.default.removeItem(at: store.soundFile(of: lost))
        let again = VoiceMissStore(directory: folder)
        XCTAssertEqual(again.turns.map(\.audio), [nil, kept.soundName])
        XCTAssertEqual(try soundFiles(), [kept.soundName])

        // Nothing is touched when the turns cannot be read, or while a broken file lies aside.
        try leaveOrphan()
        try FileManager.default.removeItem(at: store.file)
        try FileManager.default.createDirectory(at: store.file, withIntermediateDirectories: false)
        XCTAssertEqual(VoiceMissStore(directory: folder).turns, [])
        XCTAssertEqual(try soundFiles().count, 2)
        try FileManager.default.removeItem(at: store.file)
        try Data("{".utf8).write(to: store.file)
        for _ in 0..<2 {
            XCTAssertEqual(VoiceMissStore(directory: folder).turns, [])
            XCTAssertEqual(try soundFiles().count, 2)
        }
    }

    func testASoundIsSharedAndDeletedWithItsTurn() async throws {
        let store = VoiceMissStore(directory: folder)
        let first = makeMiss(1), second = makeMiss(2)
        store.put(first, sound: Data([1, 0]))
        store.put(second)
        XCTAssertTrue(store.hasSound)
        // Zip entries stand by name in the file.
        let zip = try await store.exportWithSound()
        XCTAssertEqual(zip.prefix(2), Data("PK".utf8))
        for name in ["misses.json", first.soundName] { XCTAssertNotNil(zip.range(of: Data(name.utf8)), name) }
        XCTAssertNil(zip.range(of: Data(second.soundName.utf8)))

        store.remove([second.id])
        XCTAssertEqual(try soundFiles(), [first.soundName])
        // The limit takes the sound of the oldest too.
        for number in 0..<VoiceMissStore.limit { store.put(makeMiss(10 + number)) }
        XCTAssertNil(store.miss(first.id))
        XCTAssertEqual(try soundFiles(), [])
        XCTAssertFalse(store.hasSound)
    }

    private static let interrupted = #"{"serverContent":{"interrupted":true}}"#

    /// One opening of the microphone's gate.
    private func speak(_ sound: [UInt8], in session: VoiceSession) {
        session.captureGate(open: true)
        session.microphoneFrame(Data(sound))
        session.captureGate(open: false)
    }

    /// `second` is said while the model answers `first`; its sound begins before the server reports the cut.
    private func cutIn(_ first: String, _ second: String, in session: VoiceSession) throws {
        speak([1, 0], in: session)
        hear(first, in: session)
        receive(Self.speech("On it."), in: session)
        session.captureGate(open: true)
        session.microphoneFrame(Data([2, 0]))
        XCTAssertEqual(sentences.count, 0)
        receive(Self.interrupted, in: session)
        XCTAssertEqual(sentences.count, 1)
        session.microphoneFrame(Data([3, 0]))
        hear(second, in: session)
        session.captureGate(open: false)
        receive(Self.turnComplete, in: session)
        XCTAssertEqual(sentences.count, 2)
    }

    private func turn(_ number: Int, _ app: AppModel) throws -> UUID {
        try XCTUnwrap(app.voiceLog.turnOfMessage[sentences[number]])
    }

    private func keptSound(_ turn: UUID, _ app: AppModel) throws -> Data? {
        let miss = try XCTUnwrap(app.voiceMisses.miss(turn))
        guard miss.audio != nil else { return nil }
        return WAVFile.parse(try Data(contentsOf: app.voiceMisses.soundFile(of: miss)))?.samples
    }

    private func soundFiles() throws -> [String?] {
        try FileManager.default.contentsOfDirectory(atPath: folder.path).filter { $0.hasSuffix(".wav") }
    }

    // MARK: Helpers

    /// Wired as `makeVoiceSession` does, with a page, keys and a store of its own.
    private func makeApp() -> AppModel {
        let app = AppModel(store: PersistentStore(fileURL: folder.appendingPathComponent("app/state.json"), keys: InMemoryProviderKeyStore()))
        app.voiceMisses = VoiceMissStore(directory: folder)
        app.followTurns(clock: clock, voiceModel: "gemini-live-1")
        app.voiceLog.secrets = { [Self.key] }
        app.voiceLog.scene = { .init(url: "https://shop.example/sweets", title: "Sweets", voiceModel: "gemini-live-1", agentModel: "model") }
        app.voiceLog.isRecording = true
        return app
    }

    private func makeSession(_ app: AppModel) async throws -> VoiceSession {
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
        session.developerLog = app.voiceLog
        session.onTranscript = { [unowned self] role, text, _ in
            guard role == .voiceUser else { return }
            let message = UUID()
            self.sentences.append(message)
            app.voiceLog.finishedWords(text, message: message)
        }
        await session.start()
        receive(#"{"setupComplete":{}}"#, in: session)
        return session
    }

    private static let turnComplete = #"{"serverContent":{"turnComplete":true}}"#

    private func reconnect(_ session: VoiceSession) async throws {
        let count = transports.count
        transports.last?.drop()
        try await waitUntil { self.transports.count > count && self.transports.last?.sent.isEmpty == false }
        receive(#"{"setupComplete":{}}"#, in: session)
    }

    private func newestTurn(_ app: AppModel) throws -> UUID {
        try XCTUnwrap(app.voiceLog.turnOfMessage[XCTUnwrap(sentences.last, "No sentence in the chat")])
    }

    private func wasSent(_ text: String) -> Bool { transports.last?.sent.contains { $0.contains(text) } ?? false }

    /// The user's words, and the voice model hands them to the Agent.
    private func handOff(_ words: String, in session: VoiceSession, _ app: AppModel) async throws -> UUID {
        hear(words, in: session)
        receive(#"{"toolCall":{"functionCalls":[{"id":"\#(words)","name":"hand_off_to_agent","args":{"request":"\#(words)"}}]}}"#, in: session)
        try await waitUntil { app.voiceLog.conversations.first?.calls.last?.finishedAt != nil }
        return try newestTurn(app)
    }

    private func brief(_ text: String, about turn: UUID?, in session: VoiceSession) {
        session.brief(VoiceBriefing(kind: .handOffAnswer, facts: ["answer": .string(text)], scheduling: .whenIdle, spokenText: text, turn: turn))
    }

    /// The model says it, and its turn is over.
    private func answer(_ words: String, in session: VoiceSession) {
        receive(Self.speech(words), in: session)
        receive(Self.turnComplete, in: session)
    }

    private func receive(_ json: String, in session: VoiceSession) { session.receive(Data(json.utf8)) }

    private func hear(_ words: String, in session: VoiceSession) {
        receive(#"{"serverContent":{"inputTranscription":{"text":"\#(words)"}}}"#, in: session)
    }

    private static func speech(_ words: String) -> String {
        #"{"serverContent":{"modelTurn":{"parts":[{"inlineData":{"mimeType":"audio/pcm;rate=24000","data":"AAECAw=="}}]},"outputTranscription":{"text":"\#(words)"}}}"#
    }

    private let runID = UUID()
    private func makeRun(_ state: BrowserAgentRunState) -> BrowserAgentRun {
        let step = BrowserAgentToolCallRow(
            callID: "s1", runID: runID, stepNumber: 1, toolName: "read_page", argumentSummary: "", argumentsJSON: "{}", isRunning: state.isRunning
        )
        return BrowserAgentRun(
            id: runID, prompt: "Order the toffee", toolCalls: [step], assistantText: "", state: state,
            tokenUsage: AgentTokenUsage(inputTokens: 0, outputTokens: 0), startedAt: Date(), origin: .voice
        )
    }

    private func makeMiss(_ number: Int) -> VoiceMiss {
        VoiceMiss(
            id: UUID(), at: Date(timeIntervalSince1970: 1_800_000_000 + Double(number)), build: "1 (1)", device: "iPhone",
            voiceModel: "v", agentModel: "a", page: .init(url: "", title: ""), heard: "\(number)", said: "",
            calls: [], agentSteps: [], timing: .init()
        )
    }

    private func waitUntil(_ condition: () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline, !condition() { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(condition(), "Timed out")
    }
}
