import SwiftUI

extension View {
    /// Floats `pill` just above this view's top edge as an overlay: it takes no layout space, so what is
    /// above never moves or resizes when it comes or goes. Fades out in 150 ms (`animation` nil: removed).
    func doneLinePill<Pill: View>(shown: Bool, animation: Animation?, @ViewBuilder _ pill: () -> Pill) -> some View {
        let content = pill()
        return overlay(alignment: .top) {
            if shown {
                content
                    .padding(.horizontal, 10)
                    .background(.regularMaterial, in: Capsule())
                    .overlay(Capsule().strokeBorder(DCTheme.hairline, lineWidth: DCTheme.hairlineWidth))
                    .alignmentGuide(.top) { $0[.bottom] + 6 }
                    .transition(.opacity)
                    // A status, not a control: a tap goes to the chip or the transcript under it.
                    .allowsHitTesting(false)
            }
        }
        .animation(animation, value: shown)
    }
}

/// The Agent panel's sticky footer: the status line, the suggestion row, the dictation
/// notice, the composer and the run-limit notice. It owns the draft, the focus and dictation, so a keystroke re-renders this view and nothing around it
/// (design-performance-and-state.md, cause 2). The panel reaches the box through
/// `ComposerDrafts.perform`.
struct AssistantFooter: View {
    let app: AppModel
    @ObservedObject var drafts: ComposerDrafts
    @ObservedObject var voice: VoiceController
    private var session: BrowserAgentSession { app.browserAgent }
    let suggestions: [RowSuggestion]
    let isKeyboardVisible: Bool
    /// The panel's header folds the status line away while the box is focused.
    let onFocusChange: (Bool) -> Void
    let onSuggestion: (RowSuggestion) -> Void
    /// Provider and run-limit checks, then the send.
    let onSend: (_ prompt: String, _ attachedBlock: String?) -> ComposerSendOutcome

    @StateObject private var draft = ComposerDraft()
    /// The composer's microphone: speech to text in `draft`, nothing else.
    @State private var dictation = DictationController(backend: DictationBackends.make())
    /// Dictation paused the podcast and owes it a resume.
    @State private var dictationSuspendedPodcast = false
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.composerBottomInset) private var bottomInset

    /// While a run goes, in the layout. The Done pill after it floats instead (`doneLinePill`).
    private var showsFooterStatusLine: Bool {
        session.isRunning && !(isKeyboardVisible && draft.isFocused)
    }

    private var showsDonePill: Bool {
        session.showsDoneLine && !(isKeyboardVisible && draft.isFocused)
    }

    /// The last answer's next steps, then the page's suggestions. First-run step 3 offers only its prompts.
    private var rowSuggestions: [RowSuggestion] {
        RowSuggestion.row(nextSteps: app.firstRun == .prompts ? [] : session.runs.last?.nextSteps ?? [], page: suggestions)
    }

    /// While the box is empty and the Agent is idle; it hides once you type.
    private var showsSuggestionRow: Bool {
        draft.isEmpty && !session.isRunning && !rowSuggestions.isEmpty
    }

    var body: some View {
        let _ = PerfProbe.hit("AssistantFooter.body")
        VStack(alignment: .leading, spacing: DCTheme.space2) {
            if showsFooterStatusLine {
                AgentStatusLine(
                    session: session,
                    developerMode: app.settings.agentDeveloperMode,
                    waitingForYou: app.agentConfirmations.pending.contains { $0.kind != nil }
                )
                .padding(.leading, WukongStage.clearance)
                .transition(.opacity)
            }

            if showsSuggestionRow {
                SuggestionRowView(suggestions: rowSuggestions) { suggestion in
                    switch suggestion {
                    case .page, .custom: onSuggestion(suggestion)
                    // A next step is sent as typing it would be.
                    case .next(let text): app.drafts.perform(.send(text, attachedBlock: nil))
                    }
                }
                    .modifier(WukongClearance())
                    .transition(.opacity)
            }

            if let failure = dictation.failure {
                DictationNotice(failure: failure) { dictation.dismissFailure() }
                    .modifier(WukongClearance())
                    .transition(.opacity)
            }

            AssistantComposer(
                draft: draft,
                isRunning: session.isRunning,
                onSend: { send(draft.text) },
                onStop: { session.stop() },
                isBusy: dictation.isBusy,
                isListening: dictation.isListening,
                onDictate: startDictation,
                onStopDictation: { dictation.toggle(voiceBusy: false) },
                canTalk: app.voiceProvider != nil,
                isTalking: voice.isActive,
                onTalk: { voice.toggle() }
            )
            // His feet on the box's top edge; his head may stand out over the strip, which keeps its height.
            .overlay(alignment: .topLeading) {
                WukongStand(session: session, gate: app.agentConfirmations, mood: voice.mood, keyboardUp: isKeyboardVisible && draft.isFocused)
                    .offset(y: -WukongStage.smallHeight)
            }

            if let runLimitNotice = session.runLimitNotice {
                Text(runLimitNotice)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 4)
                    .transition(.opacity)
                    .accessibilityIdentifier("agentRunLimitNotice")
            }
        }
        .onChange(of: dictation.transcript) { applyDictation() }
        .onChange(of: dictation.phase) { _, phase in
            if phase == .idle {
                // Last words, then the draft is the user's again.
                applyDictation()
                draft.endDictation()
                resumePodcastAfterDictation()
            }
        }
        // A voice session takes the microphone: dictation steps aside.
        .onChange(of: voice.isActive) { _, active in
            if active { stopDictation(keepingText: false) }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { stopDictation(keepingText: true) }
        }
        .onChange(of: draft.isFocused) { _, focused in
            onFocusChange(focused)
            if focused { session.dismissDoneLine() }
        }
        .animation(DCMotion.respecting(reduceMotion, DCMotion.quick), value: dictation.failure)
        // A question kept for later (Shortcuts, examples) lands in the composer.
        .onChange(of: drafts.goal, initial: true) { _, goal in
            if !goal.isEmpty { takeWaitingText() }
        }
        .onAppear {
            // Typing, or a write that isn't dictation's: the microphone gives way.
            draft.onDictationOverridden = { [dictation] in
                if dictation.isBusy { dictation.toggle(voiceBusy: false) }
            }
            takeWaitingText()
            drafts.handler = { perform($0) }
            drafts.boxText = { draft.text }
        }
        .onDisappear {
            onFocusChange(false)
            stopDictation(keepingText: true)
            // The microphone does not outlive the box.
            if dictation.isBusy || dictation.phase == .finishing { dictation.cancel() }
            draft.endDictation()
            resumePodcastAfterDictation()
            drafts.parked = draft.text
            drafts.handler = nil
            drafts.boxText = nil
        }
        .padding(.horizontal, 14)
        .padding(.top, 8)
        .padding(.bottom, 10 + (isKeyboardVisible ? 0 : bottomInset))
        .animation(DCMotion.respecting(reduceMotion, DCMotion.quick), value: showsFooterStatusLine)
        .animation(DCMotion.respecting(reduceMotion, DCMotion.quick), value: showsSuggestionRow)
        .animation(DCMotion.respecting(reduceMotion, DCMotion.quick), value: session.runLimitNotice)
        .dcStickyFooter()
        .doneLinePill(shown: showsDonePill, animation: reduceMotion ? nil : DCMotion.reduced) {
            AgentStatusLine(session: session, developerMode: app.settings.agentDeveloperMode)
                .fixedSize(horizontal: true, vertical: false)
        }
        .task(id: session.showsDoneLine) { await session.holdDoneLine() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("askBox")
    }

    /// What is in the box (or, in a new box, what was kept), then any question from elsewhere.
    private func takeWaitingText() {
        drafts.restore()
        let text = ComposerDrafts.joined(draft.isEmpty ? drafts.parked : draft.text, drafts.goal)
        drafts.parked = ""
        // Only for a change: an assignment publishes.
        if !drafts.goal.isEmpty { drafts.goal = "" }
        // A write ends dictation: only for a change.
        if text != draft.text { draft.set(text) }
    }

    // MARK: Commands from the panel

    private func perform(_ command: ComposerCommand) {
        switch command {
        case .fill(let text):
            draft.set(text)
            draft.isFocused = true
        case .focus:
            draft.isFocused = true
        case .blur:
            draft.isFocused = false
        case .stopDictation:
            stopDictation(keepingText: false)
        case .send(let text, let block):
            send(text, attachedBlock: block)
        }
    }

    /// Sends to the Agent: typed, suggested and completed "Search this forum…"
    /// all take this one path, with no hand-off context.
    private func send(_ text: String, attachedBlock: String? = nil) {
        let prompt = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty, !session.isRunning else { return }
        // Sending takes what is in the box; the microphone closes.
        stopDictation(keepingText: false)
        switch onSend(prompt, attachedBlock) {
        case .sent:
            draft.set("")
            drafts.discardSaved()
            draft.isFocused = false
        case .needsProvider:
            draft.isFocused = false
        case .blocked:
            break
        }
    }

    // MARK: Dictation

    private func startDictation() {
        guard !dictation.isBusy else { return }
        draft.isFocused = false
        draft.beginDictation()
        // Dictation takes the shared audio session: an episode pauses, like
        // for a voice session, and goes on afterwards.
        let podcast = app.podcast.player
        if !voice.isActive, !podcast.isSuspendedForVoice {
            podcast.suspendForVoice()
            dictationSuspendedPodcast = true
        }
        dictation.toggle(voiceBusy: voice.isActive)
        // Nothing started (voice busy): no draft to own.
        if dictation.phase == .idle {
            draft.endDictation()
            resumePodcastAfterDictation()
        }
    }

    private func resumePodcastAfterDictation() {
        guard dictationSuspendedPodcast else { return }
        dictationSuspendedPodcast = false
        let player = app.podcast.player
        Task { await player.resumeAfterVoice() }
    }

    private func applyDictation() {
        draft.apply(transcript: dictation.transcript)
    }

    /// Ends dictation. Words already heard stay in the box when asked to.
    private func stopDictation(keepingText: Bool) {
        guard dictation.isBusy || dictation.phase == .finishing else { return }
        if keepingText {
            if dictation.isListening {
                dictation.toggle(voiceBusy: false)
            } else {
                dictation.cancel()
                draft.endDictation()
            }
        } else {
            draft.endDictation()
            dictation.cancel()
        }
    }
}
