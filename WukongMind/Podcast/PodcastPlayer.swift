import AVFoundation
import Combine
import Foundation
import MediaPlayer

// MARK: - Player
//
// Plays an episode's chapter files one after another (or a read-aloud),
// separate from voice chat: the audio session is `.playback` /
// `.spokenAudio`, never `.voiceChat`, so the microphone stays off and the
// audio keeps playing in the background (`UIBackgroundModes: audio`).
//
// - `PodcastTimeline`: the chapters as one timeline (skips of 15 s cross
//   chapter boundaries; next / previous chapter).
// - `PodcastPlayer`: state, position, chapter navigation, interruptions and
//   route changes, the hand-over to a voice session and back, the
//   remembered position. The audio, the audio session and Now Playing are
//   behind protocols, so tests drive it with fakes.

struct PodcastPlaylist: Equatable {
    struct Item: Equatable, Identifiable {
        var id: String
        var title: String
        /// Nil until the chapter's audio is made.
        var url: URL?
        var duration: TimeInterval?

        var isReady: Bool { url != nil && duration != nil }
    }

    /// The "read-aloud:…" id; positions are remembered by it.
    var id: String
    var title: String
    var items: [Item]
    /// More chapters are still being made.
    var isGrowing = false
}

/// The chapters as one timeline. Only chapters with audio count; the
/// position never moves into one that isn't made yet.
struct PodcastTimeline: Equatable {
    var durations: [TimeInterval?]

    struct Position: Equatable {
        var chapter: Int
        var time: TimeInterval
    }

    var total: TimeInterval { durations.compactMap { $0 }.reduce(0, +) }

    func offset(of chapter: Int) -> TimeInterval {
        durations.prefix(max(0, min(chapter, durations.count))).compactMap { $0 }.reduce(0, +)
    }

    func elapsed(_ position: Position) -> TimeInterval {
        offset(of: position.chapter) + position.time
    }

    func isReady(_ chapter: Int) -> Bool {
        durations.indices.contains(chapter) && durations[chapter] != nil
    }

    /// Moves by `delta` seconds, across chapter boundaries, clamped to the
    /// start and to the end of the last chapter with audio.
    func skip(_ delta: TimeInterval, from position: Position) -> Position {
        var chapter = position.chapter
        var time = position.time + delta
        while time < 0 {
            guard chapter > 0, let previous = durations[chapter - 1] else { return Position(chapter: chapter, time: 0) }
            chapter -= 1
            time += previous
        }
        while let duration = durations[safe: chapter] ?? nil, time >= duration {
            guard isReady(chapter + 1) else { return Position(chapter: chapter, time: max(0, duration - 0.5)) }
            time -= duration
            chapter += 1
        }
        return Position(chapter: chapter, time: time)
    }

    /// Previous chapter, or the start of this one after its first 3 s.
    func previousChapter(from position: Position) -> Position {
        if position.time > 3 || position.chapter == 0 { return Position(chapter: position.chapter, time: 0) }
        return Position(chapter: position.chapter - 1, time: 0)
    }

    func nextChapter(from position: Position) -> Position? {
        position.chapter + 1 < durations.count ? Position(chapter: position.chapter + 1, time: 0) : nil
    }

    /// The position at `elapsed` seconds from the start.
    func position(atElapsed elapsed: TimeInterval) -> Position {
        var remaining = max(0, elapsed)
        for (index, duration) in durations.enumerated() {
            guard let duration else { return Position(chapter: index, time: 0) }
            if remaining < duration { return Position(chapter: index, time: remaining) }
            remaining -= duration
        }
        let last = max(0, durations.count - 1)
        return Position(chapter: last, time: max(0, ((durations[safe: last] ?? nil) ?? 0) - 0.5))
    }
}

/// One chapter file at a time.
@MainActor
protocol PodcastAudioPlayback: AnyObject {
    /// Loads a file; `done` gets the error, or nil when it is ready to play.
    func load(_ url: URL, done: @escaping @MainActor (Error?) -> Void)
    /// Plays the loaded file; `done` once it runs.
    func play(done: @escaping @MainActor () -> Void)
    func pause()
    func stop()
    /// Seconds into the file, whatever the speed.
    var currentTime: TimeInterval { get set }
    /// The speed: 1 is normal.
    var rate: Double { get set }
    var isPlaying: Bool { get }
    /// The loaded file played to its end.
    var onFinish: (() -> Void)? { get set }
}

@MainActor
protocol PodcastAudioSessioning: AnyObject {
    /// `.playback` / `.spokenAudio`, active; `done` gets the error, or nil.
    func activateForPlayback(done: @escaping @MainActor (Error?) -> Void)
    func deactivate()
    /// The output is a hands-free (HFP) route: AirPods while a microphone
    /// session still holds them.
    var routeIsHandsFree: Bool { get }
}

/// The lock screen, Control Center and AirPods.
@MainActor
protocol PodcastNowPlayingCenter: AnyObject {
    func attach(_ player: PodcastPlayer)
    func update(_ info: PodcastNowPlayingInfo?)
}

struct PodcastNowPlayingInfo: Equatable {
    var title: String
    var chapterTitle: String
    var chapter: Int
    var chapterCount: Int
    var duration: TimeInterval
    var elapsed: TimeInterval
    var isPlaying: Bool
    /// The chosen speed, also while paused.
    var rate: Double = 1
}

/// Where each playlist was left, across launches.
final class PodcastPositionStore {
    private let defaults: UserDefaults
    private static let key = "podcast.positions"
    static let kept = 12

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    func position(for id: String) -> PodcastTimeline.Position? {
        guard let saved = all[id] as? [Double], saved.count >= 2 else { return nil }
        return PodcastTimeline.Position(chapter: Int(saved[0]), time: saved[1])
    }

    func save(_ position: PodcastTimeline.Position, for id: String) {
        var positions = all
        positions[id] = [Double(position.chapter), position.time, Date().timeIntervalSince1970]
        if positions.count > Self.kept {
            let oldest = positions.sorted { (($0.value as? [Double])?[safe: 2] ?? 0) < (($1.value as? [Double])?[safe: 2] ?? 0) }
            for entry in oldest.prefix(positions.count - Self.kept) { positions[entry.key] = nil }
        }
        defaults.set(positions, forKey: Self.key)
    }

    func remove(_ id: String) {
        var positions = all
        positions[id] = nil
        defaults.set(positions, forKey: Self.key)
    }

    private var all: [String: Any] { defaults.dictionary(forKey: Self.key) ?? [:] }
}

@MainActor
final class PodcastPlayer: ObservableObject {
    enum State: Equatable {
        case idle
        case playing
        case paused
        /// Playing, but the next chapter's audio isn't made yet.
        case waiting
    }

    @Published private(set) var playlist: PodcastPlaylist?
    @Published private(set) var state: State = .idle
    @Published private(set) var chapterIndex = 0
    /// Seconds into the current chapter (refreshed twice a second).
    @Published private(set) var time: TimeInterval = 0
    /// Paused for a voice session ("Ask about this"); resumes when it ends.
    @Published private(set) var isSuspendedForVoice = false
    /// The last audio failure, for the mini player.
    @Published private(set) var failure: String?

    /// The speed; `AppSettings.readAloudSpeed` sets it.
    @Published var rate = ReadAloudSpeed.normal {
        didSet {
            guard rate != oldValue else { return }
            audio.rate = rate
            syncTime()
            publishNowPlaying()
        }
    }
    /// The minutes the running sleep timer was set to; nil without one.
    @Published private(set) var sleepMinutes: Int?
    /// How the sleep timer waits (tests end it by hand).
    var sleepTimerWait: @MainActor (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    private var sleepTimer: Task<Void, Never>?
    /// How often the timer has ended a reading: `resumeAfterVoice` sees that it did so while it waited.
    private var sleepTimerEnds = 0

    /// Remote "play" is refused while this says so (a voice session is on).
    var blocksRemotePlay: () -> Bool = { false }
    /// How long `resumeAfterVoice` waits for AirPods to leave hands-free.
    var routeSettleLimit: Duration = .seconds(2)
    var routeSettleStep: Duration = .milliseconds(100)

    private let audio: PodcastAudioPlayback
    private let session: PodcastAudioSessioning
    private let positions: PodcastPositionStore
    private let nowPlaying: PodcastNowPlayingCenter?
    private var loadedChapter: Int?
    /// The start being made (session, file, play): anything that stops or replaces it takes it away,
    /// so a pause wins over audio that comes up late.
    private var starting: UUID?
    private var wasPlayingBeforeVoice = false
    private var wasPlayingBeforeInterruption = false
    private var ticker: Timer?
    private var lastSavedAt = Date.distantPast
    static let saveInterval: TimeInterval = 5

    init(
        audio: PodcastAudioPlayback,
        session: PodcastAudioSessioning,
        positions: PodcastPositionStore = PodcastPositionStore(),
        nowPlaying: PodcastNowPlayingCenter? = nil
    ) {
        self.audio = audio
        self.session = session
        self.positions = positions
        self.nowPlaying = nowPlaying
        audio.onFinish = { [weak self] in self?.chapterFinished() }
        nowPlaying?.attach(self)
    }

    /// In-memory player for the unit-test host: keeps playlist, chapter and
    /// state transitions intact without touching `AVAudioPlayer`,
    /// `AVAudioSession`, `MPNowPlayingInfoCenter`, or `UserDefaults.standard`.
    static func makeForTesting() -> PodcastPlayer {
        let suite = "wukong.podcast.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite) ?? .standard
        return PodcastPlayer(
            audio: DisabledPodcastAudio(),
            session: DisabledPodcastAudioSession(),
            positions: PodcastPositionStore(defaults: defaults),
            nowPlaying: nil
        )
    }

    var timeline: PodcastTimeline {
        PodcastTimeline(durations: playlist?.items.map { $0.isReady ? $0.duration : nil } ?? [])
    }

    var position: PodcastTimeline.Position {
        PodcastTimeline.Position(chapter: chapterIndex, time: time)
    }

    var isActive: Bool { state == .playing || state == .waiting }
    var currentItem: PodcastPlaylist.Item? { playlist?.items[safe: chapterIndex] }
    /// The current piece is made: a skip has somewhere to go from.
    var canSkip: Bool { timeline.isReady(chapterIndex) }

    // MARK: Playlist

    /// Shows a playlist, at its remembered position (or a given chapter).
    func load(_ playlist: PodcastPlaylist, chapter: Int? = nil, autoplay: Bool = false) {
        if self.playlist?.id == playlist.id {
            update(playlist)
            if let chapter { select(PodcastTimeline.Position(chapter: chapter, time: 0)) }
            if autoplay { play() }
            return
        }
        savePosition()
        stopAudio()
        // The timer was set for the reading that ends here.
        setSleepTimer(minutes: nil)
        self.playlist = playlist
        let saved = positions.position(for: playlist.id)
        let start = chapter.map { PodcastTimeline.Position(chapter: $0, time: 0) }
            ?? saved.flatMap { $0.chapter < playlist.items.count ? $0 : nil }
            ?? PodcastTimeline.Position(chapter: 0, time: 0)
        chapterIndex = start.chapter
        time = start.time
        state = .paused
        failure = nil
        publishNowPlaying()
        if autoplay { play() }
    }

    /// The same playlist with more chapters made (or durations known).
    func update(_ playlist: PodcastPlaylist) {
        guard self.playlist?.id == playlist.id else { return }
        let previous = self.playlist
        self.playlist = playlist
        if previous?.items[safe: chapterIndex]?.url != playlist.items[safe: chapterIndex]?.url {
            loadedChapter = nil
            if state == .waiting { starting = nil }
        }
        if state == .waiting, starting == nil, timeline.isReady(chapterIndex) {
            startCurrent()
        }
        publishNowPlaying()
    }

    /// Ends playback and forgets the playlist (its episode was deleted).
    func unload(forgettingPosition: Bool = false) {
        if let id = playlist?.id {
            if forgettingPosition { positions.remove(id) } else { savePosition() }
        }
        stopAudio()
        setSleepTimer(minutes: nil)
        playlist = nil
        state = .idle
        chapterIndex = 0
        time = 0
        isSuspendedForVoice = false
        nowPlaying?.update(nil)
        session.deactivate()
    }

    // MARK: Transport

    func play() {
        guard playlist != nil, !isSuspendedForVoice else { return }
        // At the very end: from the top.
        if let items = playlist?.items, chapterIndex == items.count - 1, let duration = items.last?.duration,
           time >= duration - 0.6, !(playlist?.isGrowing ?? false) {
            chapterIndex = 0
            time = 0
            loadedChapter = nil
        }
        guard timeline.isReady(chapterIndex) else {
            state = .waiting
            publishNowPlaying()
            return
        }
        startCurrent()
    }

    func pause() {
        guard isActive else { return }
        if loadedChapter != nil, starting == nil { time = audio.currentTime }
        starting = nil
        audio.pause()
        state = .paused
        stopTicker()
        savePosition()
        publishNowPlaying()
    }

    func toggle() {
        isActive ? pause() : play()
    }

    func skip(by delta: TimeInterval) {
        guard playlist != nil else { return }
        syncTime()
        select(timeline.skip(delta, from: position))
    }

    func nextChapter() {
        syncTime()
        guard let next = timeline.nextChapter(from: position) else { return }
        select(next)
    }

    func previousChapter() {
        syncTime()
        select(timeline.previousChapter(from: position))
    }

    func playChapter(_ index: Int) {
        guard playlist?.items.indices.contains(index) == true else { return }
        select(PodcastTimeline.Position(chapter: index, time: 0))
        if !isActive { play() }
    }

    /// A position on the whole timeline (the lock screen's scrubber).
    func seek(toElapsed elapsed: TimeInterval) {
        select(timeline.position(atElapsed: elapsed))
    }

    // MARK: Sleep timer

    /// Pauses after `minutes`; nil ends the timer. A new one replaces the last.
    func setSleepTimer(minutes: Int?) {
        sleepTimer?.cancel()
        sleepTimer = nil
        sleepMinutes = minutes
        guard let minutes else { return }
        let wait = sleepTimerWait
        sleepTimer = Task { [weak self] in
            guard (try? await wait(.seconds(minutes * 60))) != nil, !Task.isCancelled, let self else { return }
            sleepTimer = nil
            sleepMinutes = nil
            sleepTimerEnds += 1
            pause()
            // A call or a voice session that ends later does not start it again.
            wasPlayingBeforeInterruption = false
            wasPlayingBeforeVoice = false
        }
    }

    // MARK: Events

    /// A call or Siri took the audio; resumes if iOS says it may.
    func interruptionBegan() {
        wasPlayingBeforeInterruption = isActive
        if isActive { pause() }
    }

    func interruptionEnded(shouldResume: Bool) {
        defer { wasPlayingBeforeInterruption = false }
        guard shouldResume, wasPlayingBeforeInterruption, !isSuspendedForVoice else { return }
        play()
    }

    /// Headphones unplugged (or a Bluetooth route gone): pause, as every
    /// audio app does. Other route changes (the voice hand-over's category
    /// change) don't pause.
    func outputDeviceLost() {
        pause()
    }

    /// "Ask about this": pause before the voice session takes the audio.
    func suspendForVoice() {
        guard !isSuspendedForVoice else { return }
        wasPlayingBeforeVoice = isActive
        pause()
        stopAudio()
        isSuspendedForVoice = true
    }

    /// The voice session ended: back to `.playback`, wait for the route to
    /// leave hands-free (AirPods go HFP → A2DP when the microphone closes),
    /// then reload the chapter, so it plays on that route at normal
    /// quality, and continue where it was.
    func resumeAfterVoice() async {
        guard isSuspendedForVoice else { return }
        isSuspendedForVoice = false
        guard wasPlayingBeforeVoice else {
            publishNowPlaying()
            return
        }
        wasPlayingBeforeVoice = false
        let timerEnds = sleepTimerEnds
        await withCheckedContinuation { continuation in
            session.activateForPlayback { _ in continuation.resume() }
        }
        var waited: Duration = .zero
        while session.routeIsHandsFree, waited < routeSettleLimit {
            try? await Task.sleep(for: routeSettleStep)
            waited += routeSettleStep
        }
        guard !isSuspendedForVoice, playlist != nil, timerEnds == sleepTimerEnds else { return }
        loadedChapter = nil
        play()
    }

    /// Saves where the playlist is (also on going to the background).
    func savePosition() {
        guard let id = playlist?.id else { return }
        syncTime()
        positions.save(position, for: id)
        lastSavedAt = Date()
    }

    // MARK: Private

    private func select(_ target: PodcastTimeline.Position) {
        let wasActive = isActive
        chapterIndex = target.chapter
        time = target.time
        if wasActive {
            if timeline.isReady(target.chapter) {
                startCurrent()
            } else {
                starting = nil
                audio.pause()
                state = .waiting
            }
        } else if loadedChapter == target.chapter {
            audio.currentTime = target.time
        } else {
            loadedChapter = nil
        }
        savePosition()
        publishNowPlaying()
    }

    private func startCurrent() {
        guard let item = currentItem, let url = item.url else {
            state = .waiting
            return
        }
        let start = UUID()
        starting = start
        if state != .playing { state = .waiting }
        failure = nil
        session.activateForPlayback { [weak self] error in
            guard let self, starting == start else { return }
            if let error { return startFailed(error) }
            if loadedChapter == chapterIndex { return playLoaded(start) }
            audio.load(url) { [weak self] error in
                guard let self, starting == start else { return }
                if let error { return startFailed(error) }
                loadedChapter = chapterIndex
                playLoaded(start)
            }
        }
        publishNowPlaying()
    }

    private func playLoaded(_ start: UUID) {
        audio.currentTime = time
        audio.rate = rate
        audio.play { [weak self] in
            guard let self, starting == start else { return }
            starting = nil
            state = .playing
            startTicker()
            publishNowPlaying()
        }
    }

    private func startFailed(_ error: Error) {
        starting = nil
        stopTicker()
        audio.pause()
        state = .paused
        failure = error.localizedDescription
        publishNowPlaying()
    }

    private func chapterFinished() {
        guard let playlist else { return }
        stopTicker()
        let next = chapterIndex + 1
        if next < playlist.items.count {
            chapterIndex = next
            time = 0
            loadedChapter = nil
            if timeline.isReady(next) { startCurrent() } else { state = .waiting }
        } else if playlist.isGrowing {
            time = currentItem?.duration ?? time
            state = .waiting
        } else {
            time = currentItem?.duration ?? time
            state = .paused
        }
        savePosition()
        publishNowPlaying()
    }

    private func stopAudio() {
        stopTicker()
        starting = nil
        audio.stop()
        loadedChapter = nil
    }

    private func syncTime() {
        if state == .playing, starting == nil, loadedChapter == chapterIndex { time = audio.currentTime }
    }

    private func startTicker() {
        guard ticker == nil else { return }
        ticker = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
    }

    private func stopTicker() {
        ticker?.invalidate()
        ticker = nil
    }

    private func tick() {
        guard state == .playing, starting == nil else { return }
        time = audio.currentTime
        if Date().timeIntervalSince(lastSavedAt) >= Self.saveInterval { savePosition() }
        publishNowPlaying()
    }

    private func publishNowPlaying() {
        guard let nowPlaying else { return }
        guard let playlist else {
            nowPlaying.update(nil)
            return
        }
        nowPlaying.update(PodcastNowPlayingInfo(
            title: playlist.title,
            chapterTitle: currentItem?.title ?? "",
            chapter: chapterIndex,
            chapterCount: playlist.items.count,
            duration: timeline.total,
            elapsed: timeline.elapsed(position),
            isPlaying: state == .playing,
            rate: rate
        ))
    }
}

// MARK: - System implementations

/// Where the read-aloud's audio calls run, one after another in the order they were asked for: they
/// wait for the system's audio server, and on the main thread a slow answer freezes the whole app.
enum PodcastAudioQueue {
    static let queue = DispatchQueue(label: "io.github.kccarlos.wukongmind.podcast-audio", qos: .userInitiated)

    /// Runs `work` on the queue, then `done` with its error on the main actor.
    static func run(_ work: @escaping () throws -> Void, done: @escaping @MainActor (Error?) -> Void = { _ in }) {
        queue.async {
            let failure = Result(catching: work).failure
            DispatchQueue.main.async { MainActor.assumeIsolated { done(failure) } }
        }
    }

    /// Returns once everything asked for so far is done: before the microphone takes the audio session.
    static func drained() async {
        await withCheckedContinuation { continuation in queue.async { continuation.resume() } }
    }
}

/// `AVAudioPlayer`, one chapter file at a time, driven on `PodcastAudioQueue`.
@MainActor
final class SystemPodcastAudio: NSObject, PodcastAudioPlayback, AVAudioPlayerDelegate {
    private var player: AVAudioPlayer?
    var onFinish: (() -> Void)?

    private var loadID = 0

    func load(_ url: URL, done: @escaping @MainActor (Error?) -> Void) {
        stop()
        let id = loadID
        let made: AVAudioPlayer
        do {
            made = try AVAudioPlayer(contentsOf: url)
        } catch {
            return done(error)
        }
        made.delegate = self
        PodcastAudioQueue.run({
            // Only before it is prepared; then the speed can change while it plays.
            made.enableRate = true
            made.prepareToPlay()
        }, done: { [weak self] _ in
            // Stopped or replaced meanwhile: this file is not wanted any more.
            guard let self, id == loadID else { return }
            player = made
            done(nil)
        })
    }

    func play(done: @escaping @MainActor () -> Void) {
        let player = self.player
        PodcastAudioQueue.run({ player?.play() }, done: { _ in done() })
    }

    func pause() {
        let player = self.player
        PodcastAudioQueue.run { player?.pause() }
    }

    func stop() {
        loadID += 1
        let player = self.player
        self.player = nil
        PodcastAudioQueue.run { player?.stop() }
    }

    var currentTime: TimeInterval {
        get { player?.currentTime ?? 0 }
        set {
            let player = self.player
            PodcastAudioQueue.run { player?.currentTime = newValue }
        }
    }

    var rate = ReadAloudSpeed.normal {
        didSet {
            let player = self.player, rate = Float(self.rate)
            PodcastAudioQueue.run { player?.rate = rate }
        }
    }

    var isPlaying: Bool { player?.isPlaying ?? false }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor [weak self] in self?.onFinish?() }
    }
}

/// The shared `AVAudioSession` in `.playback` / `.spokenAudio`, and the
/// interruptions and route changes, passed to the player.
@MainActor
final class SystemPodcastAudioSession: PodcastAudioSessioning {
    weak var player: PodcastPlayer?
    /// True only while `VoiceAudioEngine` is running and owns `.playAndRecord` /
    /// `.voiceChat`; once voice stops, `activateForPlayback()` restores
    /// `.playback` / `.spokenAudio`.
    private let isVoiceSessionActive: () -> Bool
    private var observers: [NSObjectProtocol] = []

    init(isVoiceSessionActive: @escaping () -> Bool = { VoiceAudioEngine.hasActiveSession }) {
        self.isVoiceSessionActive = isVoiceSessionActive
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            MainActor.assumeIsolated { self?.interruption(note) }
        })
        observers.append(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] note in
            MainActor.assumeIsolated { self?.routeChanged(note) }
        })
    }

    deinit {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
    }

    func activateForPlayback(done: @escaping @MainActor (Error?) -> Void) {
        let isVoiceSessionActive = self.isVoiceSessionActive
        PodcastAudioQueue.run({
            guard !isVoiceSessionActive() else { return }
            let session = AVAudioSession.sharedInstance()
            if session.category != .playback || session.mode != .spokenAudio {
                try session.setCategory(.playback, mode: .spokenAudio, options: [])
            }
            try session.setActive(true)
        }, done: done)
    }

    func deactivate() {
        let isVoiceSessionActive = self.isVoiceSessionActive
        PodcastAudioQueue.run {
            guard !isVoiceSessionActive() else { return }
            try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    var routeIsHandsFree: Bool {
        AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .bluetoothHFP }
    }

    private func interruption(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw)
        else {
            return
        }
        switch type {
        case .began:
            player?.interruptionBegan()
        case .ended:
            let options = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt).map(AVAudioSession.InterruptionOptions.init) ?? []
            player?.interruptionEnded(shouldResume: options.contains(.shouldResume))
        @unknown default:
            break
        }
    }

    private func routeChanged(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable
        else {
            return
        }
        player?.outputDeviceLost()
    }
}

/// `MPNowPlayingInfoCenter` and `MPRemoteCommandCenter`: title, chapter,
/// duration and elapsed time; play/pause, ±15 s, next/previous chapter and
/// the scrubber, on the lock screen, in Control Center and on AirPods.
@MainActor
final class SystemPodcastNowPlaying: PodcastNowPlayingCenter {
    private weak var player: PodcastPlayer?
    private var registered = false

    func attach(_ player: PodcastPlayer) {
        self.player = player
    }

    func update(_ info: PodcastNowPlayingInfo?) {
        let center = MPNowPlayingInfoCenter.default()
        guard let info else {
            center.nowPlayingInfo = nil
            center.playbackState = .stopped
            setCommandsEnabled(false)
            return
        }
        registerIfNeeded()
        setCommandsEnabled(true)
        center.nowPlayingInfo = Self.nowPlayingInfo(info)
        center.playbackState = info.isPlaying ? .playing : .paused
    }

    /// The times are the recording's; the rate tells the lock screen how fast they go by.
    static func nowPlayingInfo(_ info: PodcastNowPlayingInfo) -> [String: Any] {
        [
            MPMediaItemPropertyTitle: info.title,
            MPMediaItemPropertyArtist: info.chapterTitle,
            MPMediaItemPropertyAlbumTitle: "WukongMind",
            MPMediaItemPropertyPlaybackDuration: info.duration,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: info.elapsed,
            MPNowPlayingInfoPropertyPlaybackRate: info.isPlaying ? info.rate : 0.0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: info.rate,
            MPNowPlayingInfoPropertyChapterNumber: info.chapter,
            MPNowPlayingInfoPropertyChapterCount: info.chapterCount,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue
        ]
    }

    private func registerIfNeeded() {
        guard !registered else { return }
        registered = true
        let commands = MPRemoteCommandCenter.shared()
        commands.skipForwardCommand.preferredIntervals = [15]
        commands.skipBackwardCommand.preferredIntervals = [15]
        commands.playCommand.addTarget { [weak self] _ in
            MainActor.assumeIsolated {
                guard let player = self?.player, !player.blocksRemotePlay() else { return .commandFailed }
                player.play()
                return .success
            }
        }
        commands.pauseCommand.addTarget { [weak self] _ in
            MainActor.assumeIsolated {
                self?.player?.pause()
                return .success
            }
        }
        commands.togglePlayPauseCommand.addTarget { [weak self] _ in
            MainActor.assumeIsolated {
                guard let player = self?.player else { return .commandFailed }
                if !player.isActive, player.blocksRemotePlay() { return .commandFailed }
                player.toggle()
                return .success
            }
        }
        commands.skipForwardCommand.addTarget { [weak self] _ in
            MainActor.assumeIsolated {
                self?.player?.skip(by: 15)
                return .success
            }
        }
        commands.skipBackwardCommand.addTarget { [weak self] _ in
            MainActor.assumeIsolated {
                self?.player?.skip(by: -15)
                return .success
            }
        }
        commands.nextTrackCommand.addTarget { [weak self] _ in
            MainActor.assumeIsolated {
                self?.player?.nextChapter()
                return .success
            }
        }
        commands.previousTrackCommand.addTarget { [weak self] _ in
            MainActor.assumeIsolated {
                self?.player?.previousChapter()
                return .success
            }
        }
        commands.changePlaybackPositionCommand.addTarget { [weak self] event in
            MainActor.assumeIsolated {
                guard let event = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
                self?.player?.seek(toElapsed: event.positionTime)
                return .success
            }
        }
    }

    private func setCommandsEnabled(_ enabled: Bool) {
        let commands = MPRemoteCommandCenter.shared()
        for command in [
            commands.playCommand, commands.pauseCommand, commands.togglePlayPauseCommand,
            commands.skipForwardCommand, commands.skipBackwardCommand,
            commands.nextTrackCommand, commands.previousTrackCommand, commands.changePlaybackPositionCommand
        ] as [MPRemoteCommand] {
            command.isEnabled = enabled
        }
    }
}

/// Unit-test host playback: tracks state in memory without `AVAudioPlayer` or
/// `AudioQueue` (headless macOS CI VMs have no audio output device and can
/// block `@MainActor` inside `-[AVAudioPlayer prepareToPlay]` /
/// `AQIONodeManager::_FindAQIONode`).
@MainActor
final class DisabledPodcastAudio: PodcastAudioPlayback {
    var onFinish: (() -> Void)?
    var currentTime: TimeInterval = 0
    var rate = ReadAloudSpeed.normal
    private(set) var isPlaying = false

    func load(_ url: URL, done: @escaping @MainActor (Error?) -> Void) {
        currentTime = 0
        let exists = FileManager.default.fileExists(atPath: url.path)
        done(exists ? nil : CocoaError(.fileNoSuchFile, userInfo: [NSFilePathErrorKey: url.path]))
    }

    func play(done: @escaping @MainActor () -> Void) {
        isPlaying = true
        done()
    }
    func pause() { isPlaying = false }

    func stop() {
        isPlaying = false
        currentTime = 0
    }
}

@MainActor
final class DisabledPodcastAudioSession: PodcastAudioSessioning {
    func activateForPlayback(done: @escaping @MainActor (Error?) -> Void) { done(nil) }
    func deactivate() {}
    var routeIsHandsFree: Bool { false }
}

private extension Result {
    var failure: Failure? {
        if case .failure(let error) = self { error } else { nil }
    }
}

private extension Array {
    subscript(safe index: Int) -> Element? {
        indices.contains(index) ? self[index] : nil
    }
}
