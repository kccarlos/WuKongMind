import SwiftUI
import UniformTypeIdentifiers

// Developer mode for voice: a row per tool call of the voice model in the chat, and "What the voice model knows"
// (`VoiceDeveloperLog`). Everything here shows only while `settings.agentDeveloperMode` is on.

// MARK: - Whose row it is

/// Whose developer row it is, in words and by look: the voice model that talks, or the Agent that works behind it.
enum DevRowOwner {
    case voice, agent

    var name: String {
        switch self {
        case .voice: String(localized: "Voice", comment: "Settings page: the live voice conversation with Google Gemini")
        case .agent:
            String(localized: "developerRow.agent", defaultValue: "Agent", comment: "Developer mode: mark on a row of the Agent, which works in the background, beside rows marked Voice")
        }
    }

    var symbol: String { self == .voice ? "waveform" : "sparkles" }

    /// For VoiceOver.
    func called(_ tool: String) -> String {
        switch self {
        case .voice: String(localized: "Voice model called \(tool)", comment: "VoiceOver, developer mode: a tool call of the voice model; the placeholder is the tool's code name")
        case .agent: String(localized: "Agent called \(tool)", comment: "VoiceOver, developer mode: a tool call of the Agent in the background; the placeholder is the tool's code name")
        }
    }
}

/// The mark on a developer row: filled for voice, an outline for the Agent, so they differ without colour too.
struct DevOwnerTag: View {
    let owner: DevRowOwner

    var body: some View {
        HStack(spacing: DCTheme.space1) {
            Image(systemName: owner.symbol).accessibilityHidden(true)
            Text(verbatim: owner.name)
        }
        .font(.caption2.weight(.bold))
        .foregroundStyle(owner == .voice ? DCTheme.onGold : DCTheme.inkMuted)
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background {
            if owner == .voice {
                Capsule().fill(DCTheme.gold)
            } else {
                Capsule().strokeBorder(DCTheme.inkMuted, lineWidth: DCTheme.hairlineWidth)
            }
        }
        .fixedSize()
    }
}

extension View {
    /// The gold edge and ground of the voice model's rows.
    @ViewBuilder
    func devRowGround(_ owner: DevRowOwner?) -> some View {
        if owner == .voice {
            padding(.leading, 12)
                .padding(.trailing, DCTheme.space2)
                .background(DCTheme.goldWash)
                .overlay(alignment: .leading) { Rectangle().fill(DCTheme.gold).frame(width: 4) }
                .clipShape(RoundedRectangle(cornerRadius: DCTheme.radiusSm, style: .continuous))
        } else {
            self
        }
    }
}

// MARK: - Rows in the chat

/// Opens "What the voice model knows", at a call's place when there is one.
struct VoiceLogRequest: Identifiable {
    let conversation: UUID
    var call: UUID?
    var id: UUID { call ?? conversation }
}

/// The quiet row at the start of a voice conversation.
struct VoiceKnowsRow: View {
    let onOpen: () -> Void

    var body: some View {
        Button {
            DCHaptics.tap()
            onOpen()
        } label: {
            HStack(spacing: DCTheme.space2) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: DCTheme.space2) {
                        DevOwnerTag(owner: .voice)
                        title
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        DevOwnerTag(owner: .voice)
                        title
                    }
                    .padding(.vertical, 6)
                }
                Spacer(minLength: 4)
                Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(DCTheme.inkFaint)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .devRowGround(.voice)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("voiceDevKnows")
    }

    private var title: some View {
        Text(verbatim: VoiceModelSheet.title)
            .font(.footnote.weight(.semibold))
            .foregroundStyle(DCTheme.inkMuted)
            .multilineTextAlignment(.leading)
    }
}

/// One tool call of the voice model.
struct VoiceCallRow: View {
    let call: VoiceDeveloperLog.Call
    let isExpanded: Bool
    let onToggle: () -> Void
    let onShowLog: () -> Void
    let onShowRun: () -> Void

    var body: some View {
        DCToolRow(
            label: call.name,
            codeName: call.name,
            duration: call.duration.map(BrowserAgentPanelView.formatDuration),
            summary: Self.summary(call),
            state: Self.state(call),
            isExpanded: isExpanded,
            onToggle: {
                DCHaptics.tap()
                onToggle()
            },
            rowIdentifier: "voiceDevCall",
            owner: .voice
        ) {
            detail
        }
    }

    /// The arguments short, then how it stands. A status is the word the model got.
    static func summary(_ call: VoiceDeveloperLog.Call) -> String {
        let arguments = call.arguments.map { BrowseText.oneLine($0.line, limit: 80) }.joined(separator: ", ")
        let state = if call.heldBack != nil {
            String(localized: "Held back", comment: "Developer mode: the app did not run this tool call of the voice model")
        } else if call.finishedAt != nil {
            call.status
        } else if call.loss != nil {
            String(localized: "No result", comment: "Developer mode: a tool call of the voice model whose result never went back")
        } else {
            String(localized: "Running", comment: "Developer mode: a tool call of the voice model that is under way")
        }
        return [arguments, state].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    static func state(_ call: VoiceDeveloperLog.Call) -> DCToolRowState {
        if call.heldBack != nil || call.loss != nil { return .warning }
        guard call.finishedAt != nil else { return .running }
        return switch call.status {
        case "failed": .error
        case "refused", "unavailable", "notFound": .warning
        default: .done
        }
    }

    /// Why the app held it back, and why or when a result went back.
    static func notes(_ call: VoiceDeveloperLog.Call) -> [String] {
        let held: String? = switch call.heldBack {
        case .unasked: String(localized: "Held back by the app: the user had not said anything yet.", comment: "Developer mode: why a tool call of the voice model was not run")
        case .confirming: String(localized: "Held back by the app: it was asking the user to confirm something.", comment: "Developer mode: why a tool call of the voice model was not run")
        case .handedOver: String(localized: "Held back by the app: it had already handed these words to the Agent.", comment: "Developer mode: why a tool call of the voice model was not run")
        case nil: nil
        }
        let sent: String = if let at = call.sentAt {
            String(localized: "Result sent to the model at \(VoiceLogText.time(at))", comment: "Developer mode: when the result of a tool call went back to the voice model; the placeholder is a time")
        } else {
            switch call.loss {
            case .cancelled: String(localized: "No result was sent: the model took the call back.", comment: "Developer mode: a tool call of the voice model")
            case .connectionClosed: String(localized: "No result was sent: the connection had closed.", comment: "Developer mode: a tool call of the voice model")
            case nil: String(localized: "No result sent yet", comment: "Developer mode: a tool call of the voice model")
            }
        }
        return [held, sent].compactMap(\.self)
    }

    private var detail: some View {
        VStack(alignment: .leading, spacing: DCTheme.space2) {
            if !call.arguments.isEmpty {
                DevCodeBlock(text: call.arguments.map(\.line).joined(separator: "\n"), id: "voiceDevArguments")
            }
            if !call.result.isEmpty {
                DevCodeBlock(text: call.result.map(\.line).joined(separator: "\n"), id: "voiceDevResult")
            }
            VStack(alignment: .leading, spacing: 2) {
                ForEach(Self.notes(call), id: \.self) { Text(verbatim: $0) }
            }
            .font(.caption)
            .foregroundStyle(DCTheme.inkMuted)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("voiceDevNotes")
            if call.startedRun {
                link(String(localized: "Show the Agent’s run", comment: "Developer mode: button in an opened hand-off of the voice model; scrolls to the run it started"),
                     symbol: DevRowOwner.agent.symbol, id: "voiceDevShowRun", action: onShowRun)
            }
            link(VoiceModelSheet.title, symbol: DevRowOwner.voice.symbol, id: "voiceDevOpenLog", action: onShowLog)
        }
    }

    private func link(_ title: String, symbol: String, id: String, action: @escaping () -> Void) -> some View {
        Button {
            DCHaptics.tap()
            action()
        } label: {
            HStack(spacing: DCTheme.space2) {
                Image(systemName: symbol).font(.caption.weight(.semibold)).accessibilityHidden(true)
                Text(verbatim: title).font(.subheadline.weight(.medium)).multilineTextAlignment(.leading)
                Spacer(minLength: 8)
                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(DCTheme.ink)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(id)
    }
}

/// Text of a tool call or its result, in an expanded tool row.
struct DevCodeBlock: View {
    let text: String
    let id: String
    var isWarning = false

    var body: some View {
        content
            .padding(10)
            .background(DCTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous))
    }

    /// Without its ground, for a block that holds more than text.
    var content: some View {
        Text(verbatim: text)
            .font(.caption.monospaced())
            .foregroundStyle(isWarning ? DCTheme.warning : DCTheme.ink)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier(id)
    }
}

// MARK: - What the voice model knows

/// The names in the log, and the log as plain text.
enum VoiceLogText {
    static func time(_ date: Date) -> String {
        date.formatted(.dateTime.hour().minute(.twoDigits).second(.twoDigits))
    }

    static func title(_ kind: VoiceDeveloperLog.Entry.Kind) -> String {
        switch kind {
        case .connected: String(localized: "Connected: a new conversation", comment: "Voice model log: kind of entry")
        case .resumed: String(localized: "Resumed: the model still knows the conversation", comment: "Voice model log: kind of entry, after a reconnect")
        case .restarted: String(localized: "Started afresh: the model knows only what comes after this", comment: "Voice model log: kind of entry, after a reconnect")
        case .chatNote: String(localized: "Note: your typed chat", comment: "Voice model log: kind of entry, sent silently to the model")
        case .pageNote: String(localized: "Note: the page", comment: "Voice model log: kind of entry, sent silently to the model")
        case .focusedPost: String(localized: "Note: the post in front of you", comment: "Voice model log: kind of entry, sent silently to the model")
        case .appNote: String(localized: "Note from the app", comment: "Voice model log: kind of entry, sent to the model")
        case .briefing: String(localized: "Briefing from the Agent", comment: "Voice model log: kind of entry, sent to the model")
        case .watchdog: String(localized: "Reminder from the app", comment: "Voice model log: kind of entry, sent when the model forgot to say something")
        case .typed: String(localized: "You typed", comment: "Voice model log: kind of entry")
        case .heard: String(localized: "Heard from you", comment: "Voice model log: kind of entry, the transcript of the user's speech")
        case .said: String(localized: "The model said", comment: "Voice model log: kind of entry, the transcript of the model's speech")
        case .toolCall: String(localized: "Tool call", comment: "Voice model log: kind of entry")
        case .toolResult: String(localized: "Tool result", comment: "Voice model log: kind of entry")
        case .handedOver: String(localized: "Handed over by the app: the voice model did nothing", comment: "Voice model log: kind of entry, the app gave the user's words to the Agent itself")
        case .picture: String(localized: "Picture of the page", comment: "Voice model log: kind of entry, a picture sent to the model when the user began to speak")
        case .pictureHeldBack: String(localized: "No picture sent", comment: "Voice model log: kind of entry; the reason follows")
        }
    }

    /// The entry's text; for a picture its size and what Google counted, or why there is none.
    static func text(_ entry: VoiceDeveloperLog.Entry) -> String {
        if let reason = entry.heldBack { return why(reason) }
        guard let picture = entry.picture else { return entry.text }
        let size = "\(picture.width) × \(picture.height) · \(picture.jpeg.count.formatted(.byteCount(style: .file)))"
        guard let tokens = entry.pictureTokens else { return size }
        return size + " · " + String(localized: "\(tokens) tokens, counted by Google", comment: "Voice model log: what a picture of the page cost; the placeholder is a number")
    }

    static func why(_ reason: VoicePictureHeldBack) -> String {
        switch reason {
        case .secretField: String(localized: "The page has a field for a password, code, card or other secret.", comment: "Voice model log: why no picture of the page was sent")
        case .savedKey: String(localized: "One of your saved keys is on the page.", comment: "Voice model log: why no picture of the page was sent")
        case .payment: String(localized: "This is a payment page.", comment: "Voice model log: why no picture of the page was sent")
        case .signIn: String(localized: "This is a sign-in or permission page.", comment: "Voice model log: why no picture of the page was sent")
        case .notAWebPage: String(localized: "This is not a web page.", comment: "Voice model log: why no picture of the page was sent")
        case .hiddenPart: String(localized: "A part of the page can’t be checked, such as a frame from another site.", comment: "Voice model log: why no picture of the page was sent")
        case .unreadable: String(localized: "The page couldn’t be checked or pictured.", comment: "Voice model log: why no picture of the page was sent")
        case .pageChanged: String(localized: "The page changed while the picture was taken.", comment: "Voice model log: why no picture of the page was sent")
        case .home: String(localized: "Home was on screen.", comment: "Voice model log: why no picture of the page was sent")
        case .appScreen: String(localized: "A screen of WukongMind was in front of the page.", comment: "Voice model log: why no picture of the page was sent")
        case .typing: String(localized: "You were typing.", comment: "Voice model log: why no picture of the page was sent")
        case .muted: String(localized: "The microphone was off.", comment: "Voice model log: why no picture of the page was sent")
        case .confirming: String(localized: "WukongMind was asking you to confirm something.", comment: "Voice model log: why no picture of the page was sent")
        case .connecting: String(localized: "Voice was connecting.", comment: "Voice model log: why no picture of the page was sent")
        case .notPrepared: String(localized: "This conversation began before pictures were switched on.", comment: "Voice model log: why no picture of the page was sent")
        case .switchedOff: String(localized: "Pictures were switched off.", comment: "Voice model log: why no picture of the page was sent")
        case .tooSoon: String(localized: "The last picture was less than 5 seconds ago.", comment: "Voice model log: why no picture of the page was sent")
        case .unchanged: String(localized: "The page looks the same as in the last picture.", comment: "Voice model log: why no picture of the page was sent")
        case .turnOver: String(localized: "You had finished speaking before the picture was ready.", comment: "Voice model log: why no picture of the page was sent")
        }
    }

    static func symbol(_ kind: VoiceDeveloperLog.Entry.Kind) -> String {
        switch kind {
        case .connected, .resumed, .restarted: "link"
        case .chatNote, .pageNote, .focusedPost, .appNote, .briefing, .watchdog, .typed, .toolResult: "arrow.up"
        case .picture: "photo"
        case .pictureHeldBack: "eye.slash"
        case .heard: "mic.fill"
        case .said: "waveform"
        case .toolCall: "wrench.and.screwdriver"
        case .handedOver: "arrow.turn.down.right"
        }
    }

    /// The set-up's parts, in the order they show.
    static func parts(_ setup: VoiceDeveloperLog.Setup) -> [Part] {
        let parts = [
            ("model", String(localized: "Model", comment: "Voice model log: part of the set-up"), setup.model),
            ("voice", String(localized: "Voice", comment: "Settings page: the live voice conversation with Google Gemini"), setup.voice),
            ("instructions", String(localized: "Instructions", comment: "Voice model log: part of the set-up, the system prompt"), setup.instructions),
            ("tools", String(localized: "Tools (\(setup.tools.count))", comment: "Voice model log: part of the set-up; the placeholder is how many there are"),
             setup.tools.map { "\($0.name)\n\($0.description)" }.joined(separator: "\n\n")),
            ("vocabulary", String(localized: "Vocabulary", comment: "Voice model log: part of the set-up, words that help the transcription"), setup.vocabulary.joined(separator: ", "))
        ]
        return parts.filter { !$0.2.isEmpty }.map { Part(id: $0.0, title: $0.1, text: $0.2) }
    }

    struct Part: Identifiable {
        let id: String
        let title: String
        let text: String
    }

    static func entry(_ entry: VoiceDeveloperLog.Entry) -> String {
        ["\(time(entry.at)) \(title(entry.kind))", text(entry)].filter { !$0.isEmpty }.joined(separator: "\n")
    }

    static let setUpTitle = String(localized: "Set-up", comment: "Voice model log: section with the instructions and tools the model was given")
    static let logTitle = String(localized: "Log", comment: "Voice model log: section with everything sent and received")

    @MainActor
    static func all(_ conversation: VoiceDeveloperLog.Conversation) -> String {
        let setup = conversation.setup.map { parts($0).map { "\($0.title)\n\($0.text)" } } ?? [noSetUp]
        let dropped = conversation.dropped > 0 ? [droppedNote(conversation.dropped)] : []
        return ([setUpTitle] + setup + [logTitle] + dropped + conversation.entries.map(entry)).joined(separator: "\n\n") + "\n"
    }

    static let noSetUp = String(localized: "It went out before developer mode was switched on.", comment: "Voice model log: why the set-up is not there")

    static func droppedNote(_ count: Int) -> String {
        String(localized: "The oldest entries made room for newer ones (\(count)).", comment: "Voice model log: the log is limited; the placeholder is how many entries are gone")
    }
}

/// The log as a text file for the share sheet; written only when it is shared.
struct VoiceLogFile: Transferable {
    let text: @MainActor @Sendable () -> String

    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .plainText) { file in Data(await file.text().utf8) }
            .suggestedFileName("voice-model-log.txt")
    }
}

/// Everything the voice model was told in one conversation, and what came back.
struct VoiceModelSheet: View {
    static let title = String(localized: "What the voice model knows", comment: "Developer mode: row in the chat that opens everything the voice model was sent and answered")

    let log: VoiceDeveloperLog
    let request: VoiceLogRequest
    @State private var opened: Set<String>
    /// The tapped call's entry, until the list stands at it.
    @State private var target: UUID?
    @Environment(\.dismiss) private var dismiss

    init(log: VoiceDeveloperLog, request: VoiceLogRequest) {
        self.log = log
        self.request = request
        let entry = request.call.flatMap { call in
            log.conversation(request.conversation)?.entries.first { $0.kind == .toolCall && $0.call == call }
        }
        _opened = State(initialValue: Set(entry.map { [$0.id.uuidString] } ?? []))
        _target = State(initialValue: entry?.id)
    }

    var body: some View {
        NavigationStack {
            Group {
                if let conversation = log.conversation(request.conversation) {
                    content(conversation)
                } else {
                    Text("This is no longer kept.", comment: "Voice model log: the conversation was dropped, or developer mode was switched off")
                        .foregroundStyle(DCTheme.inkMuted)
                        .padding(DCTheme.space4)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                }
            }
            .background(DCTheme.ground)
            .navigationTitle(Text("Voice model", comment: "Developer mode: title of the sheet with everything the voice model was sent and answered; short, buttons on both sides"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if let conversation = log.conversation(request.conversation) {
                    ToolbarItemGroup(placement: .topBarLeading) {
                        Button {
                            UIPasteboard.general.string = VoiceLogText.all(conversation)
                            DCHaptics.success()
                        } label: {
                            Label(String(localized: "Copy all", comment: "Voice model log: copies the whole log as text"), systemImage: "doc.on.doc")
                        }
                        .accessibilityIdentifier("voiceDevCopyAll")
                        ShareLink(item: VoiceLogFile { VoiceLogText.all(conversation) }, preview: SharePreview(Self.title))
                            .accessibilityIdentifier("voiceDevShare")
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.accessibilityIdentifier("voiceDevDone")
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func content(_ conversation: VoiceDeveloperLog.Conversation) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: DCTheme.space3) {
                    header(VoiceLogText.setUpTitle)
                    if let setup = conversation.setup {
                        ForEach(VoiceLogText.parts(setup)) { part in
                            block(part.id, title: part.title, symbol: nil, time: nil, text: part.text, copies: part.text, identifier: "voiceDevSetUp-\(part.id)")
                        }
                    } else {
                        note(VoiceLogText.noSetUp)
                    }
                    header(VoiceLogText.logTitle)
                    if let setup = conversation.setup {
                        note(String(
                            localized: "This is what was sent and received. Google shortens long conversations itself (from \(setup.shortensAt.formatted()) tokens on), so the model may no longer remember all of it.",
                            comment: "Voice model log: above the entries; the placeholder is a number"
                        ))
                    }
                    if conversation.dropped > 0 { note(VoiceLogText.droppedNote(conversation.dropped)) }
                    ForEach(conversation.entries) { entry in
                        block(
                            entry.id.uuidString, title: VoiceLogText.title(entry.kind), symbol: VoiceLogText.symbol(entry.kind),
                            time: VoiceLogText.time(entry.at), text: VoiceLogText.text(entry), copies: VoiceLogText.entry(entry),
                            isMarked: entry.kind == .toolCall && entry.call == request.call && request.call != nil,
                            picture: entry.picture?.jpeg, identifier: "voiceDevEntry-\(entry.kind)"
                        )
                    }
                }
                .frame(maxWidth: 860, alignment: .leading)
                .frame(maxWidth: .infinity)
                .padding(DCTheme.space4)
            }
            .accessibilityIdentifier("voiceDevLog")
            // In an iPhone sheet the first layout has no height, and a scroll (or a scroll position) from then is lost.
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                guard height > 0, let target else { return }
                proxy.scrollTo(target, anchor: .top)
                self.target = nil
            }
        }
    }

    private func header(_ title: String) -> some View {
        Text(verbatim: title).font(.headline).foregroundStyle(DCTheme.ink).accessibilityAddTraits(.isHeader)
    }

    private func note(_ text: String) -> some View {
        Text(verbatim: text).font(.footnote).foregroundStyle(DCTheme.inkMuted).fixedSize(horizontal: false, vertical: true)
    }

    private func block(
        _ id: String, title: String, symbol: String?, time: String?, text: String, copies: String, isMarked: Bool = false,
        picture: Data? = nil, identifier: String
    ) -> some View {
        VoiceLogBlock(
            title: title, symbol: symbol, time: time, text: text, copies: copies, isMarked: isMarked, picture: picture, identifier: identifier, isOpen: opened.contains(id),
            onToggle: { if opened.contains(id) { opened.remove(id) } else { opened.insert(id) } }
        )
    }
}

/// One entry: a few lines, all of it after a tap.
private struct VoiceLogBlock: View {
    let title: String
    let symbol: String?
    let time: String?
    let text: String
    let copies: String
    let isMarked: Bool
    let picture: Data?
    let identifier: String
    let isOpen: Bool
    let onToggle: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    /// Small, and as wide as the sheet after a tap.
    private var isLong: Bool {
        picture != nil || text.count > (dynamicTypeSize.isAccessibilitySize ? 40 : 140) || text.filter(\.isNewline).count > 3
    }

    var body: some View {
        HStack(alignment: .top, spacing: DCTheme.space2) {
            Button {
                guard isLong else { return }
                DCHaptics.tap()
                onToggle()
            } label: {
                VStack(alignment: .leading, spacing: DCTheme.space1) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        if let symbol { Image(systemName: symbol).font(.caption2.weight(.bold)).foregroundStyle(DCTheme.goldInk).accessibilityHidden(true) }
                        Text(verbatim: title).font(.caption.weight(.semibold)).foregroundStyle(DCTheme.ink)
                        if isLong {
                            Image(systemName: isOpen ? "chevron.up" : "chevron.down").font(.caption2.weight(.semibold)).foregroundStyle(DCTheme.inkFaint)
                                .accessibilityHidden(true)
                        }
                        Spacer(minLength: 0)
                    }
                    if let time { Text(verbatim: time).font(.caption2.monospacedDigit()).foregroundStyle(DCTheme.inkMuted) }
                    if !text.isEmpty {
                        Text(verbatim: text)
                            .font(.caption.monospaced())
                            .foregroundStyle(DCTheme.ink)
                            .lineLimit(isOpen || !isLong ? nil : 4)
                            .multilineTextAlignment(.leading)
                    }
                    if let picture, let image = UIImage(data: picture) {
                        Image(uiImage: image)
                            .resizable()
                            .scaledToFit()
                            .frame(maxWidth: isOpen ? .infinity : 120, maxHeight: isOpen ? .infinity : 120, alignment: .leading)
                            .accessibilityHidden(true)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .topLeading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityValue(isLong ? (isOpen ? Text("Expanded") : Text("Collapsed")) : Text(verbatim: ""))
            .accessibilityIdentifier(identifier)
            Button {
                UIPasteboard.general.string = copies
                DCHaptics.success()
            } label: {
                Image(systemName: "doc.on.doc").font(.caption.weight(.semibold)).foregroundStyle(DCTheme.goldInk)
                    .dynamicTypeSize(...DynamicTypeSize.accessibility1)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Copy \(title)", comment: "Voice model log: copies one entry; the placeholder is what kind of entry it is"))
            .accessibilityIdentifier("voiceDevCopy")
        }
        .padding(.leading, DCTheme.space3)
        .padding(.vertical, DCTheme.space1)
        .background(DCTheme.surfaceRaised)
        .overlay(alignment: .leading) { if isMarked { Rectangle().fill(DCTheme.gold).frame(width: 4) } }
        .clipShape(RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous))
    }
}
