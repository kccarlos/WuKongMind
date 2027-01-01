#if DEBUG
import AVFAudio
import Foundation

/// The microphone and the loudspeaker of the voice bench (`VoiceBench`). A clip goes in at real-time pace through the
/// app's own `FrameChunker` and `CaptureGate`; the model's sound comes out through the app's own `PlaybackQueue`. Only
/// the hardware is missing: the echo canceller, the time-pitch unit and the loudspeaker's delay are not measured.
///
/// It tells the bench what is heard when it is heard, by the playhead of that queue: sound can be with the player long
/// before its turn comes. What the playhead has not reached when the user cuts in is never told.
@MainActor
final class VoiceBenchAudio: VoiceAudioIO {
    enum Event: Equatable {
        /// The first and the last sample of a clip were on the line.
        case speech(clip: String, starts: Bool, at: TimeInterval)
        /// The capture gate opened or closed: only while it is open the model hears anything.
        case gate(open: Bool, at: TimeInterval)
        /// The playhead reaches a piece of sound, this long at normal speed. A cut may still break it off.
        case begins(seconds: TimeInterval, at: TimeInterval)
        /// The words of the sound that has begun.
        case saying(String, at: TimeInterval)
        /// This much of a piece has been heard: all of it, or what was heard before a cut.
        case voice(seconds: TimeInterval, at: TimeInterval)
        /// Words whose sound has been heard to its end.
        case words(String, at: TimeInterval)
        /// The last sound of a turn has been heard.
        case turnOver(at: TimeInterval)
        /// The playback speed changed (`PlaybackRatePolicy`).
        case rate(Double, at: TimeInterval)
        case playing(Bool, at: TimeInterval)
        /// What was queued is dropped.
        case cut(at: TimeInterval)
        /// The app handed the user's words to the Agent itself; no tool call says so.
        case handedOver(String, at: TimeInterval)
    }

    enum Problem: Error, CustomStringConvertible {
        case unknownClip(String), alreadyPlaying, microphoneClosed

        var description: String {
            switch self {
            case .unknownClip(let id): "no clip \(id) is loaded"
            case .alreadyPlaying: "a clip is still playing"
            case .microphoneClosed: "voice never opened the microphone"
            }
        }
    }

    var onEvent: (Event) -> Void = { _ in }
    /// Seconds since 1970, the bench's own clock.
    private let now: () -> TimeInterval
    /// Tests drive `tick` themselves.
    private let runsLoop: Bool
    private var loop: Task<Void, Never>?

    init(now: @escaping () -> TimeInterval = { Date().timeIntervalSince1970 }, runsLoop: Bool = true) {
        self.now = now
        self.runsLoop = runsLoop
    }

    deinit { loop?.cancel() }

    // MARK: The microphone

    private static let frameSeconds = Double(VoiceAudioFormat.frameMilliseconds) / 1000
    private var chunker = FrameChunker()
    private var gate = CaptureGate()
    private var onFrame: (@MainActor (Data) -> Void)?
    private var onGate: (@MainActor (Bool) -> Void)?
    private var isOpen = false
    private var isMuted = false
    private var gateIsOpen = false
    /// Everything up to here has been on the line; nil until voice first opens the microphone.
    private var capturedUntil: TimeInterval?
    private var clips: [String: [Int16]] = [:]
    private var background: [Int16] = []
    private var backgroundAt = 0
    private var noiseSeed: UInt64 = 0x9E37_79B9_7F4A_7C15
    private var speaking: (id: String, samples: [Int16], next: Int, from: TimeInterval, ended: CheckedContinuation<Void, Never>)?

    var isSaying: Bool { speaking != nil }

    func load(_ id: String, samples: [Int16]) { clips[id] = samples }

    /// What is on the line whenever no clip plays, in a loop.
    func setBackground(_ samples: [Int16]) { (background, backgroundAt) = (samples, 0) }

    /// The user says a clip. Returns when it has ended, whether or not anybody listened.
    func say(_ id: String) async throws {
        guard let samples = clips[id] else { throw Problem.unknownClip(id) }
        guard speaking == nil else { throw Problem.alreadyPlaying }
        guard capturedUntil != nil else { throw Problem.microphoneClosed }
        await withCheckedContinuation { speaking = (id, samples, 0, now(), $0) }
    }

    func start(frame: @escaping @MainActor (Data) -> Void, gate: @escaping @MainActor (Bool) -> Void) async throws {
        onFrame = frame
        onGate = gate
        chunker.reset()
        self.gate.reset()
        gateIsOpen = false
        isOpen = true
        capturedUntil = capturedUntil ?? now()
        guard runsLoop, loop == nil else { return }
        loop = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                self?.tick()
                try? await Task.sleep(for: .milliseconds(20))
            }
        }
    }

    func stop() {
        isOpen = false
        flushPlayback()
        chunker.reset()
        gate.reset()
        reportGate(open: false)
        onFrame = nil
        onGate = nil
    }

    func setMuted(_ muted: Bool) {
        isMuted = muted
        chunker.reset()
        gate.reset()
        reportGate(open: false)
    }

    /// The line goes on after voice has closed: the user talks, and nobody hears it.
    private func capture(until end: TimeInterval) {
        while let from = capturedUntil, from + Self.frameSeconds <= end + 1e-6 {
            capturedUntil = from + Self.frameSeconds
            let samples = nextFrame(from: from)
            guard isOpen, !isMuted else { continue }
            for frame in chunker.push(samples) {
                let out = gate.push(frame)
                if let transition = out.transition { reportGate(open: transition == .opened) }
                for send in out.send { onFrame?(send.pcm16LEData) }
            }
        }
    }

    private func nextFrame(from start: TimeInterval) -> [Int16] {
        // The line can be behind when the app was busy. Nobody has spoken before they began to.
        guard var clip = speaking, start >= clip.from - 1e-6 else { return quiet(VoiceAudioFormat.frameSamples) }
        if clip.next == 0 { onEvent(.speech(clip: clip.id, starts: true, at: start)) }
        let end = min(clip.samples.count, clip.next + VoiceAudioFormat.frameSamples)
        let piece = Array(clip.samples[clip.next..<end])
        clip.next = end
        speaking = clip
        if end == clip.samples.count {
            speaking = nil
            onEvent(.speech(clip: clip.id, starts: false, at: start + Double(piece.count) / VoiceAudioFormat.captureRate))
            clip.ended.resume()
        }
        return piece + quiet(VoiceAudioFormat.frameSamples - piece.count)
    }

    /// The background, else what a real microphone gives in a quiet room: never digital zero.
    private func quiet(_ count: Int) -> [Int16] {
        guard count > 0 else { return [] }
        guard !background.isEmpty else { return Array([Int16](pcm16LE: ComfortNoise.frame(seed: &noiseSeed)).prefix(count)) }
        return (0..<count).map { _ in
            defer { backgroundAt = (backgroundAt + 1) % background.count }
            return background[backgroundAt]
        }
    }

    private func reportGate(open: Bool) {
        guard open != gateIsOpen else { return }
        gateIsOpen = open
        onEvent(.gate(open: open, at: now()))
        onGate?(open)
    }

    // MARK: The player

    private var queue = PlaybackQueue(profile: .gemini)
    private var hold = SpeakingHold()
    private var isAudible = false
    private var toldRate = 1.0
    /// What the player has and the playhead has not passed yet, in order. Only the first one can have begun.
    private var line: [(id: Int, seconds: TimeInterval)] = []
    /// The queue numbers its chunks from 1, in order. These are the last ones that arrived, began, ended and were cut.
    private var (arrived, begun, ended, cut) = (0, 0, 0, 0)
    /// Told when the chunk begins or ends.
    private var cues: [(chunk: Int, whenItEnds: Bool, event: (TimeInterval) -> Event)] = []

    var headphonesConnected: Bool { false }
    var isPlaying: Bool { hold.update(playing: queue.phase != .idle, now: now()) }

    func play(_ pcm: Data) {
        let samples = [Int16](pcm16LE: pcm)
        guard !samples.isEmpty else { return }
        let time = now()
        follow(until: time)
        arrived += 1
        schedule(queue.push(samples, now: time), at: time)
    }

    func flushPlayback() {
        let time = now()
        follow(until: time)
        if let piece = line.first, begun == piece.id, let end = firstEndsAt {
            let heard = piece.seconds - (end - time) * queue.rate
            if heard > 1e-6 { onEvent(.voice(seconds: heard, at: time)) }
        }
        (line, cues) = ([], [])
        (begun, ended, cut) = (arrived, arrived, arrived)
        guard queue.flush() else { return }
        hold.reset()
        onEvent(.cut(at: time))
        if isAudible {
            isAudible = false
            onEvent(.playing(false, at: time))
        }
        tellRate(at: time)
    }

    /// The model's words, right after the sound they came with. Without any, as after a cut, they wait for the next sound.
    func said(_ words: String) {
        let chunk = arrived > cut ? arrived : arrived + 1
        tell(chunk, whenItEnds: false) { .saying(words, at: $0) }
        tell(chunk, whenItEnds: true) { .words(words, at: $0) }
    }

    func turnOver() {
        cues.removeAll { $0.chunk > arrived } // no sound came for these words
        tell(arrived, whenItEnds: true) { .turnOver(at: $0) }
    }

    func handedOver(_ words: String) { onEvent(.handedOver(words, at: now())) }

    /// Every 20 ms, as the real engine steers.
    func tick() {
        let time = now()
        capture(until: time)
        follow(until: time)
        schedule(queue.tick(now: time), at: time)
        queue.steer(now: time)
        tellRate(at: time)
    }

    private func tell(_ chunk: Int, whenItEnds: Bool, _ event: @escaping (TimeInterval) -> Event) {
        if chunk <= (whenItEnds ? ended : begun) { onEvent(event(now())) } else { cues.append((chunk, whenItEnds, event)) }
    }

    private func schedule(_ chunks: [PlaybackQueue.Chunk], at time: TimeInterval) {
        guard !chunks.isEmpty else { return }
        line += chunks.map { ($0.id, Double($0.frameCount) / VoiceAudioFormat.playbackRate) }
        if !isAudible {
            isAudible = true
            onEvent(.playing(true, at: time))
        }
        follow(until: time)
    }

    /// Tells what the playhead has passed, at the time it did. Before the queue moves on: its rate is the one that held
    /// since the last look, and it forgets the playhead when it runs dry.
    private func follow(until time: TimeInterval) {
        while let piece = line.first, let end = firstEndsAt {
            if begun < piece.id {
                let start = end - piece.seconds / queue.rate
                guard start <= time + 1e-6 else { return }
                begun = piece.id
                onEvent(.begins(seconds: piece.seconds, at: start))
                cue(piece.id, whenItEnds: false, at: start)
            }
            guard end <= time + 1e-6 else { return }
            line.removeFirst()
            ended = piece.id
            onEvent(.voice(seconds: piece.seconds, at: end))
            cue(piece.id, whenItEnds: true, at: end)
        }
        noteDrain(at: time)
    }

    /// When the playhead reaches the end of the first piece in line, at the present rate.
    private var firstEndsAt: TimeInterval? {
        queue.playheadEndsAt.map { $0 - line.dropFirst().reduce(0) { $0 + $1.seconds } / queue.rate }
    }

    private func cue(_ chunk: Int, whenItEnds: Bool, at time: TimeInterval) {
        let due = cues.filter { $0.chunk <= chunk && $0.whenItEnds == whenItEnds }
        cues.removeAll { $0.chunk <= chunk && $0.whenItEnds == whenItEnds }
        for each in due { onEvent(each.event(time)) }
    }

    /// The player ran dry: silence began when its last sample was played, not when somebody looked.
    private func noteDrain(at time: TimeInterval) {
        guard isAudible, line.isEmpty, let end = queue.playheadEndsAt, end <= time + 1e-6 else { return }
        isAudible = false
        onEvent(.playing(false, at: end))
    }

    private func tellRate(at time: TimeInterval) {
        guard queue.rate != toldRate else { return }
        toldRate = queue.rate
        onEvent(.rate(toldRate, at: time))
    }
}

/// Plays a read-aloud file for as long as it lasts, without a sound.
@MainActor
final class VoiceBenchPlayer: PodcastAudioPlayback {
    var onFinish: (() -> Void)?
    private var length: TimeInterval = 0
    private var place: TimeInterval = 0
    private var startedAt: Date?
    private var ending: Task<Void, Never>?

    var isPlaying: Bool { startedAt != nil }
    var rate = ReadAloudSpeed.normal {
        // Keeps the place reached at the old speed.
        willSet { place = currentTime; if isPlaying { startedAt = Date() } }
        didSet { if isPlaying, rate != oldValue { currentTime = place } }
    }
    var currentTime: TimeInterval {
        get { min(length, place + (startedAt.map { Date().timeIntervalSince($0) * rate } ?? 0)) }
        set {
            let wasPlaying = isPlaying
            pause()
            place = newValue
            if wasPlaying { play {} }
        }
    }

    func load(_ url: URL, done: @escaping @MainActor (Error?) -> Void) {
        stop()
        do {
            let file = try AVAudioFile(forReading: url)
            length = Double(file.length) / file.fileFormat.sampleRate
            done(nil)
        } catch { done(error) }
    }

    func play(done: @escaping @MainActor () -> Void) {
        startedAt = Date()
        let left = (length - place) / rate
        ending = Task { [weak self] in
            try? await Task.sleep(for: .seconds(left))
            guard !Task.isCancelled, let self else { return }
            self.pause()
            self.onFinish?()
        }
        done()
    }

    func pause() {
        place = currentTime
        startedAt = nil
        ending?.cancel()
        ending = nil
    }

    func stop() {
        pause()
        place = 0
    }
}
#endif
