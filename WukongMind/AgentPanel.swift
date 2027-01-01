import SwiftUI
import UIKit

// MARK: - Unified Agent Runs & Status Line

enum BrowserAgentPanelView {
    static func formatDuration(_ duration: TimeInterval) -> String {
        if duration < 1 {
            return String(format: "%.1f s", max(0.1, duration))
        }
        return String(format: "%.0f s", duration.rounded())
    }

    static func formatTokens(_ count: Int) -> String {
        if count >= 1_000 {
            return String(format: "%.1fk", Double(count) / 1_000.0)
        }
        return "\(count)"
    }

    /// The footer's line. While a run waits on the model, the words for it are the waiting
    /// row's (`AgentWaitingRow`), so they never stand twice on screen.
    static func statusText(
        runState: BrowserAgentRunState,
        developerMode: Bool,
        totalTokens: Int
    ) -> String? {
        let base: String
        switch runState {
        case .running(let step, _):
            if step <= 0 {
                base = String(localized: "Working", comment: "Agent status line before the first tool step")
            } else {
                base = String(localized: "Working · step \(step)", comment: "Agent status line while executing a step")
            }
            if developerMode && totalTokens > 0 {
                let tokensPart = String(localized: "\(formatTokens(totalTokens)) tokens", comment: "Browser agent footer token counter")
                return "\(base) · \(tokensPart)"
            }
            return base
        case .completed(let steps, let duration):
            base = String(localized: "Done · \(steps) steps · \(formatDuration(duration))", comment: "Browser agent footer status when a run finishes")
            if developerMode {
                let tokensPart = String(localized: "\(formatTokens(totalTokens)) tokens", comment: "Browser agent footer token counter")
                return "\(base) · \(tokensPart)"
            }
            return base
        case .idle, .stopped, .stepLimitReached, .failed:
            return nil
        }
    }
}

struct AgentStatusLine: View {
    let session: BrowserAgentSession
    let developerMode: Bool
    /// A Your step is waiting: the status reads "Waiting for you".
    var waitingForYou = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let state = session.runState
        if let text = BrowserAgentPanelView.statusText(
            runState: state,
            developerMode: developerMode,
            totalTokens: session.tokenUsage.totalTokens
        ) {
            let singleLineLimit: Int? = dynamicTypeSize.isAccessibilitySize ? nil : 1
            let isCompleted: Bool = {
                if case .completed = state { return true }
                return false
            }()
            HStack(spacing: 8) {
                if isCompleted {
                    Image(systemName: "checkmark")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(DCTheme.success)
                        .accessibilityHidden(true)
                }
                Text(verbatim: waitingForYou
                    ? String(localized: "Waiting for you", comment: "Agent status line while a step is handed to the person (Your step)")
                    : text)
                    .font(.caption.weight(isCompleted ? .medium : .semibold))
                    .foregroundStyle(isCompleted ? DCTheme.inkMuted : DCTheme.goldInk)
                    .monospacedDigit()
                    .lineLimit(singleLineLimit)
                Spacer(minLength: 0)
            }
            .frame(minHeight: 40)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("agentStatusLine")
        }
    }
}

/// The temporary row at the end of a run that is waiting on the model: where the next tool
/// row will appear, with the same turning ring. A running tool or a question has its own.
struct AgentWaitingRow: View {
    /// A quick hand-off between two tools shows no row.
    static let delay = Duration.milliseconds(300)

    let run: BrowserAgentRun
    let session: BrowserAgentSession
    let gate: AgentConfirmationGate
    var developerMode = false

    static func text(run: BrowserAgentRun, confirmationWaiting: Bool, retry: ModelRetry?) -> String? {
        guard run.state.isRunning, !confirmationWaiting, !run.toolCalls.contains(where: \.isRunning) else { return nil }
        if let retry {
            return String(localized: "Reconnecting, \(retry.attempt) of \(retry.of)", comment: "Agent waiting row while a model request is sent again after a network or server error; the numbers are the try and the most tries")
        }
        return String(localized: "Thinking about the next step…", comment: "Agent waiting row while the model decides what to do next")
    }

    var body: some View {
        if let text = Self.text(run: run, confirmationWaiting: !gate.pending.isEmpty, retry: session.retry) {
            Delayed(label: text, owner: developerMode ? .agent : nil)
        }
    }

    /// Takes its place at once and shows after `delay`, so nothing below it moves later.
    private struct Delayed: View {
        let label: String
        let owner: DevRowOwner?
        @State private var shown = false

        var body: some View {
            DCToolRow(label: label, state: .running, rowIdentifier: "agentWaitingRow", owner: owner)
                .opacity(shown ? 1 : 0)
                .accessibilityHidden(!shown)
                .task {
                    guard (try? await Task.sleep(for: AgentWaitingRow.delay)) != nil else { return }
                    withDCAnimation(DCMotion.quick) { shown = true }
                }
        }
    }
}

/// One row of the Agent conversation: a run (by index and id), or a voice turn. In developer mode also the start of a
/// voice conversation and each tool call of the voice model.
enum ConversationItem: Identifiable, Equatable {
    case run(index: Int, id: UUID, startedAt: Date)
    case voice(BrowserAgentMessage)
    case voiceStart(id: UUID, at: Date)
    case voiceCall(VoiceDeveloperLog.Call)

    var id: UUID {
        switch self {
        case .run(_, let id, _): id
        case .voice(let message): message.id
        case .voiceStart(let id, _): id
        case .voiceCall(let call): call.id
        }
    }

    var date: Date {
        switch self {
        case .run(_, _, let startedAt): startedAt
        case .voice(let message): message.createdAt
        case .voiceStart(_, let at): at
        case .voiceCall(let call): call.at
        }
    }
}

extension VoiceDeveloperLog {
    /// How many conversations have rows; the log holds more.
    static let shownConversations = 2

    /// The rows of one chat: where each of the last voice conversations started, and its tool calls.
    func rows(in chat: UUID?) -> [ConversationItem] {
        guard let chat else { return [] }
        return conversations.suffix(Self.shownConversations).flatMap { conversation in
            (conversation.chat == chat ? [.voiceStart(id: conversation.id, at: conversation.startedAt)] : [])
                + conversation.calls.filter { $0.chat == chat }.map(ConversationItem.voiceCall)
        }
    }
}

@MainActor
private final class TimelineCache {
    struct Stamp: Equatable { let id: UUID; let startedAt: Date }
    struct Split {
        let lazyItems: [ConversationItem]
        let eagerItems: [ConversationItem]
        let lazyRuns: [BrowserAgentRun]
    }
    private var stamps: [Stamp]?
    private var voices: [BrowserAgentMessage]?
    private var voiceRows: [ConversationItem] = []
    private var lastSplitEager: Bool?
    private var items: [ConversationItem] = []
    private var lazyItems: [ConversationItem] = []
    private var eagerItems: [ConversationItem] = []
    private var lazyRuns: [BrowserAgentRun] = []

    func split(runs: [BrowserAgentRun], messages: [BrowserAgentMessage], voiceRows nextRows: [ConversationItem], isRunning: Bool) -> Split {
        let nextStamps = runs.map { Stamp(id: $0.id, startedAt: $0.startedAt) }
        let nextVoices = messages.filter(\.role.isVoice)
        if nextStamps != stamps || nextVoices != voices || nextRows != voiceRows {
            stamps = nextStamps
            voices = nextVoices
            voiceRows = nextRows
            lastSplitEager = nil
            items = PerfProbe.time("BrowserAgentRunsView.timeline") {
                let raw = nextStamps.enumerated().map { ConversationItem.run(index: $0.offset, id: $0.element.id, startedAt: $0.element.startedAt) }
                    + nextVoices.map(ConversationItem.voice) + nextRows
                return raw.enumerated().sorted { lhs, rhs in
                    lhs.element.date == rhs.element.date ? lhs.offset < rhs.offset : lhs.element.date < rhs.element.date
                }.map(\.element)
            }
        }
        let splitEager = isRunning && runs.last?.state.isRunning == true
        if splitEager != lastSplitEager {
            lastSplitEager = splitEager
            if splitEager, let latestID = runs.last?.id, let pivot = items.lastIndex(where: { $0.id == latestID }) {
                lazyItems = Array(items[..<pivot])
                eagerItems = Array(items[pivot...])
            } else {
                lazyItems = items
                eagerItems = []
            }
        }
        let lazyRunCount = splitEager ? max(0, runs.count - 1) : runs.count
        if lazyRuns.count != lazyRunCount {
            lazyRuns = Array(runs.prefix(lazyRunCount))
        } else if splitEager, lazyRunCount > 0 {
            if lazyRuns[lazyRunCount - 1].id != runs[lazyRunCount - 1].id
                || lazyRuns[lazyRunCount - 1].state != runs[lazyRunCount - 1].state {
                lazyRuns = Array(runs.prefix(lazyRunCount))
            }
        } else if lazyRunCount > 0, runs.prefix(lazyRunCount) != lazyRuns[...] {
            lazyRuns = Array(runs.prefix(lazyRunCount))
        }
        return Split(lazyItems: lazyItems, eagerItems: eagerItems, lazyRuns: lazyRuns)
    }
}

@MainActor
final class ForumSourcesCache {
    struct Key: Equatable { let reply: String; let shapeRowIDs: [UUID]; let siteURL: String }
    struct Value: Equatable { let annotatedReply: String; let sources: [AgentSources.Source]; let siteURL: String }
    private var entries: [UUID: (key: Key, value: Value?)] = [:]

    func resolve(for run: BrowserAgentRun, reply: String, siteURL: String, app: AppModel) -> Value? {
        let shapeRows = run.toolCalls.filter { $0.shape != nil && !$0.isRunning }
        if let saved = run.continuedFrom {
            let key = Key(reply: reply, shapeRowIDs: [], siteURL: saved.siteURL)
            if let cached = entries[run.id], cached.key == key { return cached.value }
            let sources = saved.sources.compactMap(\.source), parse = app.linkParser(for: saved)
            let value = Value(annotatedReply: AgentSources.annotate(reply, sources: sources, parse: parse), sources: sources, siteURL: saved.siteURL)
            entries[run.id] = (key, value)
            return value
        }
        guard !shapeRows.isEmpty else { entries.removeValue(forKey: run.id); return nil }
        let key = Key(reply: reply, shapeRowIDs: shapeRows.map(\.id), siteURL: siteURL)
        if let cached = entries[run.id], cached.key == key { return cached.value }
        let value: Value? = PerfProbe.time("BrowserAgentRunsView.forumSources") {
            let shapes = shapeRows.compactMap(\.shape)
            let parse = app.linkParser(siteURL: siteURL, shapes: shapes)
            let sources = AgentSources.extract(from: reply, visits: AgentSources.visits(of: shapes), parse: parse)
            return Value(annotatedReply: AgentSources.annotate(reply, sources: sources, parse: parse), sources: sources, siteURL: siteURL)
        }
        entries[run.id] = (key, value)
        return value
    }
}

struct ParsedSummary: Equatable {
    var input: DrawerSummarySections.Input?
    var sections = 0
    var hasCitations = false
    var rows: [MarkdownRow] = []
    static let empty = ParsedSummary()

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.input == rhs.input && lhs.sections == rhs.sections && lhs.hasCitations == rhs.hasCitations
    }
}

@MainActor
final class ParsedSummaryCache {
    private var lastInput: DrawerSummarySections.Input?
    private var lastOutput = ParsedSummary.empty

    func parsed(for input: DrawerSummarySections.Input) -> ParsedSummary {
        if input != lastInput {
            lastInput = input
            let res = DrawerSummarySections.parsed(for: input)
            lastOutput = ParsedSummary(input: input, sections: res.sections, hasCitations: res.hasCitations, rows: res.rows)
        }
        return lastOutput
    }
}

struct TopicSummarySnapshot: Equatable {
    let topicKey: String; let summary: String; let hasSummary: Bool
    let totalPosts: Int?; let summaryPostCount: Int?; let url: URL?
}

struct AgentRunsContext: Equatable {
    var developerMode = false
    var isBrowserAgentReady = false
    var openTabIDs: Set<String> = []
    var currentTabID = ""
    var pageSiteURL: String?
    var forumsCount = 0
    var cardRowID: UUID?
    var currentTopicSummary: TopicSummarySnapshot?
    var scriptsModelDisplayName = ""

    init() {}

    @MainActor
    init(app: AppModel, tabs: BrowserTabs) {
        developerMode = app.settings.agentDeveloperMode
        isBrowserAgentReady = app.settings.readiness(for: .browserAgent, appleIntelligence: .unavailable(.deviceNotEligible)) == .ready
        openTabIDs = Set(tabs.tabs.lazy.map(\.id))
        currentTabID = tabs.currentTabID
        pageSiteURL = app.pageContext.siteURL
        forumsCount = app.forums.count
        scriptsModelDisplayName = app.scriptsModelDisplayName
        if let topicKey = app.currentTopic?.topicKey {
            let s = app.currentSession
            currentTopicSummary = TopicSummarySnapshot(
                topicKey: topicKey, summary: s?.summary ?? "", hasSummary: s?.hasSummary == true,
                totalPosts: s?.totalPosts, summaryPostCount: s?.summaryPostCount, url: s?.url ?? app.currentTopic?.url
            )
        }
    }
}

struct BrowserAgentRunsView: View {
    let app: AppModel
    let session: BrowserAgentSession
    var context: AgentRunsContext?
    @Binding var expandedToolRowIDs: Set<UUID>
    /// Opens a source of an answer in the browser.
    var onOpenURL: ((URL) -> Void)?
    @State private var manuallyExpandedRunIDs: Set<UUID> = []
    @State private var screenshotSheet: ScreenshotSheetItem?
    @State private var voiceLogSheet: VoiceLogRequest?
    @State private var timelineCache = TimelineCache()
    @State private var sourcesCache = ForumSourcesCache()
    @State private var cardArrivals = CardArrivals()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(
        app: AppModel,
        session: BrowserAgentSession,
        context: AgentRunsContext? = nil,
        expandedToolRowIDs: Binding<Set<UUID>>,
        onOpenURL: ((URL) -> Void)? = nil
    ) {
        self.app = app
        self.session = session
        self.context = context
        _expandedToolRowIDs = expandedToolRowIDs
        self.onOpenURL = onOpenURL
    }

    var body: some View {
        let _ = PerfProbe.hit("BrowserAgentRunsView.body")
        if let context {
            runsBody(context: context)
        } else {
            StandaloneRunsObserver(app: app, tabs: app.tabs) { runsBody(context: $0) }
        }
    }

    static func scrollID(for id: UUID) -> String { TranscriptFollow.Anchor.runScrollID(for: id) }

    private func runsBody(context: AgentRunsContext) -> some View {
        let runs = session.runs
        let latestRunID = runs.last?.id
        cardArrivals.observe(session, latest: runs.last, pending: app.agentConfirmations.pending.map(\.id))
        let resumed = BrowserAgentRun.resumed(in: runs)
        let split = timelineCache.split(runs: runs, messages: session.messages, voiceRows: voiceRows(context), isRunning: session.isRunning)
        let hasEager = !split.eagerItems.isEmpty
        let latestToolRowIDs: Set<UUID> = (!hasEager || expandedToolRowIDs.isEmpty) ? [] : Set((runs.last?.toolCalls ?? []).map(\.id))
        let earlierModel = EarlierConversationItemsView.Model(
            items: split.lazyItems, runs: split.lazyRuns, resumed: resumed,
            latestRunID: hasEager ? nil : latestRunID, spokenMessageID: session.spokenMessageID,
            context: context,
            manuallyExpandedRunIDs: (!hasEager || manuallyExpandedRunIDs.isEmpty) ? manuallyExpandedRunIDs : manuallyExpandedRunIDs.subtracting(latestRunID.map { [$0] } ?? []),
            expandedToolRowIDs: (!hasEager || expandedToolRowIDs.isEmpty) ? expandedToolRowIDs : expandedToolRowIDs.subtracting(latestToolRowIDs)
        )
        return VStack(alignment: .leading, spacing: 12) {
            if !split.lazyItems.isEmpty {
                EarlierConversationItemsView(
                    model: earlierModel, app: app, session: session, sourcesCache: sourcesCache,
                    onToggleSteps: { toggleSet(&manuallyExpandedRunIDs, id: $0) },
                    onToggleToolRow: { toggleSet(&expandedToolRowIDs, id: $0) },
                    onShowScreenshot: { screenshotSheet = $0 }, onShowVoiceLog: { voiceLogSheet = $0 }, onOpenURL: onOpenURL
                )
                .equatable()
                .accessibilityElement(children: .contain)
                .accessibilitySortPriority(2)
                .transition(.identity)
            }
            if !split.eagerItems.isEmpty {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(Array(split.eagerItems.enumerated()), id: \.element.id) { offset, item in
                        Self.itemView(
                            item: item, runs: runs, resumed: resumed, latestRunID: latestRunID, spokenMessageID: session.spokenMessageID, context: context,
                            manuallyExpandedRunIDs: manuallyExpandedRunIDs, expandedToolRowIDs: expandedToolRowIDs,
                            app: app, session: session, sourcesCache: sourcesCache,
                            onToggleSteps: { toggleSet(&manuallyExpandedRunIDs, id: $0) },
                            onToggleToolRow: { toggleSet(&expandedToolRowIDs, id: $0) },
                            onShowScreenshot: { screenshotSheet = $0 }, onShowVoiceLog: { voiceLogSheet = $0 }, onOpenURL: onOpenURL
                        )
                        .id(Self.scrollID(for: item.id))
                        .accessibilitySortPriority(Double(1_000 - offset))
                        .transition(.identity)
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilitySortPriority(1)
            }
        }
        .accessibilityElement(children: .contain)
        .environment(\.cardArrivals, cardArrivals)
        .sheet(item: $screenshotSheet) { item in
            DCScreenshotSheet(item: item)
        }
        .sheet(item: $voiceLogSheet) { VoiceModelSheet(log: app.voiceLog, request: $0) }
    }

    /// Developer mode's rows; without it the log is not looked at, so the chat does not follow it.
    private func voiceRows(_ context: AgentRunsContext) -> [ConversationItem] {
        guard context.developerMode, let tab = app.tabs.tabs.first(where: { $0.agentSession === session }) else { return [] }
        return app.voiceLog.rows(in: tab.conversationID)
    }

    @MainActor
    @ViewBuilder
    fileprivate static func itemView(
        item: ConversationItem, runs: [BrowserAgentRun], resumed: [UUID: RunResumption], latestRunID: UUID?, spokenMessageID: UUID?, context: AgentRunsContext,
        manuallyExpandedRunIDs: Set<UUID>, expandedToolRowIDs: Set<UUID>,
        app: AppModel, session: BrowserAgentSession, sourcesCache: ForumSourcesCache,
        onToggleSteps: @escaping (UUID) -> Void, onToggleToolRow: @escaping (UUID) -> Void,
        onShowScreenshot: @escaping (ScreenshotSheetItem) -> Void, onShowVoiceLog: @escaping (VoiceLogRequest) -> Void, onOpenURL: ((URL) -> Void)?
    ) -> some View {
        switch item {
        case .run(let index, let runID, _):
            if index < runs.count, runs[index].id == runID {
                let run = runs[index]
                let showableTabs = Set(run.toolCalls.lazy.compactMap { row -> String? in
                    guard !row.isRunning, !row.isError, let id = row.openedTabID,
                          context.openTabIDs.contains(id), context.currentTabID != id else { return nil }
                    return id
                })
                let showsFailure: Bool = if case .failed = run.state { context.isBrowserAgentReady } else { false }
                let siteURL: String = {
                    guard !run.assistantText.isEmpty else { return "" }
                    let sample = run.toolCalls.lazy.compactMap { row -> URL? in
                        guard !row.isRunning, let shape = row.shape else { return nil }
                        switch shape {
                        case .thread(let t): return URL(string: t.url)
                        case .list(let l): return l.items.first.flatMap { URL(string: $0.url) }
                        }
                    }.first
                    return sample.flatMap { app.siteURL(containing: $0) } ?? ""
                }()
                let hasSummaryCard = run.toolCalls.contains { $0.toolName == "summarize_topic" && !$0.isRunning && !$0.isError }
                let ownsSummaryCard = hasSummaryCard && context.currentTopicSummary.map { snap in
                    run.toolCalls.contains { row in
                        guard row.toolName == "summarize_topic", !row.isRunning, !row.isError, case .thread(let t) = row.shape else { return false }
                        return app.session(forThreadShape: t)?.topicKey == snap.topicKey
                    }
                } == true
                let hasScriptCards = !BrowserAgentRunsView.savedScriptEntries(in: run).isEmpty
                AgentRunSectionView(
                    model: .init(
                        run: run, isLatest: run.id == latestRunID, developerMode: context.developerMode,
                        showsFailureCard: showsFailure,
                        resumedAs: resumed[run.id],
                        stepsExpanded: manuallyExpandedRunIDs.contains(run.id),
                        expandedRowIDs: expandedToolRowIDs.isEmpty ? [] : Set(run.toolCalls.lazy.map(\.id).filter { expandedToolRowIDs.contains($0) }),
                        showableTabIDs: showableTabs, forumSiteURL: siteURL,
                        cardRowID: ownsSummaryCard ? context.cardRowID : nil,
                        currentTopicSummary: hasSummaryCard ? context.currentTopicSummary : nil,
                        scriptsModelDisplayName: hasScriptCards ? context.scriptsModelDisplayName : "",
                        newestSummaryRowID: run.toolCalls.contains { $0.toolName == "summarize_topic" } ? BrowserAgentRunsView.newestSummaryRowID(in: runs) : nil
                    ),
                    app: app, session: session, sourcesCache: sourcesCache,
                    onToggleSteps: { onToggleSteps(run.id) },
                    onToggleToolRow: onToggleToolRow,
                    onShowScreenshot: onShowScreenshot,
                    onOpenURL: onOpenURL
                )
                .equatable()
            }
        case .voice(let message):
            DCVoiceBubble(
                text: message.text, isUser: message.role == .voiceUser, isEdited: message.originalText != nil,
                onCorrect: message.id == spokenMessageID ? { app.drafts.perform(.correct(message)) } : nil,
                mark: context.developerMode && message.role == .voiceUser ? VoiceMarkButton(app: app, message: message.id) : nil
            )
        case .voiceStart(let id, _):
            VoiceKnowsRow { onShowVoiceLog(VoiceLogRequest(conversation: id)) }
        case .voiceCall(let call):
            VoiceCallItem(
                call: call, isExpanded: expandedToolRowIDs.contains(call.id), session: session,
                onToggle: { onToggleToolRow(call.id) },
                onShowLog: { onShowVoiceLog(VoiceLogRequest(conversation: call.conversation, call: call.id)) }
            )
        }
    }

    private func toggleSet(_ set: inout Set<UUID>, id: UUID) {
        withAnimation(DCMotion.respecting(reduceMotion, DCMotion.quick)) {
            if set.contains(id) { set.remove(id) } else { set.insert(id) }
        }
    }
}

/// The row of a voice tool call, with the way to the run it started.
private struct VoiceCallItem: View {
    let call: VoiceDeveloperLog.Call
    let isExpanded: Bool
    let session: BrowserAgentSession
    let onToggle: () -> Void
    let onShowLog: () -> Void
    @Environment(\.showAgentRun) private var showAgentRun

    var body: some View {
        VoiceCallRow(call: call, isExpanded: isExpanded, onToggle: onToggle, onShowLog: onShowLog) {
            if let run = call.run(in: session.runs) { showAgentRun?(run.id) }
        }
    }
}

private struct EarlierConversationItemsView: View, Equatable {
    struct Model: Equatable {
        let items: [ConversationItem]
        let runs: [BrowserAgentRun]
        let resumed: [UUID: RunResumption]
        let latestRunID: UUID?
        let spokenMessageID: UUID?
        let context: AgentRunsContext
        let manuallyExpandedRunIDs: Set<UUID>
        let expandedToolRowIDs: Set<UUID>
    }
    let model: Model
    let app: AppModel
    let session: BrowserAgentSession
    let sourcesCache: ForumSourcesCache
    let onToggleSteps: (UUID) -> Void
    let onToggleToolRow: (UUID) -> Void
    let onShowScreenshot: (ScreenshotSheetItem) -> Void
    let onShowVoiceLog: (VoiceLogRequest) -> Void
    let onOpenURL: ((URL) -> Void)?

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.model == rhs.model && ObjectIdentifier(lhs.app) == ObjectIdentifier(rhs.app) && ObjectIdentifier(lhs.session) == ObjectIdentifier(rhs.session)
    }

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 12) {
            ForEach(Array(model.items.enumerated()), id: \.element.id) { offset, item in
                BrowserAgentRunsView.itemView(
                    item: item, runs: model.runs, resumed: model.resumed, latestRunID: model.latestRunID, spokenMessageID: model.spokenMessageID, context: model.context,
                    manuallyExpandedRunIDs: model.manuallyExpandedRunIDs, expandedToolRowIDs: model.expandedToolRowIDs,
                    app: app, session: session, sourcesCache: sourcesCache,
                    onToggleSteps: onToggleSteps, onToggleToolRow: onToggleToolRow,
                    onShowScreenshot: onShowScreenshot, onShowVoiceLog: onShowVoiceLog, onOpenURL: onOpenURL
                )
                .id(BrowserAgentRunsView.scrollID(for: item.id))
                .accessibilitySortPriority(Double(100_000 - offset))
                .transition(.identity)
            }
        }
    }
}

private struct StandaloneRunsObserver<Content: View>: View {
    @ObservedObject var app: AppModel
    @ObservedObject var tabs: BrowserTabs
    let content: (AgentRunsContext) -> Content
    var body: some View { content(AgentRunsContext(app: app, tabs: tabs)) }
}

/// Reads the gate for a running tool row: the kind of the Your step waiting on this call, if any.
private struct YourStepRowReader<Content: View>: View {
    let gate: AgentConfirmationGate
    let tool: String
    let isRunning: Bool
    @ViewBuilder let content: (AgentConfirmation?) -> Content
    var body: some View {
        content(isRunning ? gate.pending.last { $0.kind != nil && $0.tool == tool } : nil)
    }
}

private struct LatestRunConfirmationsView: View {
    let runID: UUID
    let gate: AgentConfirmationGate
    @Environment(\.cardArrivals) private var cardArrivals
    var body: some View {
        if let item = gate.current {
            AgentRequestCard(confirmation: item, gate: gate)
                .dcRiseIn(cardArrivals, run: runID, card: item.id)
                .onAppear { gate.cardShown(item.id) }
                .id(item.id)
        }
    }
}

private struct AgentRunSectionView: View, Equatable {
    struct Model: Equatable {
        let run: BrowserAgentRun
        let isLatest: Bool
        let developerMode: Bool
        let showsFailureCard: Bool
        /// How the next run picked this one up: its card is then one line.
        let resumedAs: RunResumption?
        let stepsExpanded: Bool
        let expandedRowIDs: Set<UUID>
        let showableTabIDs: Set<String>
        let forumSiteURL: String
        let cardRowID: UUID?
        let currentTopicSummary: TopicSummarySnapshot?
        let scriptsModelDisplayName: String
        /// The newest `summarize_topic` card of the conversation: the only one open by default.
        let newestSummaryRowID: UUID?
    }

    let model: Model
    let app: AppModel
    let session: BrowserAgentSession
    let sourcesCache: ForumSourcesCache
    let onToggleSteps: () -> Void
    let onToggleToolRow: (UUID) -> Void
    let onShowScreenshot: (ScreenshotSheetItem) -> Void
    let onOpenURL: ((URL) -> Void)?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.cardArrivals) private var cardArrivals
    @Environment(\.answerExtents) private var answerExtents

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.model == rhs.model && ObjectIdentifier(lhs.app) == ObjectIdentifier(rhs.app) && ObjectIdentifier(lhs.session) == ObjectIdentifier(rhs.session)
    }

    private var run: BrowserAgentRun { model.run }

    var body: some View {
        let _ = PerfProbe.hit("BrowserAgentRunsView.runSection")
        VStack(alignment: .leading, spacing: 10) {
            // A hand-off's request already shows as the voice bubble before it.
            // A retry or continue repeats the request above it.
            if run.origin != .voice, run.resumption == nil {
                if let quote = run.quote {
                    QuotedText(text: quote, color: DCTheme.ink)
                        .padding(.leading, 44)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                        .accessibilityIdentifier("agentUserQuote")
                }
                if run.question != nil {
                    UserPromptBubble(text: run.prompt, menu: QuestionMenu(text: run.prompt, session: session) { app.drafts.perform(.edit(run)) })
                } else {
                    UserPromptBubble(text: run.prompt)
                }
                if let titles = run.pickedTabs, !titles.isEmpty {
                    Label {
                        Text("With \(titles.joined(separator: " · "))", comment: "Under a sent question: the titles of the other tabs it was about")
                            .lineLimit(2)
                    } icon: {
                        Image(systemName: "square.on.square")
                    }
                    .font(.caption)
                    .foregroundStyle(DCTheme.inkMuted)
                    .padding(.leading, 44)
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("agentUserTabs")
                }
            }

            if !run.toolCalls.isEmpty || run.state.isRunning {
                toolCallsSection(for: run)
                    .animation(DCMotion.respecting(reduceMotion, DCMotion.quick), value: run.state.isRunning)
            }

            if let research = run.research {
                ResearchProgressView(run: run, summary: research, isLatest: model.isLatest, session: session, onOpenURL: onOpenURL)
            }

            if model.isLatest {
                LatestRunConfirmationsView(runID: run.id, gate: app.agentConfirmations)
            }

            ForEach(run.additions ?? []) { addition in
                VStack(alignment: .trailing, spacing: DCTheme.space1) {
                    UserPromptBubble(text: addition.text)
                    if !addition.isTaken {
                        Text("Waiting: the Agent reads this before its next step", comment: "Under a message typed while the Agent works, until the Agent has it")
                            .font(.footnote)
                            .foregroundStyle(DCTheme.inkMuted)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("agentAdditionWaiting")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .trailing)
            }

            let savedEntries = BrowserAgentRunsView.savedScriptEntries(in: run)
            if !savedEntries.isEmpty {
                ForEach(savedEntries) { entry in
                    AgentScriptCardView(app: app, entry: entry, scriptsModelDisplayName: model.scriptsModelDisplayName)
                        .dcRiseIn(cardArrivals, run: run.id, card: entry.id)
                }
                DCSavedNote(animateDone: model.isLatest && !session.doneShownRunIDs.contains(run.id)) {
                    session.markSavedNoteDoneShown(for: run.id)
                }
            }

            let reply = run.assistantText.trimmingCharacters(in: .whitespacesAndNewlines)
            if !reply.isEmpty {
                let forum = sourcesCache.resolve(for: run, reply: reply, siteURL: model.forumSiteURL, app: app)
                MarkdownView(forum?.annotatedReply ?? reply)
                    .font(.subheadline)
                    .textSelection(.enabled)
                    .padding(.vertical, 2)
                    .accessibilityIdentifier("agentAssistantReply")
                    .id(TranscriptFollow.Anchor.answerScrollID(for: run.id))
                    .onGeometryChange(for: Int.self) { Int($0.size.height.rounded()) } action: { [runID = run.id] height in
                        if model.isLatest { answerExtents?.latest = (runID, height) }
                    }
                if let forum, !forum.sources.isEmpty {
                    DCSourcesList(sources: forum.sources) { source in
                        // The sources become the current list (result cards, Next).
                        app.followSources(forum.sources, selecting: source, siteURL: forum.siteURL)
                        onOpenURL?(source.url)
                    }
                    .accessibilityIdentifier("agentSources")
                }
                if !run.state.isRunning || (model.developerMode && run.finalTurn != nil) {
                    HStack(spacing: 8) {
                        if model.developerMode, let info = run.finalTurn {
                            DevDetailsButton(app: app, session: session, taskID: run.id.uuidString, info: info)
                        }
                        Spacer(minLength: 0)
                        if !run.state.isRunning {
                            HStack(spacing: 2) {
                                AnswerTranslateButton(app: app, question: run.prompt, answer: reply)
                                AnswerListenButton(app: app, id: run.id, question: run.prompt, answer: reply)
                                answerMenu(run: run, reply: reply)
                            }
                        }
                    }
                }
            }

            switch run.state {
            case .stopped:
                Text("Stopped", comment: "Agent turn notice when a run was stopped before finishing")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(DCTheme.inkMuted)
                    .padding(.vertical, 2)
                    .accessibilityIdentifier("agentRunStoppedNotice")
            case .stepLimitReached(let limit):
                if let resumed = model.resumedAs { resumedLine(resumed) } else { stepLimitCard(limit: limit) }
            case .failed(let message) where model.showsFailureCard:
                if let resumed = model.resumedAs { resumedLine(resumed) } else { errorCard(message: message) }
            default:
                EmptyView()
            }
        }
        .animation(DCMotion.respecting(reduceMotion, DCMotion.quick), value: model.resumedAs)
    }

    fileprivate static func savedScriptEntries(in run: BrowserAgentRun) -> [SavedScriptCardEntry] {
        var indexByScriptID: [String: Int] = [:]
        var entries: [SavedScriptCardEntry] = []
        for row in run.toolCalls where !row.isRunning && !row.isError {
            let isSave = row.toolName == "script_save"
            let isUpdate = row.toolName == "script_update"
            guard isSave || isUpdate,
                  let obj = try? JSONValue.parseObjectJSON(row.resultText),
                  let scriptID = obj["script_id"]?.stringValue,
                  !scriptID.isEmpty else {
                continue
            }
            if isUpdate && obj["repaired"]?.strictBoolValue != true {
                continue
            }
            let argsObj = try? JSONValue.parseObjectJSON(row.argumentsJSON)
            let fallbackName = obj["name"]?.stringValue
                ?? argsObj?["name"]?.stringValue
                ?? scriptID
            let fallbackRule = obj["match_rules"]?.arrayValue?.first?.stringValue
                ?? argsObj?["match_rules"]?.arrayValue?.first?.stringValue
                ?? ""
            let repairTarget: ScriptRepairTarget? = isUpdate
                ? (run.repairTarget?.scriptID == scriptID ? run.repairTarget : ScriptRepairTarget(scriptID: scriptID, payload: obj))
                : nil
            let entry = SavedScriptCardEntry(
                scriptID: scriptID,
                fallbackName: fallbackName,
                fallbackFirstRule: fallbackRule,
                repairTarget: repairTarget
            )
            if let idx = indexByScriptID[scriptID] {
                entries[idx] = entry
            } else {
                indexByScriptID[scriptID] = entries.count
                entries.append(entry)
            }
        }
        return entries
    }

    @ViewBuilder
    private func answerMenu(run: BrowserAgentRun, reply: String) -> some View {
        Menu {
            Button {
                UIPasteboard.general.string = reply
                DCHaptics.success()
            } label: {
                Label(String(localized: "Copy", comment: "Button to copy an AI answer"), systemImage: "doc.on.doc")
            }
            .accessibilityIdentifier("copyAgentAnswer")

            ShareLink(item: reply) {
                Label(String(localized: "Share", comment: "Button to share an AI answer"), systemImage: "square.and.arrow.up")
            }
            .accessibilityIdentifier("shareAgentAnswer")

            Divider()

            Button {
                if let target = app.agentAnswerReportTarget(for: run, reply: reply) {
                    app.reportAIOutput(target)
                }
            } label: {
                Label(String(localized: "Report this answer", comment: "Answer menu action to report objectionable or inaccurate AI output"), systemImage: "flag")
            }
            .accessibilityIdentifier("reportAgentAnswer")
        } label: {
            Image(systemName: "ellipsis")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .frame(minWidth: DCTheme.controlHeight, minHeight: DCTheme.controlHeight)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(String(localized: "Answer actions", comment: "Accessibility label for an AI answer's menu"))
        .accessibilityIdentifier("agentAnswerMenu")
    }

    @ViewBuilder
    private func toolCallsSection(for run: BrowserAgentRun) -> some View {
        if run.state.isRunning || run.toolCalls.count == 1 {
            VStack(alignment: .leading, spacing: 8) {
                toolRowList(run.toolCalls, inlineCapabilityCards: true)
                if model.isLatest {
                    AgentWaitingRow(run: run, session: session, gate: app.agentConfirmations, developerMode: model.developerMode)
                }
            }
            .transition(.opacity)
        } else {
            let stepsExpanded = model.stepsExpanded
            VStack(alignment: .leading, spacing: 10) {
                DCStepsFold(
                    count: run.toolCalls.count,
                    errorCount: run.errorCount,
                    isExpanded: stepsExpanded,
                    owner: model.developerMode ? .agent : nil,
                    onToggle: {
                        DCHaptics.tap()
                        onToggleSteps()
                    }
                ) {
                    VStack(alignment: .leading, spacing: 8) {
                        toolRowList(run.toolCalls, inlineCapabilityCards: true)
                    }
                }
                if !stepsExpanded {
                    let openedRows = run.toolCalls.filter { !$0.isRunning && !$0.isError && $0.openedTabID != nil }
                    if !openedRows.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            toolRowList(openedRows, inlineCapabilityCards: false)
                        }
                    }
                    ForEach(BrowserAgentRunsView.capabilityEntries(in: run.toolCalls)) { entry in
                        capabilityCard(for: entry)
                    }
                }
            }
            .transition(.opacity)
        }
    }

    @ViewBuilder
    private func toolRowList(_ rows: [BrowserAgentToolCallRow], inlineCapabilityCards: Bool) -> some View {
        let developerMode = model.developerMode
        ForEach(rows) { row in
            let expanded = model.expandedRowIDs.contains(row.id)
            let showableTabID: String? = row.openedTabID.flatMap { model.showableTabIDs.contains($0) ? $0 : nil }
            VStack(alignment: .leading, spacing: inlineCapabilityCards ? 8 : 0) {
                let waitingStatus = row.isRunning ? row.statusText : nil
                YourStepRowReader(gate: app.agentConfirmations, tool: row.toolName, isRunning: row.isRunning) { handed in
                    let handedKind = handed?.kind
                    DCToolRow(
                        label: handedKind != nil
                            ? String(localized: "Handed to you", comment: "Tool row title while a step waits for the person (Your step)")
                            : waitingStatus ?? DCToolLabel.browser(
                                row.toolName,
                                argumentsJSON: row.argumentsJSON,
                                openedTabID: row.openedTabID,
                                running: row.isRunning
                            ),
                        codeName: developerMode && waitingStatus == nil && handedKind == nil ? row.toolName : nil,
                        duration: developerMode ? row.duration.map(BrowserAgentPanelView.formatDuration) : nil,
                        summary: handed?.label ?? handedKind?.shortName ?? (row.isRunning ? "" : row.resultSummary),
                        runningSymbol: handedKind != nil ? "hand.raised" : nil,
                        state: row.isRunning ? .running : (row.isError ? .error : (row.isPageWarning ? .warning : .done)),
                        doneSymbol: row.openedTabID != nil ? "square.on.square" : "checkmark",
                        isExpanded: expanded,
                        onToggle: {
                            DCHaptics.tap()
                            onToggleToolRow(row.id)
                        },
                        actionTitle: showableTabID != nil
                            ? String(localized: "Show", comment: "Button on an opened-tab tool row that switches to that tab")
                            : nil,
                        actionHint: showableTabID != nil
                            ? String(localized: "Switches to the opened tab", comment: "VoiceOver hint for the Show button on an opened-tab tool row")
                            : nil,
                        actionIdentifier: "agentToolShowTab",
                        onAction: showableTabID.map { tabID in
                            {
                                DCHaptics.tap()
                                if app.router.drawerPhase == .shown, app.router.drawerDetent == .large {
                                    withAnimation(DCMotion.respecting(reduceMotion, DCMotion.standard)) {
                                        app.router.drawerDetent = .medium
                                    }
                                }
                                _ = app.tabs.switchToTab(id: tabID)
                            }
                        },
                        owner: developerMode ? .agent : nil
                    ) {
                        toolRowDetail(row, developerMode: developerMode)
                    }
                }
                if inlineCapabilityCards, let entry = BrowserAgentRunsView.capabilityEntry(for: row) {
                    capabilityCard(for: entry)
                }
            }
        }
    }

    private func toolRowDetail(_ row: BrowserAgentToolCallRow, developerMode: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if developerMode {
                codeBlock(row.argumentsJSON, id: "agentToolArguments")
                if let info = row.modelTurn {
                    DevModelStepView(app: app, session: session, taskID: row.runID.uuidString, info: info)
                }
                if let report = row.pageFeedback {
                    DevSnapshotsView(report: report)
                }
            }
            codeBlock(row.displayText.isEmpty ? row.resultSummary : row.displayText, id: "agentToolResult", warning: row.isPageWarning,
                      images: row.carriesImages ? row : nil)
            HStack {
                if row.wasTruncated {
                    Text("Truncated · \(row.totalCharacterCount) characters in total", comment: "Footer under a truncated browser agent tool output showing the original character count")
                        .font(.caption)
                        .foregroundStyle(DCTheme.inkMuted)
                        .accessibilityIdentifier("agentToolTruncatedNote")
                }
                Spacer(minLength: 0)
                if !row.isRunning {
                    Button {
                        DCHaptics.tap()
                        app.auditLogRequest = AuditLogRequest(taskID: row.runID.uuidString, step: row.stepNumber)
                    } label: {
                        Text("View in audit log", comment: "Quiet button under an expanded tool row that opens this step in the audit log")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(DCTheme.inkMuted)
                    .padding(.trailing, 8)
                    .accessibilityIdentifier("agentToolViewInAuditLog")
                }
                if !row.displayText.isEmpty {
                    Button {
                        UIPasteboard.general.string = row.displayText
                        DCHaptics.success()
                    } label: {
                        Label(String(localized: "Copy", comment: "Button to copy tool call result text"), systemImage: "doc.on.doc")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(DCTheme.goldInk)
                    .accessibilityIdentifier("agentToolCopyResult")
                }
            }
        }
    }

    private func codeBlock(_ text: String, id: String, warning: Bool = false, images: BrowserAgentToolCallRow? = nil) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            DevCodeBlock(text: text, id: id, isWarning: warning).content
            if let images {
                DCScreenshotStrip(row: images, onOpen: onShowScreenshot)
            }
        }
        .padding(10)
        .background(DCTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous))
    }

    private func resumedLine(_ resumption: RunResumption) -> some View {
        Group {
            switch resumption {
            case .retried: Text("Retried", comment: "Agent turn note under a failed turn the person has tried again")
            case .continued: Text("Continued", comment: "Agent turn note under a turn that hit the step limit and was continued")
            }
        }
        .font(.footnote.weight(.semibold))
        .foregroundStyle(DCTheme.inkMuted)
        .padding(.vertical, 2)
        .accessibilityIdentifier("agentRunResumedNote")
        .transition(.opacity)
    }

    private func stepLimitCard(limit: Int) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "pause.circle.fill")
                    .foregroundStyle(DCTheme.warning)
                    .accessibilityHidden(true)
                Text("Stopped at the step limit (\(limit))", comment: "Browser agent warning card title when the step limit is reached")
                    .font(.subheadline.weight(.semibold))
            }
            Text("The page may be half changed. Continue to grant another \(limit) steps, or adjust the step limit in Settings.", comment: "Browser agent warning card body when the step limit is reached")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                Button {
                    DCHaptics.tap()
                    session.continueAfterStepLimit()
                } label: {
                    Text("Continue", comment: "Browser agent button: continue running after hitting the step limit")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(DCActionButtonStyle(prominent: true))
                .accessibilityIdentifier("agentContinueButton")

                Button {
                    DCHaptics.tap()
                    app.requestedSettingsPage = .agent
                } label: {
                    Text("Step limit…", comment: "Browser agent button: open step limit settings")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(DCActionButtonStyle(prominent: false))
                .accessibilityIdentifier("agentStepLimitSettingsButton")
            }
        }
        .dcCard(tint: DCTheme.warning)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agentStepLimitCard")
    }

    private func errorCard(message: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(DCTheme.danger)
                    .accessibilityHidden(true)
                Text("Could not complete turn", comment: "Browser agent error card title")
                    .font(.subheadline.weight(.semibold))
            }
            Text(verbatim: message)
                .font(.caption)
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("agentErrorMessage")
            HStack(spacing: 10) {
                Button {
                    DCHaptics.tap()
                    session.retryLastTurn()
                } label: {
                    Text("Try again", comment: "Browser agent button: retry the failed turn")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(DCActionButtonStyle(prominent: true))
                .accessibilityIdentifier("agentRetryButton")

                Button {
                    DCHaptics.tap()
                    app.requestedSettingsPage = .provider
                } label: {
                    Text("Check key", comment: "Browser agent button: open AI models settings to check the API key")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(DCActionButtonStyle(prominent: false))
                .accessibilityIdentifier("agentCheckKeyButton")
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DCTheme.cinnabarWash, in: RoundedRectangle(cornerRadius: DCTheme.radiusLg, style: .continuous))
        .dcRiseIn(cardArrivals, run: run.id, card: run.id)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agentErrorCard")
    }

    @ViewBuilder
    private func capabilityCard(for entry: BrowserAgentRunsView.CapabilityResultEntry) -> some View {
        let isLazy = !run.state.isRunning
        Group {
            switch entry {
            case .writing(let id, let title, let arguments):
                CapabilityWritingSummaryCard(rowID: id, title: title, arguments: arguments)
            case .threadSummary(let id, let thread, let fallbackText):
                CapabilityThreadSummaryCard(app: app, currentTopicSummary: model.currentTopicSummary, rowID: id, newestRowID: model.newestSummaryRowID, thread: thread, fallbackText: fallbackText, isLazy: isLazy)
            case .textSummary(let id, let title, let markdown):
                CapabilityTextSummaryCard(app: app, rowID: id, newestRowID: model.newestSummaryRowID, title: title, markdown: markdown, isLazy: isLazy)
            case .listen(_, let thread, let explicitID, let title, let fallbackDetail, let rawText, let workspacePath):
                CapabilityListenCard(app: app, currentTopicSummary: model.currentTopicSummary, podcast: app.podcast, player: app.podcast.player,
                                     thread: thread, explicitID: explicitID, title: title, fallbackDetail: fallbackDetail, rawText: rawText, workspacePath: workspacePath)
            }
        }
        .dcRiseIn(cardArrivals, run: run.id, card: entry.id)
    }
}

extension BrowserAgentRunsView {
    static func savedScriptEntries(in run: BrowserAgentRun) -> [SavedScriptCardEntry] {
        AgentRunSectionView.savedScriptEntries(in: run)
    }

    // MARK: Capability Cards

    enum CapabilityResultEntry: Identifiable, Equatable {
        /// A `summarize_topic` call still running: its card writes collapsed.
        case writing(id: UUID, title: String, arguments: String)
        case threadSummary(id: UUID, thread: ThreadShape, fallbackText: String)
        case textSummary(id: UUID, title: String, markdown: String)
        case listen(id: UUID, thread: ThreadShape?, explicitID: String?, title: String, fallbackDetail: String, rawText: String?, workspacePath: String?)

        var id: UUID {
            switch self {
            case .writing(let id, _, _), .threadSummary(let id, _, _), .textSummary(let id, _, _), .listen(let id, _, _, _, _, _, _): id
            }
        }
    }

    /// The newest finished `summarize_topic` card for `topicKey`: the one place
    /// the drawer shows that thread's summary while the conversation has it (WUKO-134).
    static func latestThreadSummaryRowID(in runs: [BrowserAgentRun], topicKey: String, app: AppModel) -> UUID? {
        guard !topicKey.isEmpty else { return nil }
        for run in runs.reversed() {
            for row in run.toolCalls.reversed() where row.toolName == "summarize_topic" && !row.isRunning && !row.isError {
                if case .thread(let thread) = row.shape, app.session(forThreadShape: thread)?.topicKey == topicKey {
                    return row.id
                }
            }
        }
        return nil
    }

    /// A `summarize_topic` call still running: its card is on the way.
    static func hasRunningThreadSummary(in runs: [BrowserAgentRun]) -> Bool {
        runningThreadSummaryRowID(in: runs) != nil
    }

    static func runningThreadSummaryRowID(in runs: [BrowserAgentRun]) -> UUID? {
        for run in runs.reversed() {
            if let row = run.toolCalls.last(where: { $0.toolName == "summarize_topic" && $0.isRunning }) { return row.id }
        }
        return nil
    }

    /// The newest `summarize_topic` card of the conversation, writing or done: the only one open by default.
    static func newestSummaryRowID(in runs: [BrowserAgentRun]) -> UUID? {
        for run in runs.reversed() {
            if let row = run.toolCalls.last(where: { $0.toolName == "summarize_topic" && !$0.isError && ($0.isRunning || capabilityEntry(for: $0) != nil) }) {
                return row.id
            }
        }
        return nil
    }

    static func capabilityEntries(in rows: [BrowserAgentToolCallRow]) -> [CapabilityResultEntry] {
        rows.compactMap(capabilityEntry(for:))
    }

    static func capabilityEntry(for row: BrowserAgentToolCallRow) -> CapabilityResultEntry? {
        guard !row.isError else { return nil }
        if row.isRunning {
            return row.toolName == "summarize_topic" ? .writing(id: row.id, title: row.argumentSummary, arguments: row.argumentsJSON) : nil
        }
        switch row.toolName {
        case "summarize_topic":
            if case .thread(let thread) = row.shape {
                return .threadSummary(id: row.id, thread: thread, fallbackText: stripThreadSummaryHeader(row.resultText))
            }
            let markdown = row.resultText.trimmingCharacters(in: .whitespacesAndNewlines)
            return markdown.isEmpty ? nil : .textSummary(id: row.id, title: row.resultSummary, markdown: markdown)
        case "read_aloud":
            let detail = stripReadAloudPrefix(row.resultText, title: row.resultSummary)
            if case .thread(let thread) = row.shape {
                let title = row.resultSummary.isEmpty ? thread.title : row.resultSummary
                return .listen(id: row.id, thread: thread, explicitID: nil, title: title, fallbackDetail: detail, rawText: nil, workspacePath: nil)
            }
            let args = try? JSONValue.parseObjectJSON(row.argumentsJSON)
            let rawText = args?["text"]?.stringValue
            let path = args?["path"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
            let explicitID = if let path {
                CapabilityReadAloud.pathID(path)
            } else if let rawText {
                CapabilityReadAloud.textID(PostCitations.stripped(rawText).trimmingCharacters(in: .whitespacesAndNewlines))
            } else {
                Optional<String>.none
            }
            return .listen(id: row.id, thread: nil, explicitID: explicitID, title: row.resultSummary, fallbackDetail: detail, rawText: rawText, workspacePath: path)
        default:
            return nil
        }
    }

    private static func stripThreadSummaryHeader(_ text: String) -> String {
        guard text.hasPrefix("Summary of "), let range = text.range(of: ":\n\n") else { return text }
        return String(text[range.upperBound...])
    }

    private static func stripReadAloudPrefix(_ text: String, title: String) -> String {
        let prefix = "Reading aloud: \(title), "
        guard text.hasPrefix(prefix) else { return text }
        let suffix = String(text.dropFirst(prefix.count))
        return suffix.prefix(1).uppercased() + suffix.dropFirst()
    }

}

/// Actions under the open thread's newest summary card (Retry, Check for new
/// replies, progress), given by the drawer that owns them (WUKO-134).
struct ThreadSummaryCardFooter {
    let rowID: UUID
    /// The footer for an open card, or for a collapsed one (`true`: no meta, stale banner or actions).
    let content: (_ isCollapsed: Bool, _ ownsProgress: Bool) -> AnyView
    /// The newest finished sentence of the stream, for the writing card of the call with these arguments.
    let streamLine: (_ arguments: String) -> AnyView
    /// The percent and Cancel (header) or the bar of the running card, which owns the summary's progress.
    let progress: (_ part: SummaryCardProgressPart) -> AnyView
}

extension EnvironmentValues {
    @Entry var threadSummaryCardFooter: ThreadSummaryCardFooter?
}

/// The question as asked. A pasted book is cut to its opening: one `Text` of a
/// megabyte holds the main thread for most of a second each time it is laid out.
struct UserPromptBubble: View {
    let text: String
    /// For a question that can be edited. Its long press is then the menu's, which also offers the text to select.
    var menu: QuestionMenu?

    static let previewLength = 2_000

    /// The opening of a long prompt, nil when the whole of it fits. Reads no further than the cut.
    static func preview(of text: String) -> String? {
        guard let end = text.index(text.startIndex, offsetBy: previewLength, limitedBy: text.endIndex),
              end < text.endIndex else { return nil }
        return text[..<end] + "…"
    }

    var body: some View {
        let preview = Self.preview(of: text)
        HStack {
            Spacer(minLength: 44)
            if let menu {
                bubble { words(preview) }.modifier(menu)
            } else {
                bubble { words(preview).textSelection(.enabled) }
            }
        }
    }

    private func words(_ preview: String?) -> some View {
        Text(preview ?? text)
            .font(.subheadline)
            .foregroundStyle(DCTheme.ink)
            .accessibilityIdentifier("agentUserMessage")
    }

    private func bubble(@ViewBuilder _ words: () -> some View) -> some View {
        VStack(alignment: .trailing, spacing: DCTheme.space2) {
            words()
            if Self.preview(of: text) != nil { ShowAllButton(text: text) }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(DCTheme.surfaceRaised, in: DCUserBubbleShape())
    }
}

/// Under a cut question: opens the whole of it.
struct ShowAllButton: View {
    let text: String
    @State private var showsAll = false

    var body: some View {
        Button { showsAll = true } label: {
            Text("Show all", comment: "Button under a long chat message that was cut short; opens the whole text")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(DCTheme.goldInk)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("agentUserMessageShowAll")
        .sheet(isPresented: $showsAll) { FullTextSheet(text: text) }
    }
}

/// A long text, scrollable. It is laid out in pieces, and only the ones on screen:
/// one text view takes many seconds for a megabyte without a line break.
struct FullTextSheet: View {
    @Environment(\.dismiss) private var dismiss
    let text: String
    /// Cut off the main thread: it walks the whole text.
    @State private var pieces: [Substring] = []

    /// At most `UserPromptBubble.previewLength` characters each, cut after a line break where there is one.
    nonisolated static func pieces(of text: String) -> [Substring] {
        var pieces: [Substring] = []
        var rest = text[...]
        while !rest.isEmpty {
            var piece = rest.prefix(UserPromptBubble.previewLength)
            if piece.endIndex < rest.endIndex, let newline = piece.lastIndex(where: \.isNewline) {
                piece = piece[...newline]
            }
            pieces.append(piece)
            rest = rest[piece.endIndex...]
        }
        return pieces
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(pieces.indices, id: \.self) { index in
                        // The break that ended the piece is the gap to the next one.
                        Text(pieces[index].last?.isNewline == true ? pieces[index].dropLast() : pieces[index])
                            .font(.subheadline)
                            .foregroundStyle(DCTheme.ink)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(DCTheme.space3)
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "Copy")) {
                        UIPasteboard.general.string = text
                        DCHaptics.success()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(String(localized: "Done")) { dismiss() }
                }
            }
            .navigationBarTitleDisplayMode(.inline)
        }
        .task { pieces = await Task.detached { [text] in Self.pieces(of: text) }.value }
    }
}

private struct CapabilityThreadSummaryCard: View {
    let app: AppModel
    let currentTopicSummary: TopicSummarySnapshot?
    let rowID: UUID
    let newestRowID: UUID?
    let thread: ThreadShape
    let fallbackText: String
    let isLazy: Bool
    @State private var parsedCache = ParsedSummaryCache()
    @State private var choice: Bool?
    @Environment(\.threadSummaryCardFooter) private var footer

    init(app: AppModel, currentTopicSummary: TopicSummarySnapshot?, rowID: UUID, newestRowID: UUID?, thread: ThreadShape, fallbackText: String, isLazy: Bool) {
        self.app = app; self.currentTopicSummary = currentTopicSummary; self.rowID = rowID; self.newestRowID = newestRowID
        self.thread = thread; self.fallbackText = fallbackText; self.isLazy = isLazy
        _choice = State(initialValue: app.summaryCardChoices.values[rowID])
    }

    var body: some View {
        let session = app.session(forThreadShape: thread)
        let isCurrent = session != nil && session?.topicKey == currentTopicSummary?.topicKey
        let summaryText = (isCurrent ? (currentTopicSummary?.hasSummary == true ? currentTopicSummary?.summary : nil)
                           : (session?.hasSummary == true ? session?.summary : nil)) ?? fallbackText
        let maxPost = (isCurrent ? currentTopicSummary?.totalPosts : session?.totalPosts) ?? thread.totalPosts
        let count = (isCurrent ? currentTopicSummary?.summaryPostCount : session?.summaryPostCount) ?? maxPost
        let parsed = parsedCache.parsed(for: .init(text: summaryText, maximumPost: maxPost))
        let showsFooter = footer?.rowID == rowID && isCurrent
        let isOpen = SummaryCardDisclosure.isOpen(row: rowID, newest: newestRowID, choices: choice.map { [rowID: $0] } ?? [:])
        CapabilityThreadSummaryCardBody(
            model: .init(parsed: parsed, count: count, isCurrentTopic: isCurrent,
                         targetURL: (isCurrent ? currentTopicSummary?.url : session?.url) ?? URL(string: thread.url),
                         footerRowID: showsFooter ? rowID : nil, isLazy: isLazy,
                         isOpen: isOpen, title: thread.title, takeaway: isOpen ? nil : SummaryCardDisclosure.takeaway(from: summaryText)),
            app: app, footer: showsFooter ? footer?.content(!isOpen, false) : nil,
            onToggle: { toggle(isOpen: isOpen) }
        )
        .equatable()
    }
}

extension CapabilityThreadSummaryCard {
    fileprivate func toggle(isOpen: Bool) {
        choice = !isOpen
        app.summaryCardChoices.values[rowID] = !isOpen
    }
}

/// An Agent summary while it writes: collapsed to a fixed height, so tokens never change the layout.
/// The progress row and the live line come from the drawer's footer (`ThreadSummaryCardFooter`).
private struct CapabilityWritingSummaryCard: View {
    let rowID: UUID
    let title: String
    let arguments: String
    @Environment(\.threadSummaryCardFooter) private var footer

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            DCResultCard(label: String(localized: "Summary", comment: "Summary result card header"), systemImage: "doc.text") {
                if let footer, footer.rowID == rowID { footer.progress(.controls) } else { DCAgentRing(state: .working, size: 16) }
            } content: {
                if let footer, footer.rowID == rowID { footer.progress(.bar) }
                if !title.isEmpty { Text(verbatim: title).font(.subheadline.weight(.semibold)).lineLimit(1) }
                if let footer, footer.rowID == rowID {
                    footer.streamLine(arguments)
                } else {
                    Text("Writing summary…").font(.footnote).foregroundStyle(DCTheme.inkMuted).lineLimit(1)
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(Text("Summary, writing", comment: "VoiceOver label of the summary card while the Agent writes it"))
            .accessibilityIdentifier("capabilityWritingSummaryCard")
            if let footer, footer.rowID == rowID { footer.content(false, true) }
        }
    }
}

private struct CapabilityTextSummaryCard: View {
    let app: AppModel
    let rowID: UUID
    let newestRowID: UUID?
    let title: String
    let markdown: String
    let isLazy: Bool
    @State private var choice: Bool?

    init(app: AppModel, rowID: UUID, newestRowID: UUID?, title: String, markdown: String, isLazy: Bool) {
        self.app = app; self.rowID = rowID; self.newestRowID = newestRowID
        self.title = title; self.markdown = markdown; self.isLazy = isLazy
        _choice = State(initialValue: app.summaryCardChoices.values[rowID])
    }

    var body: some View {
        let isOpen = SummaryCardDisclosure.isOpen(row: rowID, newest: newestRowID, choices: choice.map { [rowID: $0] } ?? [:])
        DCResultCard(
            label: String(localized: "Summary", comment: "Summary result card header"), systemImage: "doc.text", isLazy: isLazy,
            disclosure: .init(isOpen: isOpen, title: title, takeaway: SummaryCardDisclosure.takeaway(from: markdown)) {
                choice = !isOpen
                app.summaryCardChoices.values[rowID] = !isOpen
            }
        ) {
            if !title.isEmpty { Text(verbatim: title).font(.caption).lineLimit(1) }
        } content: {
            MarkdownView(markdown).textSelection(.enabled)
        }
        .accessibilityIdentifier("capabilityTextSummaryCard")
    }
}

private struct CapabilityThreadSummaryCardBody: View, Equatable {
    struct Model: Equatable {
        let parsed: ParsedSummary
        let count: Int?
        let isCurrentTopic: Bool
        let targetURL: URL?
        let footerRowID: UUID?
        let isLazy: Bool
        let isOpen: Bool
        let title: String
        let takeaway: String?
    }

    let model: Model
    let app: AppModel
    let footer: AnyView?
    let onToggle: () -> Void

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.model == rhs.model && ObjectIdentifier(lhs.app) == ObjectIdentifier(rhs.app)
    }

    var body: some View {
        if !model.parsed.rows.isEmpty {
            DCResultCard(
                label: String(localized: "Summary", comment: "Summary result card header"), systemImage: "doc.text", isLazy: model.isLazy,
                disclosure: .init(isOpen: model.isOpen, title: model.title, takeaway: model.takeaway, onToggle: onToggle)
            ) {
                if let count = model.count, count > 0 { Text(String(localized: "\(count) posts")).font(.caption) }
            } content: {
                DrawerSummarySections(rows: model.parsed.rows, layout: .singleColumn)
            }
            .environment(\.openURL, OpenURLAction { url in
                if let number = PostCitations.postNumber(from: url) {
                    if model.isCurrentTopic {
                        app.jumpToCitation(number)
                    } else if let target = model.targetURL {
                        app.browser.load(target)
                    }
                    return .handled
                }
                guard ForumBrowserModel.isBrowsableURL(url) else { return .systemAction }
                app.browser.load(url)
                return .handled
            })
            .accessibilityIdentifier("capabilityThreadSummaryCard")
            if let footer {
                footer
            }
        }
    }
}

private struct CapabilityListenCard: View {
    let app: AppModel
    let currentTopicSummary: TopicSummarySnapshot?
    @ObservedObject var podcast: PodcastController
    @ObservedObject var player: PodcastPlayer
    let thread: ThreadShape?
    let explicitID: String?
    let title: String
    let fallbackDetail: String
    let rawText: String?
    let workspacePath: String?

    var body: some View {
        let session = thread.flatMap { app.session(forThreadShape: $0) }
        let isCurrent = session != nil && session?.topicKey == currentTopicSummary?.topicKey
        let readID = (isCurrent ? currentTopicSummary?.topicKey : session?.topicKey) ?? explicitID ?? ""
        let matches = !readID.isEmpty && player.playlist?.id == PodcastController.readAloudPlaylistID(readID)
        let timeline = player.timeline
        let progress = matches && timeline.total > 0 ? timeline.elapsed(player.position) / timeline.total : 0
        let detail = matches && timeline.total > 0
            ? "\(DockText.clock(timeline.elapsed(player.position))) / \(DockText.clock(timeline.total))"
            : fallbackDetail
        let summarySource = isCurrent ? currentTopicSummary?.summary : session?.summary
        let speakText = summarySource.map { PostCitations.stripped($0) } ?? rawText.map { PostCitations.stripped($0) }
        VStack(alignment: .leading, spacing: 4) {
            Button {
                DCHaptics.tap()
                if matches { player.toggle() }
                else if !readID.isEmpty, let speakText, !speakText.isEmpty { podcast.readAloud(id: readID, title: title, text: speakText) }
                else if !readID.isEmpty, let workspacePath {
                    Task { @MainActor in
                        guard let read = try? await app.agentWorkspace.read(path: workspacePath, offset: 0, length: Int.max) else { return }
                        let cleaned = PostCitations.stripped(read.text).trimmingCharacters(in: .whitespacesAndNewlines)
                        if !cleaned.isEmpty { podcast.readAloud(id: readID, title: title, text: cleaned) }
                    }
                }
            } label: {
                DCListenRow(title: title, detail: detail, progress: progress, isPlaying: matches && player.isActive)
            }
            .buttonStyle(.plain)
            .accessibilityValue(matches && player.isActive ? Text("Pause") : Text("Listen"))
            .accessibilityIdentifier("capabilityListenRow")
            ReadAloudControls(podcast: podcast, id: readID, showsTime: false)
        }
    }
}
