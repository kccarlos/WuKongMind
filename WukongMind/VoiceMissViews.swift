import SwiftUI
import UniformTypeIdentifiers

// "This went wrong" under a spoken sentence, and Settings › Voice › Turns that went wrong. Developer mode only.

/// Keeps the turn of one spoken sentence, for as long as the log still holds all of it.
struct VoiceMarkButton: View {
    let app: AppModel
    let message: UUID

    var body: some View {
        if let turn = app.voiceLog.turnOfMessage[message] {
            if let kept = app.voiceMisses.miss(turn) {
                HStack(spacing: DCTheme.space2) {
                    Label {
                        Text("Kept", comment: "Developer mode, under a spoken sentence: this turn was kept as one that went wrong")
                    } icon: {
                        Image(systemName: "checkmark")
                    }
                    .labelStyle(.titleAndIcon)
                    .foregroundStyle(DCTheme.inkMuted)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("agentVoiceKept")
                    // What the user wrote about it is not lost by a tap here.
                    if kept.cause == nil, kept.note == nil {
                        button(Text("Undo"), id: "agentVoiceUnkeep") { app.voiceMisses.remove([turn]) }
                    }
                }
                .frame(minHeight: DCTheme.controlHeight)
            } else {
                button(Text("This went wrong", comment: "Developer mode: button under a spoken sentence; keeps the turn in Settings › Voice › Turns that went wrong"), id: "agentVoiceWrong") {
                    app.keepVoiceTurn(turn)
                }
            }
        }
    }

    private func button(_ title: Text, id: String, action: @escaping () -> Void) -> some View {
        Button {
            DCHaptics.tap()
            action()
        } label: {
            title
                .foregroundStyle(DCTheme.goldInk)
                .frame(minWidth: DCTheme.controlHeight, minHeight: DCTheme.controlHeight)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
    }
}

// MARK: - Settings › Voice

struct VoiceMissesSection: View {
    let app: AppModel

    var body: some View {
        Section {
            NavigationLink {
                VoiceMissesPage(app: app)
            } label: {
                LabeledContent {
                    Text(verbatim: "\(app.voiceMisses.turns.count)").monospacedDigit()
                } label: {
                    Text(verbatim: VoiceMissesPage.title)
                }
            }
            .accessibilityIdentifier("settingsRow-voiceMisses")
        } header: {
            Text("Developer", comment: "Settings › Agent section header for developer diagnostics")
        }
    }
}

struct VoiceMissesPage: View {
    static let title = String(localized: "Turns that went wrong", comment: "Developer mode, Settings › Voice: the voice turns the user marked with “This went wrong”")

    @ObservedObject var app: AppModel
    @State private var asksToDelete = false

    var body: some View {
        let turns = app.voiceMisses.turns
        Form {
            soundSection
            if turns.isEmpty {
                Text("Tap “This went wrong” under something you said to keep that turn here.", comment: "Settings › Voice › Turns that went wrong, when there are none; the quoted words are the button")
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("voiceMissesEmpty")
            } else {
                Section {
                    ForEach(turns) { miss in
                        NavigationLink {
                            VoiceMissPage(app: app, id: miss.id)
                        } label: {
                            VoiceMissRow(miss: miss)
                        }
                        .accessibilityIdentifier("voiceMiss")
                    }
                    .onDelete { rows in app.voiceMisses.remove(Set(rows.map { turns[$0].id })) }
                } footer: {
                    Text("The newest \(VoiceMissStore.limit) are kept, on this device only. Saved keys and what looks like a password or code are left out.", comment: "Settings › Voice › Turns that went wrong, below the list; the placeholder is a number")
                }
                Section {
                    Button(role: .destructive) { asksToDelete = true } label: {
                        Text("Delete all", comment: "Settings › Voice › Turns that went wrong: button")
                    }
                    .accessibilityIdentifier("voiceMissesDeleteAll")
                    .confirmationDialog(
                        String(localized: "Delete all turns that went wrong?", comment: "Question before all kept voice turns are deleted"),
                        isPresented: $asksToDelete, titleVisibility: .visible
                    ) {
                        Button(String(localized: "Delete all", comment: "Settings › Voice › Turns that went wrong: button"), role: .destructive) {
                            app.voiceMisses.remove(Set(app.voiceMisses.turns.map(\.id)))
                        }
                    }
                }
            }
        }
        .formStyle(.grouped)
        .dcGroupedBackground()
        .tint(DCTheme.goldInk)
        .navigationTitle(Text(verbatim: Self.title))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !turns.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Group {
                        if app.voiceMisses.hasSound {
                            ShareLink(item: VoiceMissArchive { [store = app.voiceMisses] in try await store.exportWithSound() }, preview: SharePreview(Self.title))
                        } else {
                            ShareLink(item: VoiceMissFile { [store = app.voiceMisses] in store.export() }, preview: SharePreview(Self.title))
                        }
                    }
                    .accessibilityIdentifier("voiceMissesShare")
                }
            }
        }
        .accessibilityIdentifier("voiceMissesPage")
    }

    private var soundSection: some View {
        Section {
            Toggle(isOn: $app.settings.keepsVoiceMissSound) {
                Text("Keep the sound of these turns", comment: "Developer mode, Settings › Voice › Turns that went wrong: switch")
            }
            .toggleStyle(DCSwitchStyle())
            .accessibilityIdentifier("voiceMissesSound")
        } footer: {
            if !app.settings.keepsVoiceMissSound, app.voiceMisses.hasSound {
                Text("Sound that was already kept stays until you delete its turn.", comment: "Below the switch “Keep the sound of these turns” while it is off and some turns have sound")
            } else {
                Text("The sound of what you say stays on this device until you share or delete it. If you say what looks like a password or key, that turn keeps no sound.", comment: "Below the switch “Keep the sound of these turns”")
            }
        }
    }
}

/// All turns as one JSON file; written only when it is shared.
struct VoiceMissFile: Transferable {
    let data: @MainActor @Sendable () -> Data

    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .json) { file in await file.data() }
            .suggestedFileName("wukongmind-voice-turns.json")
    }
}

/// The same with the sounds, as a zip file.
struct VoiceMissArchive: Transferable {
    let data: @MainActor @Sendable () async throws -> Data

    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .zip) { file in try await file.data() }
            .suggestedFileName("wukongmind-voice-turns.zip")
    }
}

private struct VoiceMissRow: View {
    let miss: VoiceMiss

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: miss.meant ?? miss.heard).foregroundStyle(DCTheme.ink).lineLimit(3)
            if !miss.page.title.isEmpty {
                Text(verbatim: miss.page.title).font(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
            Text(verbatim: [miss.at.formatted(date: .abbreviated, time: .shortened), miss.cause?.title].compactMap(\.self).joined(separator: " · "))
                .font(.caption).foregroundStyle(.secondary)
        }
        .frame(minHeight: DCTheme.controlHeight, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// One turn: what the user says went wrong, then what happened.
struct VoiceMissPage: View {
    let app: AppModel
    let id: UUID
    @State private var note = ""
    @FocusState private var isWriting: Bool

    var body: some View {
        Form {
            if let miss = app.voiceMisses.miss(id) {
                Section {
                    Picker(selection: Binding(get: { miss.cause }, set: { app.label(miss, cause: $0, note: note) })) {
                        Text("Not chosen", comment: "A voice turn that went wrong: no cause was chosen yet").tag(VoiceMiss.Cause?.none)
                        ForEach(VoiceMiss.Cause.inOrder, id: \.self) { Text(verbatim: $0.title).tag(VoiceMiss.Cause?.some($0)) }
                    } label: {
                        Text("What went wrong", comment: "A voice turn that went wrong: label of the choice of a cause")
                    }
                    .accessibilityIdentifier("voiceMissCause")
                    TextField(String(localized: "Note", comment: "A voice turn that went wrong: field for the user's own words"), text: $note, axis: .vertical)
                        .focused($isWriting)
                        .frame(minHeight: DCTheme.controlHeight)
                        .accessibilityIdentifier("voiceMissNote")
                }
                Section {
                    row(String(localized: "Heard from you", comment: "Voice model log: kind of entry, the transcript of the user's speech"), miss.heard, id: "voiceMissHeard")
                    if let meant = miss.meant {
                        row(String(localized: "You meant", comment: "A voice turn that went wrong: what the user corrected the sentence to"), meant, id: "voiceMissMeant")
                    }
                    if !miss.said.isEmpty {
                        row(String(localized: "The model said", comment: "Voice model log: kind of entry, the transcript of the model's speech"), miss.said, id: "voiceMissSaid")
                    }
                    if !miss.page.url.isEmpty {
                        row(String(localized: "Web page", comment: "A voice turn that went wrong: the page that was open"), [miss.page.title, miss.page.url].filter { !$0.isEmpty }.joined(separator: "\n"), id: "voiceMissPage")
                    }
                    row(String(localized: "Time", comment: "A voice turn that went wrong: when it was"), miss.at.formatted(date: .abbreviated, time: .standard), id: "voiceMissTime")
                    if miss.audio != nil {
                        row(String(localized: "Sound", comment: "A voice turn that went wrong: whether its sound was kept"), String(localized: "Kept", comment: "Developer mode, under a spoken sentence: this turn was kept as one that went wrong"), id: "voiceMissSound")
                    }
                }
                Section {
                    if miss.calls.isEmpty, miss.agentSteps.isEmpty {
                        Text("Nothing was done.", comment: "A voice turn that went wrong: no tool was called").foregroundStyle(.secondary)
                    }
                    ForEach(Array(miss.calls.enumerated()), id: \.offset) { _, call in
                        VStack(alignment: .leading, spacing: DCTheme.space1) {
                            Text(verbatim: Self.summary(call)).font(.subheadline)
                            if !call.arguments.isEmpty {
                                DevCodeBlock(text: VoiceDeveloperLog.fields(call.arguments).map(\.line).joined(separator: "\n"), id: "voiceMissArguments")
                            }
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("voiceMissCall")
                    }
                    if !miss.agentSteps.isEmpty {
                        row(DevRowOwner.agent.name, miss.agentSteps.map { "\($0.name) · \($0.status)" }.joined(separator: "\n"), id: "voiceMissSteps")
                    }
                } header: {
                    Text("What was done", comment: "A voice turn that went wrong: section with the tool calls and the Agent's steps")
                }
                Section {
                    time(String(localized: "First sound", comment: "A voice turn that went wrong: time until voice began to answer"), miss.timing.firstSoundMs)
                    time(String(localized: "First tool call", comment: "A voice turn that went wrong: time until something was started"), miss.timing.firstCallMs)
                    time(String(localized: "Done", comment: "A voice turn that went wrong: time until the work ended"), miss.timing.doneMs)
                } header: {
                    Text("Time after your last word", comment: "A voice turn that went wrong: section with durations")
                } footer: {
                    Text(verbatim: "\(miss.build) · \(miss.device)\n\(miss.voiceModel)\n\(miss.agentModel)")
                }
            } else {
                Text("This is no longer kept.", comment: "Voice model log: the conversation was dropped, or developer mode was switched off").foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
        .dcGroupedBackground()
        .tint(DCTheme.goldInk)
        .navigationTitle(Text("Voice turn", comment: "Title of the page about one kept voice turn"))
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { note = app.voiceMisses.miss(id)?.note ?? "" }
        .onChange(of: isWriting) { _, writing in if !writing { save() } }
        .onDisappear(perform: save)
        .accessibilityIdentifier("voiceMissDetail")
    }

    private func save() {
        guard let miss = app.voiceMisses.miss(id), miss.note ?? "" != note else { return }
        app.label(miss, cause: miss.cause, note: note)
    }

    static func summary(_ call: VoiceMiss.Call) -> String {
        let doer = call.by == .voice ? DevRowOwner.voice.name : String(localized: "App", comment: "A voice turn that went wrong: the app itself made this call, not the voice model")
        return [doer, call.name, call.status, call.ms.map { BrowserAgentPanelView.formatDuration(Double($0) / 1000) }]
            .compactMap(\.self).filter { !$0.isEmpty }.joined(separator: " · ")
    }

    private func row(_ title: String, _ text: String, id: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: title).font(.caption).foregroundStyle(.secondary)
            Text(verbatim: text).foregroundStyle(DCTheme.ink).textSelection(.enabled)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(id)
    }

    private func time(_ title: String, _ milliseconds: Int?) -> some View {
        LabeledContent {
            Text(verbatim: milliseconds.map { "\((Double($0) / 1000).formatted(.number.precision(.fractionLength(1)))) s" } ?? "–")
        } label: {
            Text(verbatim: title)
        }
    }
}

extension VoiceMiss.Cause {
    static let inOrder: [Self] = [.misheard, .noReaction, .wrongAction, .slow, .didNotStop, .wrongAnswer, .other]

    var title: String {
        switch self {
        case .misheard: String(localized: "Misheard", comment: "Why a voice turn went wrong")
        case .noReaction: String(localized: "Did nothing", comment: "Why a voice turn went wrong")
        case .wrongAction: String(localized: "Did the wrong thing", comment: "Why a voice turn went wrong")
        case .slow: String(localized: "Too slow", comment: "Why a voice turn went wrong")
        case .didNotStop: String(localized: "Didn’t stop", comment: "Why a voice turn went wrong: it went on when it should have stopped")
        case .wrongAnswer: String(localized: "Wrong answer", comment: "Why a voice turn went wrong")
        case .other: String(localized: "Other", comment: "Why a voice turn went wrong: another reason")
        }
    }
}
