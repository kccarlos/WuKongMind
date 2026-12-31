import AVFAudio
import XCTest
@testable import WukongMind

/// The app side of the voice bench: what is heard goes through the real gate, what is said is told when it is played,
/// and only this machine is ever talked to.
@MainActor
final class VoiceBenchTests: XCTestCase {
    private var time: TimeInterval = 1_000
    private var events: [VoiceBenchAudio.Event] = []
    private var rates: [(at: TimeInterval, rate: Double)] = []
    private var audio: VoiceBenchAudio?

    override func setUp() async throws {
        time = 1_000
        events = []
        rates = []
    }

    // MARK: Only this machine

    func testOnlyThisMachineIsAccepted() {
        func address(_ text: String) -> URL? { VoiceBench.address(in: ["app", VoiceBench.argument, text]) }
        XCTAssertEqual(address("ws://127.0.0.1:9000")?.port, 9000)
        for other in [
            "ws://127.0.0.1", "wss://127.0.0.1:9000", "http://127.0.0.1:9000", "ws://localhost:9000", "ws://127.0.0.1.example.com:9000",
            "ws://me@127.0.0.1:9000", "ws://127.0.0.1:9000@example.com:80", "ws://192.168.1.2:9000", "ws://generativelanguage.googleapis.com:443", "",
        ] {
            XCTAssertNil(address(other), other)
        }
        XCTAssertNil(VoiceBench.address(in: ["app", VoiceBench.argument]))
        XCTAssertNil(VoiceBench.address(in: ["app"]))
    }

    func testTheVoiceModelsRequestGoesToTheStandIn() async throws {
        let inner = FakeLiveTransport()
        let transport = VoiceBenchTransport(server: URL(string: "http://127.0.0.1:4321/v1beta"), inner: inner)
        try await transport.connect(GeminiLive.Endpoint.aiStudio.request(apiKey: "voice-bench"))
        let request = try XCTUnwrap(inner.requests.first)
        XCTAssertEqual(
            request.url?.absoluteString,
            "ws://127.0.0.1:4321/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
        )
        XCTAssertEqual(request.value(forHTTPHeaderField: "x-goog-api-key"), "voice-bench")
    }

    func testWithoutAStandInNoConnectionOpens() async {
        let inner = FakeLiveTransport()
        do {
            try await VoiceBenchTransport(server: nil, inner: inner).connect(GeminiLive.Endpoint.aiStudio.request(apiKey: "k"))
            XCTFail("It connected")
        } catch {}
        XCTAssertTrue(inner.requests.isEmpty)
    }

    func testOpenRefusesAModelOnAnotherMachine() async throws {
        let link = FakeLiveTransport()
        let app = makeApp()
        app.settings.setConfiguration(ProviderConfiguration(model: "", baseURL: "https://api.example.com", apiKey: "mine"), for: .anthropic)
        let bench = VoiceBench(app: app, link: link)
        XCTAssertEqual(app.settings.configuration(for: .anthropic).apiKey, "", "No key of the person's own is in a run")
        let run = Task { await bench.run(URL(string: "ws://127.0.0.1:1")!) }
        link.deliver(#"{"id":1,"do":"open","url":"http://127.0.0.1:1/","live":"http://127.0.0.1:2/v1beta","agent":"http://api.example.com:8080"}"#)
        link.deliver(#"{"id":2,"do":"dance"}"#)
        try await waitUntil { self.answers(link).count == 2 }
        XCTAssertEqual(answers(link).first { $0.id == 1 }, Answer(id: 1, ok: false, error: "agent has to be http://127.0.0.1:PORT"))
        XCTAssertEqual(answers(link).first { $0.id == 2 }, Answer(id: 2, ok: false, error: "unknown command dance"))
        XCTAssertEqual(app.settings.configuration(for: .gemini).apiKey, "", "Nothing was set")
        link.drop()
        await run.value
    }

    /// `open` clears the sound of earlier readings. The installation's own readings are not the bench's to delete.
    func testARunDeletesOnlyItsOwnReadings() async throws {
        let arguments = ["app", VoiceBench.argument, "ws://127.0.0.1:9000"]
        XCTAssertNil(VoiceBench.podcastDirectory(arguments: ["app"]), "Without a bench the app keeps its own place")
        let own = try XCTUnwrap(VoiceBench.podcastDirectory(arguments: arguments))
        XCTAssertNotEqual(own, PodcastStore.defaultDirectory)
        let installed = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { for folder in [own, installed] { try? FileManager.default.removeItem(at: folder) } }
        func reading(in folder: URL) throws -> URL {
            let store = PodcastStore(directory: folder)
            try FileManager.default.createDirectory(at: store.readAloudDirectory, withIntermediateDirectories: true)
            let file = store.readAloudDirectory.appendingPathComponent("a.wav")
            try Data([1]).write(to: file)
            return file
        }
        for folder in [installed, own] {
            let (kept, bench) = (try reading(in: installed), try reading(in: own))
            let link = FakeLiveTransport()
            let app = makeApp(podcasts: folder)
            let run = Task { await VoiceBench(app: app, link: link).run(URL(string: "ws://127.0.0.1:1")!) }
            link.deliver(#"{"id":1,"do":"open","url":"http://127.0.0.1:1/","live":"http://127.0.0.1:2/v1beta","agent":"http://127.0.0.1:3"}"#)
            try await waitUntil { app.settings.configuration(for: .gemini).apiKey == "voice-bench" }
            XCTAssertFalse(FileManager.default.fileExists(atPath: bench.path), "A new run asks for its sound again")
            XCTAssertTrue(FileManager.default.fileExists(atPath: kept.path), "Not the bench's file")
            link.drop()
            await run.value
        }
    }

    func testABenchRunSavesNothing() {
        XCTAssertTrue(AppModel.loadsOnlySamplePage(arguments: [VoiceBench.argument, "ws://127.0.0.1:9000"]))
    }

    // MARK: The microphone

    func testAClipGoesThroughTheGateInRealTime() async throws {
        let audio = makeAudio()
        var sent: [Data] = []
        var gate: [Bool] = []
        try await audio.start(frame: { sent.append($0) }, gate: { gate.append($0) })
        pass(1, audio)
        XCTAssertTrue(sent.isEmpty, "A quiet room opens no gate")

        audio.load("ask", samples: tone(seconds: 1.01))
        let said = Task { try await audio.say("ask") }
        try await waitUntil { audio.isSaying }
        pass(0.5, audio)
        XCTAssertEqual(speech().count, 1, "Half of it is still to come")
        guard case .speech("ask", true, let start)? = speech().first else { return XCTFail("\(events)") }
        XCTAssertEqual(start, 1_001, accuracy: 0.001)
        XCTAssertEqual(gate, [true])
        pass(3, audio)
        try await said.value
        guard case .speech("ask", false, let end)? = speech().last else { return XCTFail("\(events)") }
        XCTAssertEqual(end, 1_002.01, accuracy: 0.001, "At its last sample, not at the end of the frame")
        XCTAssertEqual(gate, [true, false])
        XCTAssertGreaterThan(sent.count, 25)
        XCTAssertTrue(sent.allSatisfy { $0.count == VoiceAudioFormat.frameSamples * 2 })
    }

    func testAClipDoesNotBeginBeforeItIsSaidWhenTheAppWasBusy() async throws {
        let audio = makeAudio()
        try await audio.start(frame: { _ in }, gate: { _ in })
        audio.load("ask", samples: tone(seconds: 0.5))
        time += 0.7
        let said = Task { try await audio.say("ask") }
        try await waitUntil { audio.isSaying }
        pass(1, audio)
        try await said.value
        guard case .speech("ask", true, let start)? = speech().first else { return XCTFail("\(events)") }
        XCTAssertGreaterThanOrEqual(start, 1_000.7 - 0.001)
        XCTAssertLessThan(start, 1_000.75)
    }

    func testTheUserTalksOnWhenVoiceHasClosed() async throws {
        let audio = makeAudio()
        var sent = 0
        audio.load("ask", samples: tone(seconds: 0.5))
        do {
            try await audio.say("ask")
            XCTFail("Voice never opened the microphone")
        } catch {}
        try await audio.start(frame: { _ in sent += 1 }, gate: { _ in })
        audio.stop()
        let said = Task { try await audio.say("ask") }
        try await waitUntil { audio.isSaying }
        pass(1, audio)
        try await said.value
        XCTAssertEqual(speech().count, 2)
        XCTAssertEqual(sent, 0, "Nobody hears it")
    }

    // MARK: The player

    func testWordsAreToldWhenTheirSoundHasBeenPlayed() {
        let audio = makeAudio()
        audio.play(sound(milliseconds: 60))
        audio.said("Hel")
        audio.turnOver()
        XCTAssertEqual(events, [], "Still in the jitter buffer")
        pass(0.5, audio)
        guard case .playing(true, let start)? = events.first, case .playing(false, let end)? = events.last else { return XCTFail("\(events)") }
        XCTAssertEqual(start, 1_000.4, accuracy: 0.021)
        XCTAssertGreaterThanOrEqual(end, start + 0.06)
        XCTAssertLessThan(end, start + 0.06 / PlaybackRatePolicy.floorRate + 0.001)
        XCTAssertEqual(events.count, 7)
        XCTAssertEqual(told(), ["begins", "saying Hel", "voice", "words Hel", "turnOver"])
        XCTAssertEqual(try XCTUnwrap(when("saying Hel")), start, accuracy: 0.001)
        XCTAssertEqual(try XCTUnwrap(when("words Hel")), end, accuracy: 0.001)
    }

    /// The model sends its sound much faster than it is played, so it is with the player long before it is heard.
    func testACutLeavesOnlyTheWordsHeardUntilThen() throws {
        let audio = makeAudio()
        let words = (1...10).map { "\($0)." }
        for word in words {
            audio.play(sound(milliseconds: 500))
            audio.said(word)
            // The first one nearly runs out before the rest comes, so the player slows down and then catches up.
            if word == words.first { pass(0.4, audio) }
        }
        audio.turnOver()
        pass(1.8, audio)
        let cut = time
        audio.flushPlayback()
        pass(6, audio)

        // The playback speed changes on the way: where the playhead is follows from the speeds that were told.
        var (reached, heard, speed): (TimeInterval, Double, Double) = (1_000, 0, 1)
        var ends: [TimeInterval] = []
        for (at, next) in rates + [(cut, 1)] {
            while heard + (at - reached) * speed >= Double(ends.count + 1) * 0.5 {
                ends.append(reached + (Double(ends.count + 1) * 0.5 - heard) / speed)
            }
            (heard, reached, speed) = (heard + (at - reached) * speed, at, next)
        }
        XCTAssertTrue(rates.contains { $0.rate != 1 && $0.at < 1_002 }, "The speed has to change for this to prove anything")
        XCTAssertTrue((3...5).contains(ends.count), "\(ends)")

        XCTAssertEqual(told("words"), words.prefix(ends.count).map { "words \($0)" })
        for (word, end) in zip(words, ends) { XCTAssertEqual(try XCTUnwrap(when("words \(word)")), end, accuracy: 0.002, word) }
        XCTAssertEqual(told("saying").count, ends.count + 1, "The next one had begun")
        XCTAssertEqual(told("turnOver"), [])
        let seconds = events.reduce(0.0) { sum, event in
            if case .voice(let seconds, _) = event { sum + seconds } else { sum }
        }
        XCTAssertEqual(seconds, heard, accuracy: 0.002, "The piece that was broken off counts as far as it was heard")
        XCTAssertEqual(events.suffix(2), [.cut(at: cut), .playing(false, at: cut)], "Nothing after the cut")
        XCTAssertFalse(audio.isPlaying)
    }

    func testWordsOfSoundThatNeverPlayedAreNotTold() {
        let audio = makeAudio()
        audio.play(sound(milliseconds: 60))
        audio.said("Never heard.")
        audio.flushPlayback()
        audio.said("Late.")
        audio.turnOver()
        pass(1, audio)
        XCTAssertEqual(events, [.cut(at: 1_000), .turnOver(at: 1_000)])

        audio.play(sound(milliseconds: 400))
        audio.said("Next.")
        pass(1, audio)
        XCTAssertEqual(told("words"), ["words Next."])
    }

    func testAReadingLastsAsLongAsItsFile() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).wav")
        defer { try? FileManager.default.removeItem(at: url) }
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 2_400))
        buffer.frameLength = 2_400
        try AVAudioFile(forWriting: url, settings: format.settings).write(from: buffer)
        let player = VoiceBenchPlayer()
        var ended = 0
        player.onFinish = { ended += 1 }
        player.load(url) { XCTAssertNil($0) }
        player.play {}
        XCTAssertTrue(player.isPlaying)
        try await waitUntil { ended == 1 }
        XCTAssertFalse(player.isPlaying)
        XCTAssertEqual(player.currentTime, 0.1, accuracy: 0.001)

        player.stop()
        XCTAssertEqual(player.currentTime, 0)
        XCTAssertNil(VoiceBench.podcastPlayer(arguments: ["app"]), "Only a bench run reads aloud without a sound")
        XCTAssertNotNil(VoiceBench.podcastPlayer(arguments: ["app", VoiceBench.argument, "ws://127.0.0.1:9000"]))
    }

    // MARK: Through a session

    func testASessionTellsItsWordsWithTheirSound() async throws {
        let (session, _) = try await makeSession()
        let pcm = sound(milliseconds: 400).base64EncodedString()
        session.receive(Data(#"{"serverContent":{"modelTurn":{"parts":[{"inlineData":{"mimeType":"audio/pcm;rate=24000","data":"\#(pcm)"}}]},"outputTranscription":{"text":"Done."}}}"#.utf8))
        session.receive(Data(#"{"serverContent":{"turnComplete":true}}"#.utf8))
        XCTAssertEqual(events, [.playing(true, at: time), .begins(seconds: 0.4, at: time), .saying("Done.", at: time)])
        let audio = try XCTUnwrap(audio)
        pass(1, audio)
        XCTAssertEqual(told(), ["begins", "saying Done.", "voice", "words Done.", "turnOver"])
    }

    func testWordsTheAppHandsOverItselfAreTold() async throws {
        let (session, clock) = try await makeSession()
        session.receive(Data(#"{"serverContent":{"inputTranscription":{"text":"Hide the sidebar."}}}"#.utf8))
        clock.advance(session.timing.unansweredAfter + 0.1)
        session.tick()
        try await waitUntil { self.events.contains(.handedOver("Hide the sidebar.", at: self.time)) }
    }

    // MARK: Helpers

    private struct Answer: Equatable {
        var id: Int
        var ok: Bool
        var error: String?
    }

    private func answers(_ link: FakeLiveTransport) -> [Answer] {
        link.sent.compactMap { text in
            guard let object = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
                  let id = object["id"] as? Int, let ok = object["ok"] as? Bool else { return nil }
            return Answer(id: id, ok: ok, error: object["error"] as? String)
        }
    }

    private func makeAudio() -> VoiceBenchAudio {
        let audio = VoiceBenchAudio(now: { [unowned self] in time }, runsLoop: false)
        audio.onEvent = { [unowned self] event in
            switch event {
            case .gate: break
            case .rate(let rate, let at): rates.append((at, rate))
            default: events.append(event)
            }
        }
        self.audio = audio
        return audio
    }

    /// What the player told, without its times.
    private func told(_ kind: String = "") -> [String] { events.compactMap { name($0)?.0 }.filter { $0.hasPrefix(kind) } }
    private func when(_ told: String) -> TimeInterval? { events.compactMap(name).first { $0.0 == told }?.1 }
    private func name(_ event: VoiceBenchAudio.Event) -> (String, TimeInterval)? {
        switch event {
        case .begins(_, let at): ("begins", at)
        case .saying(let text, let at): ("saying \(text)", at)
        case .voice(_, let at): ("voice", at)
        case .words(let text, let at): ("words \(text)", at)
        case .turnOver(let at): ("turnOver", at)
        default: nil
        }
    }

    private func pass(_ seconds: TimeInterval, _ audio: VoiceBenchAudio) {
        let start = time
        for step in 1...Int((seconds * 50).rounded()) {
            time = start + Double(step) / 50
            audio.tick()
        }
    }

    private func speech() -> [VoiceBenchAudio.Event] {
        events.filter { if case .speech = $0 { true } else { false } }
    }

    /// Loud, in the middle of the speech band, in syllables as a voice has them.
    private func tone(seconds: Double) -> [Int16] {
        (0..<Int(seconds * VoiceAudioFormat.captureRate)).map { index in
            let t = Double(index) / VoiceAudioFormat.captureRate
            return Int16(8_000 * sin(2 * .pi * 440 * t) * (0.6 + 0.4 * sin(2 * .pi * 4 * t)))
        }
    }

    private func sound(milliseconds: Int) -> Data {
        Data(count: Int(VoiceAudioFormat.playbackRate) * milliseconds / 1000 * 2)
    }

    private func makeSession() async throws -> (VoiceSession, ManualVoiceClock) {
        let audio = makeAudio()
        let clock = ManualVoiceClock()
        let session = VoiceSession(
            configuration: .init(endpoint: .aiStudio, apiKey: "voice-bench"),
            transport: { FakeLiveTransport() },
            audio: audio,
            navigator: navigator,
            clock: clock,
            usage: nil,
            runsLoop: false
        )
        await session.start()
        session.receive(Data(#"{"setupComplete":{}}"#.utf8))
        XCTAssertEqual(session.state, .listening)
        return (session, clock)
    }

    private let navigator = FakeVoiceNavigator()

    private func makeApp(podcasts: URL? = nil) -> AppModel {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        return AppModel(
            store: PersistentStore(fileURL: folder.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            podcastDirectory: podcasts
        )
    }

    private func waitUntil(timeout: TimeInterval = 10, _ condition: () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline, !condition() { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(condition(), "Timed out")
    }
}
