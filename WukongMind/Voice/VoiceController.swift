import Combine
import Foundation
import UIKit

/// Starts and ends voice sessions for the UI: the browser bar's microphone
/// and the voice bar. AppModel owns one; the session itself is in `VoiceSession`.
@MainActor
final class VoiceController: ObservableObject {
    /// The running session, or the last one while its bar still shows
    /// how it ended.
    @Published private(set) var session: VoiceSession?
    /// Asks the user to agree before the first live voice session with this provider.
    @Published var consentProvider: VoiceProvider?
    /// Why a session couldn't start (no key, voice off), shown in the bar.
    @Published private(set) var startFailure: VoiceSession.Failure?
    /// Called once a session is over or a session couldn't start (the
    /// podcast's "Ask about this" resumes then).
    var onFinished: (() -> Void)?
    #if DEBUG
    /// Unit tests: uses `SilentVoiceAudio` and `ScriptedLiveTransport`.
    var useScriptedSession = false
    /// The transport of a fake or scripted session; a test that looks at what is sent puts its own here.
    var scriptedTransport: LiveTransportFactory = { ScriptedLiveTransport() }
    private(set) var debugSessionCount = 0
    // Lazy so normal launches and UI tests never touch AVSpeechSynthesisVoice at startup.
    lazy var debugSpeechInjector = SpeechFrameInjector()
    let debugAcceptanceProbe = VoiceAcceptanceProbe()
    #endif

    private weak var app: AppModel?
    /// The device's audio; made on the first session (it asks for the
    /// microphone then, not at launch).
    private var engine: VoiceAudioIO?
    private var stateSubscription: AnyCancellable?
    private var lastStartedAt: ContinuousClock.Instant?
    /// Left by a session that closed for quiet: the next tap resumes it.
    private var resumption: VoiceSession.Resumption?

    init(app: AppModel) {
        self.app = app
    }

    /// The bar is up: a session, or a failure to show.
    var showsBar: Bool { session != nil || startFailure != nil }

    var isActive: Bool { session.map { !$0.state.isOver } ?? false }

    /// Status line while a failed start or ended session stays up (`showsBar && !isActive`).
    var inactiveBarMessage: String? {
        if let failure = startFailure { return failure.message }
        guard let session, session.state.isOver else { return nil }
        return VoiceSessionBar.stateText(session)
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
        startFailure = nil
        guard let provider = app.voiceProvider else {
            show(.noKey)
            return
        }
        guard VoiceConsent.isGranted(provider, in: app.settings) else {
            consentProvider = provider
            return
        }
        // Tapping the microphone is asking for voice.
        if !app.settings.voiceEnabled { app.settings.voiceEnabled = true }
        let audio = makeAudio()
        let result: Result<VoiceSession, VoiceSession.Failure>
        #if DEBUG
        if VoiceDebug.isFake || useScriptedSession {
            result = app.makeVoiceSession(audio: audio, transport: scriptedTransport)
        } else {
            result = app.makeVoiceSession(audio: audio)
        }
        #else
        result = app.makeVoiceSession(audio: audio)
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
            stateSubscription = session.$state.sink { [weak self] state in
                if state.isOver { self?.sessionEnded() }
            }
            audioEngine?.onStopped = { [weak session] _ in session?.audioFailed() }
            let previous = resumption
            resumption = nil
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

    func declineConsent() {
        consentProvider = nil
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
    }

    // MARK: Private

    private func makeAudio() -> VoiceAudioIO {
        if let engine { return engine }
        let audio: VoiceAudioIO
        #if DEBUG
        if VoiceDebug.isFake || useScriptedSession {
            audio = SilentVoiceAudio()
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
        finished()
    }

    private func sessionEnded() {
        // `isActive` follows the session's state, which this object doesn't
        // publish: views that only observe the controller (the drawer's
        // status row) look again.
        objectWillChange.send()
        resumption = session?.resumption
        app?.voiceSessionEnded()
        finished()
    }

    private func finished() {
        let callback = onFinished
        onFinished = nil
        callback?()
    }
}
