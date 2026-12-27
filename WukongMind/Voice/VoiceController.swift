import AVFoundation
import Combine
import Foundation
import UIKit

/// The running session's state and the slide on the bar, for the views around the address bar.
@MainActor
final class VoiceLiveState: ObservableObject {
    @Published fileprivate(set) var session: VoiceSession.State?
    @Published fileprivate(set) var isMuted = false
    @Published var slide: VoiceSlide?
    /// The slide to the left began while a send or a delete could be held back: it never ends voice.
    fileprivate(set) var slideHoldsBack = false
    /// When the person tapped to talk.
    fileprivate(set) var startedAt = Date.distantPast
}

/// Where the words above the bar begin on the screen, for a toast that wants the same place. Its own object: it
/// changes on every frame of the bar's morph, and only a toast looks at it.
@MainActor
final class VoiceWordsPlace: ObservableObject {
    @Published var top: CGFloat?
}

/// Starts and ends voice sessions for the UI: the browser bar's microphone
/// and the band around the bar. AppModel owns one; the session itself is in `VoiceSession`.
@MainActor
final class VoiceController: ObservableObject {
    /// The running session, or the last one while its bar still shows
    /// how it ended.
    @Published private(set) var session: VoiceSession?
    /// Asks the user to agree before the first live voice session with this provider.
    @Published var consentProvider: VoiceProvider?
    /// Why a session couldn't start (no key, voice off), shown in the bar.
    @Published private(set) var startFailure: VoiceSession.Failure?
    /// The session's moment, for the band and for Wukong.
    let mood = VoiceMood()
    /// Wukong on the bar's upper edge.
    let wukong = WukongStage()
    /// Called once a session is over or a session couldn't start (the
    /// podcast's "Ask about this" resumes then).
    var onFinished: (() -> Void)?
    #if DEBUG
    /// Unit tests: uses `SilentVoiceAudio` and `ScriptedLiveTransport`.
    var useScriptedSession = false
    /// The transport of a fake or scripted session; a test that looks at what is sent puts its own here.
    var scriptedTransport: LiveTransportFactory = { ScriptedLiveTransport() }
    var scriptedAudio: () -> VoiceAudioIO = { SilentVoiceAudio() }
    private(set) var debugSessionCount = 0
    // Lazy so normal launches and UI tests never touch AVSpeechSynthesisVoice at startup.
    lazy var debugSpeechInjector = SpeechFrameInjector()
    let debugAcceptanceProbe = VoiceAcceptanceProbe()
    #endif

    private weak var app: AppModel?
    /// The device's audio; made on the first session (it asks for the
    /// microphone then, not at launch).
    private var engine: VoiceAudioIO?
    private var reader: ConfirmationReader?
    /// A call or Siri takes the audio: a countdown stops.
    private var interruptions: AnyCancellable?
    private var stateSubscription: AnyCancellable?
    private var muteSubscription: AnyCancellable?
    private var screenSubscription: AnyCancellable?
    private var lastStartedAt: ContinuousClock.Instant?
    /// Left by a session that closed for quiet: the next tap goes on with it.
    @Published private(set) var rest: VoiceRest?
    private var restTimer: Task<Void, Never>?
    /// The line about the rest stands above the bar only for a moment; the ring and the microphone go on with it after.
    @Published private(set) var showsRestLine = false
    private var restLineTimer: Task<Void, Never>?
    private let screen: VoiceScreenAwake
    private let clock: VoiceClock

    /// How long a reason stays above the bar (tests shorten it).
    var noticeStay: Duration = .seconds(VoiceBandMotion.noticeStay)

    /// What the ring needs to know is kept, because it is drawn on every frame of the bar's morph: read again when
    /// the app comes forward, when a session ends and when the day changes (`readRingFacts`).
    /// iOS Settings has the microphone off for the app.
    private(set) lazy var isMicrophoneDenied = microphoneDenied()
    /// Voice used today, on this device.
    private(set) lazy var secondsToday = secondsUsedToday()
    /// A closure, so that tests can say so.
    var microphoneDenied: () -> Bool = {
        VoiceDebug.isFake ? VoiceDebug.deniesMicrophone : AVAudioApplication.shared.recordPermission == .denied
    }

    var secondsUsedToday: () -> Double = { VoiceUsageStore().seconds(on: Date()) }
    private var dayChange: AnyCancellable?

    func readRingFacts() {
        let denied = microphoneDenied(), seconds = secondsUsedToday()
        guard denied != isMicrophoneDenied || seconds != secondsToday else { return }
        objectWillChange.send()
        isMicrophoneDenied = denied
        secondsToday = seconds
    }

    init(app: AppModel, screen: VoiceScreenAwake? = nil, clock: VoiceClock? = nil) {
        self.app = app
        self.screen = screen ?? VoiceScreenAwake()
        #if DEBUG
        let stepped = clock == nil && VoiceDebug.stepsClock ? SteppedVoiceClock() : nil
        self.clock = clock ?? stepped ?? SystemVoiceClock()
        stepped?.isReady = { [weak self] in
            guard let session = self?.session, !session.state.isOver else { return true }
            return session.debugTurnCount > 0 && session.isQuiet
        }
        #else
        self.clock = clock ?? SystemVoiceClock()
        #endif
        dayChange = NotificationCenter.default.publisher(for: .NSCalendarDayChanged)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.readRingFacts() }
    }

    /// What the band and the words above the bar follow; apart, so that the bar itself is not drawn again for each.
    let live = VoiceLiveState()
    let wordsPlace = VoiceWordsPlace()
    private var noticeTask: Task<Void, Never>?

    var isActive: Bool { session.map { !$0.state.isOver } ?? false }

    /// A quiet conversation waits; the next tap on the ring or the microphone goes on with it.
    var isResting: Bool { !isActive && startFailure == nil && rest != nil }

    /// The line that says why voice didn't start, or that the minutes are used up. An end the person asked for, or
    /// a quiet one, says nothing: the band goes back into the ring. A resting conversation has its own line, for a moment.
    var notice: VoiceLine? {
        guard !isActive, let message = inactiveBarMessage else { return nil }
        if isResting { return showsRestLine ? rest?.line : nil }
        if case .ended(let reason)? = session?.state, startFailure == nil {
            guard reason == .sessionLimit || reason == .dailyLimit else { return nil }
        }
        var line = VoiceLine(text: message, symbol: "exclamationmark.triangle.fill", action: .typeInstead)
        switch (startFailure, session?.state) {
        case (.microphoneDenied?, _): line.otherAction = .openSettings
        case (nil, .failed(.microphoneDenied)?): line.otherAction = .openSettings
        case (.dailyLimit?, _), (nil, .ended(.dailyLimit)?): line.otherAction = .changeLimit
        default: break
        }
        return line
    }

    /// Says above the bar why the struck-out microphone can't talk.
    func explain(_ reason: RingFace.Reason) {
        guard !isActive else { return }
        switch reason {
        case .microphoneDenied: show(.microphoneDenied)
        case .dailyLimit: show(.dailyLimit(minutes: app?.settings.voice.dailyLimitMinutes ?? 0))
        }
    }

    /// Something of voice stands above the bar.
    var showsLine: Bool { isActive || notice != nil }

    /// Unmutes a muted microphone, or mutes it.
    func toggleMute() {
        guard let session, isActive else { return }
        session.setMuted(!session.isMuted)
    }

    func slid(_ slide: VoiceSlide) {
        if live.slide == nil { live.slideHoldsBack = false }
        if app?.isHoldingAnswer == true { live.slideHoldsBack = true }
        live.slide = slide
    }

    /// What a finished slide does: right mutes or unmutes, left ends, or holds back what is about to be sent.
    func finishSlide() {
        let result = live.slide?.result
        live.slide = nil
        switch result {
        case .right: toggleMute()
        case .left where live.slideHoldsBack || app?.isHoldingAnswer == true: app?.holdBackAnswer()
        case .left: end()
        case nil: break
        }
    }

    // MARK: Agreeing by voice

    /// Lets the session hear for a ticket. Not with VoiceOver: it speaks what is on screen, also the words that agree.
    func hear(_ run: SpokenConfirmationRun) -> Bool {
        guard let session, session.state.isActive, !session.isMuted, !session.isParked, !UIAccessibility.isVoiceOverRunning else { return false }
        session.attach(run)
        return true
    }

    /// Reads a ticket out in the session's own playback.
    func readOut(_ text: String) async -> Bool {
        guard let session, session.state.isActive, let engine else { return false }
        session.hushModel()
        let reader = reader ?? ConfirmationReader(audio: engine)
        self.reader = reader
        return await reader.read(text)
    }

    func stopReadingOut() { reader?.stop() }

    var isHoldingAnswer: Bool { app?.isHoldingAnswer ?? false }
    func holdBackAnswer() { app?.holdBackAnswer() }

    /// Status line while a failed start or ended session stays up (`!isActive`).
    var inactiveBarMessage: String? {
        if let failure = startFailure { return failure.message }
        if let rest { return rest.line.text }
        guard let session, session.state.isOver else { return nil }
        return VoiceStateText.text(session)
    }

    var inactiveBarIsWarning: Bool {
        if startFailure != nil { return true }
        if case .failed? = session?.state { return true }
        return false
    }

    /// The audio engine, when it is the real one (for the Health row).
    var audioEngine: VoiceAudioEngine? {
        #if DEBUG
        if let injectable = engine as? DebugInjectableVoiceAudio { return injectable.hardwareEngine }
        #endif
        return engine as? VoiceAudioEngine
    }

    // MARK: Actions

    /// The microphone in the browser bar: start, or end a running session.
    func toggle() {
        if let session, isActive {
            if !session.state.isActive,
               let lastStartedAt,
               ContinuousClock.now - lastStartedAt < .milliseconds(400) {
                return
            }
            session.stop()
        } else {
            start()
        }
    }

    func start() {
        guard let app, !isActive else { return }
        noticeTask?.cancel()
        startFailure = nil
        guard let provider = app.voiceProvider else {
            show(.noKey)
            return
        }
        guard VoiceConsent.isGranted(provider, in: app.settings) else {
            consentProvider = provider
            return
        }
        guard restAllowsStart() else { return }
        // Tapping the microphone is asking for voice.
        if !app.settings.voiceEnabled { app.settings.voiceEnabled = true }
        // What was deleted while it rested is not brought back: then a new conversation starts.
        let previous = rest.flatMap { app.canGoOn(with: $0.resumption, at: clock.now) ? $0.resumption : nil }
        let audio = makeAudio()
        let result: Result<VoiceSession, VoiceSession.Failure>
        #if DEBUG
        if VoiceDebug.isFake || useScriptedSession {
            result = app.makeVoiceSession(audio: audio, clock: clock, transport: scriptedTransport, goingOnWith: previous)
        } else {
            result = app.makeVoiceSession(audio: audio, clock: clock, goingOnWith: previous)
        }
        #else
        result = app.makeVoiceSession(audio: audio, clock: clock, goingOnWith: previous)
        #endif
        switch result {
        case .failure(let failure):
            show(failure)
        case .success(let session):
            #if DEBUG
            debugSessionCount += 1
            #endif
            self.session = session
            lastStartedAt = ContinuousClock.now
            live.startedAt = Date()
            muteSubscription = session.$isMuted.sink { [live] in live.isMuted = $0 }
            interruptions = NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)
                .receive(on: DispatchQueue.main)
                .sink { [weak app] note in
                    guard note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue else { return }
                    MainActor.assumeIsolated { app?.confirmationsInterrupted() }
                }
            stateSubscription = session.$state.sink { [weak self] state in
                self?.live.session = state
                if state.isOver { self?.sessionEnded() }
            }
            mood.follow(session, levels: audioEngine?.levels)
            screenSubscription = session.$state.combineLatest(session.$isParked).sink { [screen] state, isParked in
                screen.follow(state, isParked: isParked)
            }
            audioEngine?.onStopped = { [weak session] _ in session?.audioFailed() }
            endRest()
            // Two voices at once can't be followed.
            app.podcast.player.pause()
            Task { await session.start(resuming: previous) }
        }
    }

    /// The voice consent page's Allow button.
    func agree(_ provider: VoiceProvider) {
        guard let app else { return }
        app.grantVoiceConsent(provider)
        app.settings.voiceEnabled = true
        consentProvider = nil
        start()
    }

    /// Don't Allow: voice goes off, and a tap on the gold ring opens the chat again.
    func declineConsent() {
        consentProvider = nil
        app?.settings.voiceEnabled = false
        finished()
    }

    func end() {
        session?.stop()
    }

    /// Closes the bar of a session that is over.
    func dismiss() {
        guard !isActive else { return }
        session = nil
        startFailure = nil
        stateSubscription = nil
        muteSubscription = nil
        live.session = nil
    }

    // MARK: Private

    private func makeAudio() -> VoiceAudioIO {
        if let engine { return engine }
        let audio: VoiceAudioIO
        #if DEBUG
        if VoiceDebug.isFake || useScriptedSession {
            audio = scriptedAudio()
        } else if VoiceDebug.speaksTypedInput {
            audio = DebugInjectableVoiceAudio()
        } else {
            audio = VoiceAudioEngine()
        }
        #else
        audio = VoiceAudioEngine()
        #endif
        engine = audio
        return audio
    }

    #if DEBUG
    var debugAudioBackendName: String {
        if let injectable = engine as? DebugInjectableVoiceAudio { return injectable.backendName }
        if engine is VoiceAudioEngine { return "VoiceAudioEngine" }
        return engine == nil ? "none" : "other"
    }

    var debugAudioBytesPlayed: Int {
        if let injectable = engine as? DebugInjectableVoiceAudio { return injectable.debugBytesPlayed }
        return (engine as? VoiceAudioEngine)?.debugBytesPlayed ?? 0
    }

    func handleDebugTypedInput(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        if trimmed == "__pause_podcast__" {
            app?.podcast.cancelReadAloud()
            app?.podcast.player.pause()
            return
        }
        if trimmed == "__refresh_probe__" {
            guard let app else { return }
            Task { @MainActor [weak self, weak app] in
                guard let self, let app else { return }
                await self.debugAcceptanceProbe.refresh(app: app)
            }
            return
        }
        guard let injectable = engine as? DebugInjectableVoiceAudio else {
            session?.sendText(trimmed)
            return
        }
        debugSpeechInjector.speak(trimmed) { [weak injectable] frame in
            injectable?.injectSamples(frame)
        }
    }
    #endif

    private func show(_ failure: VoiceSession.Failure) {
        session = nil
        startFailure = failure
        clearWhenRead()
        finished()
    }

    private func sessionEnded() {
        // `isActive` follows the session's state, which this object doesn't
        // publish: views that only observe the controller (the drawer's
        // status row) look again.
        objectWillChange.send()
        readRingFacts()
        if let session, let resumption = session.resumption { startRest(VoiceRest(resumption, usedToday: session.todaySeconds)) }
        app?.voiceSessionEnded()
        live.slide = nil
        clearWhenRead()
        finished()
    }

    /// Nothing to close by hand: a reason goes by itself, any other end at once. The open drawer keeps its own row
    /// until it closes (`aiViewVisibilityChanged`).
    private func clearWhenRead() {
        noticeTask?.cancel()
        noticeTask = Task { @MainActor [weak self] in
            // The session publishes its state before it holds it.
            await Task.yield()
            guard let self, !Task.isCancelled else { return }
            if self.notice != nil, self.rest == nil { try? await Task.sleep(for: self.noticeStay) }
            guard !Task.isCancelled, self.app?.isAIViewShown != true else { return }
            self.dismiss()
        }
    }

    // MARK: Rest

    /// A tap while resting: true to start, false when the question came up instead.
    private func restAllowsStart() -> Bool {
        guard let app, var rest, !rest.isOver(at: clock.now) else { return true }
        let hadQuestion = rest.question != nil
        let goesOn = rest.tap(at: clock.now, dailyLimit: VoiceSettings.limit(app.settings.voice.dailyLimitMinutes))
        self.rest = rest
        if !goesOn, !hadQuestion { showRestLine() }
        return goesOn
    }

    private func startRest(_ rest: VoiceRest) {
        self.rest = rest
        showRestLine()
        // The band says it to the eye.
        UIAccessibility.post(notification: .announcement, argument: rest.line.text)
        restTimer = Task { [weak self, clock] in
            try? await clock.sleep(for: VoiceSession.Resumption.window)
            guard !Task.isCancelled else { return }
            self?.endRest()
        }
    }

    /// An unanswered question goes with its line: the next tap asks again.
    private func showRestLine() {
        restLineTimer?.cancel()
        showsRestLine = true
        restLineTimer = Task { [weak self, clock] in
            try? await clock.sleep(for: VoiceBandMotion.restLineStay)
            guard !Task.isCancelled else { return }
            self?.showsRestLine = false
            self?.rest?.dropQuestion()
        }
    }

    /// Forgets the resting conversation: the next tap starts a new one.
    func endRest() {
        restLineTimer?.cancel()
        showsRestLine = false
        restTimer?.cancel()
        restTimer = nil
        rest = nil
    }

    private func finished() {
        let callback = onFinished
        onFinished = nil
        callback?()
    }
}
