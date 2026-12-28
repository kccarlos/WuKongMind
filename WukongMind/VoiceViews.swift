import SwiftUI

// The voice UI (plan B7): the browser bar's microphone and Settings › Voice.
// What stands around the bar is in VoiceBandViews.swift, the session in Voice/VoiceSession.swift,
// started by `VoiceController`.

// MARK: - Browser bar button

/// The microphone in the browser bar: starts a session on the current page,
/// or ends the running one. Grey and struck out while muted.
struct VoiceBarButton: View {
    @ObservedObject var voice: VoiceController
    @ObservedObject var live: VoiceLiveState
    var onTap: () -> Void = {}

    private var isMuted: Bool { voice.isActive && live.isMuted }
    private var symbol: String { isMuted ? "mic.slash.fill" : voice.isActive ? "mic.fill" : "mic" }

    var body: some View {
        Button {
            DCHaptics.tap()
            onTap()
            voice.toggle()
        } label: {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(isMuted ? DCTheme.inkMuted : voice.isActive ? DCTheme.goldInk : DCTheme.ink)
        }
        .buttonStyle(DCIconButtonStyle())
        .accessibilityLabel(voice.isActive ? Text("End voice") : Text("Talk to WukongMind", comment: "Browser bar button: start a live voice session"))
        .accessibilityValue(isMuted ? Text("Muted") : Text(verbatim: voice.isResting ? VoiceRest.accessibilityValue : ""))
        .accessibilityShowsLargeContentViewer {
            Label {
                if voice.isActive {
                    Text("End voice")
                } else {
                    Text("Talk to WukongMind", comment: "Browser bar button: start a live voice session")
                }
            } icon: {
                Image(systemName: symbol)
            }
        }
        .accessibilityIdentifier("voiceButton")
    }
}

// MARK: - State in words

/// The session's state and end as a sentence, for the drawer's row and the line above the bar.
@MainActor
enum VoiceStateText {
    static func text(_ session: VoiceSession) -> String {
        switch session.state {
        case .idle, .connecting:
            return String(localized: "Connecting…", comment: "Voice bar state")
        case .listening:
            if session.isPausedForTyping {
                return String(localized: "Microphone paused", comment: "Voice bar state: the microphone is off because the user is typing in the chat; it comes back when the chat closes")
            }
            return session.isMuted
                ? String(localized: "Muted", comment: "Voice bar state: the microphone is muted")
                : String(localized: "Listening", comment: "Voice bar state")
        case .thinking:
            return String(localized: "Thinking…", comment: "Voice bar state")
        case .speaking:
            return String(localized: "Speaking", comment: "Voice bar state")
        case .reconnecting:
            return String(localized: "Reconnecting…", comment: "Voice bar state")
        case .ended(let reason):
            return end(reason, settings: session.configuration.settings)
        case .failed(let failure):
            return failure.message
        }
    }

    static func end(_ reason: VoiceSession.EndReason, settings: VoiceSettings) -> String {
        switch reason {
        case .user, .model:
            return String(localized: "Voice ended.", comment: "Voice bar: the session is over")
        case .idle:
            return String(localized: "Voice ended after a quiet moment. Tap the microphone to talk again.", comment: "Voice bar: the idle timeout closed the session")
        case .sessionLimit:
            return String(localized: "Voice ended: this session reached its \(settings.sessionLimitMinutes)-minute limit.", comment: "Voice bar: the cost guard ended the session; the placeholder is minutes")
        case .dailyLimit:
            return String(localized: "Voice ended: today’s \(settings.dailyLimitMinutes) voice minutes are used up. Change the limit in Settings › Voice.", comment: "Voice bar: the daily cost guard; the placeholder is minutes")
        }
    }
}

// MARK: - Settings › Voice

/// Echo cancellation, underruns, the route and the microphone: where most
/// audio problems show first.
private struct VoiceHealthRows: View {
    @ObservedObject var engine: VoiceAudioEngine

    private var health: VoiceAudioHealth { engine.health }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            row(Text("Echo cancellation", comment: "Voice Health row"), echo, ok: health.echoCancellation.isActive)
            row(Text("Underruns", comment: "Voice Health row: audible gaps in the voice's playback"), "\(health.underruns) · \(health.bufferTargetMilliseconds) ms", ok: health.underruns == 0)
            row(Text("Route", comment: "Voice Health row: the audio output and input"), health.route.isEmpty ? "—" : health.route, ok: true)
            row(Text("Microphone", comment: "Voice Health row"), microphone, ok: !health.noMicrophoneSignal)
        }
        .font(.caption.monospacedDigit())
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("voiceHealth")
    }

    private var echo: String {
        health.echoCancellation.isActive
            ? String(localized: "On")
            : String(localized: "Off") + " (" + health.echoCancellation.missing.joined(separator: ", ") + ")"
    }

    private var microphone: String {
        let rate = health.inputSampleRate > 0 ? String(format: "%.0f kHz", health.inputSampleRate / 1000) : "—"
        let signal = health.noMicrophoneSignal
            ? String(localized: "no signal", comment: "Voice Health row: the microphone delivers only silence")
            : CaptureGate.Diagnostics.format(dBFS: health.gate.levelDBFS)
        return "\(rate) · \(signal)"
    }

    private func row(_ title: Text, _ value: String, ok: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: DCTheme.spacingS) {
            Circle()
                .fill(ok ? DCTheme.success : DCTheme.warning)
                .frame(width: 6, height: 6)
                .accessibilityHidden(true)
            title.foregroundStyle(.secondary)
            Spacer(minLength: DCTheme.spacingS)
            Text(value)
                .multilineTextAlignment(.trailing)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// Closes the drawer's row of a session that is over.
struct VoiceBarCloseButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark").font(.caption.weight(.bold))
        }
        .buttonStyle(DCIconButtonStyle())
        .accessibilityLabel("Close")
        .accessibilityIdentifier("voiceBarClose")
        .padding(.trailing, DCTheme.spacingXS)
    }
}

struct SettingsVoicePage: View {
    @ObservedObject var app: AppModel
    @ObservedObject var voice: VoiceController

    /// Loads under way: a changed key starts one while the last still ends.
    @State private var modelLoads = 0
    @State private var modelsError: String?
    @State private var asksToShowPage = false

    private var providers: [VoiceProvider] { app.availableVoiceProviders }

    var body: some View {
        Form {
            Section {
                Toggle(isOn: $app.settings.voiceEnabled) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Talk to WukongMind")
                        Text("A microphone in the browser bar starts a live conversation that can open pages, move around and read what is on screen.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .tint(DCTheme.goldInk)
                .accessibilityIdentifier("voiceEnabled")
                NavigationLink(value: SettingsPage.gestures) {
                    Label(SettingsPage.gestures.title, systemImage: SettingsPage.gestures.systemImage)
                }
                .accessibilityIdentifier("settingsRow-gestures")
            } footer: {
                Text("Voice sends your audio, the title and host of each page you visit (never the full address), page text when needed and recent typed chat to Google Gemini Live, with your own Google Gemini or Vertex AI key. This setting is kept on this device.")
            }

            if providers.isEmpty {
                Section {
                    NavigationLink(value: SettingsPage.provider) {
                        Label("Add a Google Gemini or Vertex AI key", systemImage: "key")
                    }
                } footer: {
                    Text("The free tier of Google AI Studio includes live voice.")
                }
            } else {
                Section("Provider") {
                    Picker("Provider", selection: providerBinding) {
                        ForEach(providers) { provider in
                            Text(provider.displayName).tag(provider)
                        }
                    }
                    if app.voiceProvider == .vertex,
                       GeminiLive.Endpoint.vertexProject(fromBaseURL: app.settings.configuration(for: .vertexAI).baseURL) == nil {
                        TextField("Google Cloud project ID", text: $app.settings.voice.vertexProject)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .accessibilityIdentifier("voiceVertexProject")
                    }
                }
                modelSection
            }

            Section {
                Picker("Voice", selection: $app.settings.voice.voiceName) {
                    ForEach(VoiceCatalog.voices) { item in
                        Text(verbatim: "\(item.name) · \(item.style)").tag(item.name)
                    }
                }
                .accessibilityIdentifier("voiceName")
                Picker("Answer length", selection: $app.settings.voice.answerLength) {
                    ForEach(VoiceAnswerLength.allCases) { length in
                        Text(length.label).tag(length)
                    }
                }
                Picker("Read pages aloud", selection: $app.settings.voice.eyesFree) {
                    ForEach(VoiceEyesFree.allCases) { mode in
                        Text(mode.label).tag(mode)
                    }
                }
                Picker("Close when quiet", selection: $app.settings.voice.idleTimeout) {
                    ForEach(VoiceSettings.idleTimeoutChoices, id: \.self) { seconds in
                        Text(Self.duration(seconds)).tag(seconds)
                    }
                }
            } header: {
                Text("Conversation")
            } footer: {
                Text("Automatic reads pages aloud while headphones are connected; otherwise the voice points at the screen. Voice names and styles are Google’s.")
            }

            if app.settings.agentDeveloperMode { VoiceMissesSection(app: app) }

            if let engine = voice.audioEngine {
                Section {
                    VoiceHealthRows(engine: engine)
                } header: {
                    Text("Audio", comment: "Settings › Voice: how the microphone and the sound of the current or last conversation do")
                }
            }

            Section {
                Toggle(isOn: $app.settings.showsWukong) {
                    Text("Show Wukong", comment: "Settings › Voice toggle: the monkey on the address bar")
                }
                .tint(DCTheme.goldInk)
                .accessibilityIdentifier("showsWukong")
            } footer: {
                Text("He stands on the address bar while you talk and shows what is happening. The words stay without him.", comment: "Settings › Voice: below the Show Wukong toggle")
            }

            showPageSection

            Section {
                Picker("Per session", selection: $app.settings.voice.sessionLimitMinutes) {
                    ForEach(VoiceSettings.sessionLimitChoices, id: \.self) { minutes in
                        Text(Self.limit(minutes)).tag(minutes)
                    }
                }
                .accessibilityIdentifier("voiceSessionLimit")
                Picker("Per day", selection: $app.settings.voice.dailyLimitMinutes) {
                    ForEach(VoiceSettings.dailyLimitChoices, id: \.self) { minutes in
                        Text(Self.limit(minutes)).tag(minutes)
                    }
                }
                .accessibilityIdentifier("voiceDailyLimit")
                LabeledContent("Used today", value: Self.minutes(VoiceUsageStore().seconds(on: Date())))
                LabeledContent(voice.isActive ? "This session" : "Last session", value: Self.minutes(voice.session?.connectedSeconds ?? VoiceUsageStore().lastSessionSeconds))
            } header: {
                Text("Time limit")
            } footer: {
                Text("Every connected minute is billed to your key. At a limit, voice finishes its answer and ends. Minutes are counted on this device.")
            }
        }
        .formStyle(.grouped)
        .task(id: app.voiceProvider == .aiStudio ? app.settings.configuration(for: .gemini) : nil) {
            if app.voiceProvider == .aiStudio { await loadModels(again: false) }
        }
    }

    /// Trial, only in the owner's build.
    private var showPageSection: some View {
        Section {
            Toggle(isOn: Binding(
                get: { app.showsVoiceThePage },
                set: { on in
                    if on, app.settings.voicePictureConsent == nil {
                        asksToShowPage = true
                    } else {
                        app.settings.voiceShowsPage = on
                    }
                }
            )) {
                Text("Trial: show voice the page", comment: "Settings › Voice toggle: the voice model gets a picture of the web page when the user starts to speak")
            }
            .tint(DCTheme.goldInk)
            .accessibilityIdentifier("voiceShowsPage")
            .alert(
                Text("Show voice the page?", comment: "Settings › Voice: title of the question before pictures of the page are sent to Google"),
                isPresented: $asksToShowPage
            ) {
                Button {
                    app.settings.voicePictureConsent = Date()
                    app.settings.voiceShowsPage = true
                } label: {
                    Text("Allow pictures", comment: "Settings › Voice: agrees that pictures of the page are sent to Google")
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("When you start to speak, a picture of the part of the page you see goes to Google.\n\nNever sent: a page with a password, code or card field, payment and sign-in pages, Home, Settings and permission screens. If WukongMind can’t be sure, it sends none.", comment: "Settings › Voice: the question before pictures of the page are sent to Google")
            }
        } footer: {
            Text("Used from the next conversation. In developer mode, the voice model’s log shows each picture, or why there was none.", comment: "Settings › Voice: below the trial toggle that shows voice the page")
        }
        .disabled(app.voiceProvider.map { !VoiceConsent.isGranted($0, in: app.settings) } ?? true)
    }

    @ViewBuilder private var modelSection: some View {
        if app.voiceProvider == .aiStudio {
            Section {
                Picker("Model", selection: modelBinding) {
                    ForEach(VoiceModelCatalog.choices(
                        from: app.discoveredModels[.gemini] ?? [], verdicts: app.voiceModelVerdicts, inUse: modelBinding.wrappedValue
                    )) { model in
                        Text(verbatim: model.title).tag(model.id)
                    }
                }
                .accessibilityIdentifier("voiceModel")
                if modelLoads > 0 {
                    HStack(spacing: DCTheme.spacingS) {
                        ProgressView()
                        Text("Loading models…").foregroundStyle(.secondary)
                    }
                } else {
                    if let modelsError {
                        Text(modelsError).font(.caption).foregroundStyle(DCTheme.warning)
                    }
                    Button("Refresh") { Task { await loadModels(again: true) } }
                        .accessibilityIdentifier("voiceModelRefresh")
                }
            } footer: {
                Text("The models that work for voice with your key, checked with Google. A change is used from the next conversation.", comment: "Settings › Voice: below the live voice model picker")
            }
        } else {
            Section {
                LabeledContent("Model", value: app.settings.voiceModel(for: .vertex))
            }
        }
    }

    private var modelBinding: Binding<String> {
        Binding(
            get: { app.settings.voiceModel(for: .aiStudio) },
            // The default stays unsaved, so a later build can move it.
            set: { app.settings.voiceModel = $0 == GeminiLive.model ? "" : $0 }
        )
    }

    /// Loads Google's list if there is none, and checks what is new in it; `again` loads and checks everything anew.
    private func loadModels(again: Bool) async {
        guard !app.settings.configuration(for: .gemini).apiKey.isEmpty else { return }
        modelLoads += 1
        defer { modelLoads -= 1 }
        if again || app.discoveredModels[.gemini] == nil {
            switch await app.discoverModels(provider: .gemini) {
            case .success: break
            case .failure(let message):
                modelsError = message
                return
            case .stale: return
            }
        }
        guard let complete = await app.checkVoiceModels(again: again) else { return }
        modelsError = complete
            ? nil
            : String(localized: "Some models couldn’t be checked. Try Refresh.", comment: "Settings › Voice: below the live voice model picker")
    }

    private var providerBinding: Binding<VoiceProvider> {
        Binding(
            get: { app.voiceProvider ?? .aiStudio },
            set: { app.settings.voice.provider = $0 }
        )
    }

    static func duration(_ seconds: Double) -> String {
        let formatter = DateComponentsFormatter()
        formatter.allowedUnits = seconds < 60 ? [.second] : [.minute]
        formatter.unitsStyle = .short
        return formatter.string(from: seconds) ?? "\(Int(seconds))"
    }

    static func limit(_ minutes: Int) -> String {
        minutes > 0 ? duration(Double(minutes) * 60) : String(localized: "No limit", comment: "Settings › Voice: no time limit")
    }

    static func minutes(_ seconds: Double) -> String {
        let formatter = DateComponentsFormatter()
        formatter.allowedUnits = [.minute]
        formatter.unitsStyle = .short
        formatter.zeroFormattingBehavior = .dropLeading
        return formatter.string(from: (seconds / 60).rounded(.up) * 60) ?? "0"
    }
}
