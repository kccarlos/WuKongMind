import SwiftUI

// The one conversation's building blocks from the WukongMind design system:
// ToolRow, ResultCard, Message notes and the rise-into-view motion.
// Components: docs/wukongmind/design/design-system/components/.

// MARK: - Motion

/// A result rises 8 pt into view in 220 ms (at most 250); with Reduce Motion it only fades.
private struct DCRiseIn: ViewModifier {
    let didShow: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shown: Bool

    init(isNew: Bool, didShow: @escaping () -> Void) {
        self.didShow = didShow
        _shown = State(initialValue: !isNew)
    }

    func body(content: Content) -> some View {
        content
            .opacity(shown ? 1 : 0)
            .offset(y: shown || reduceMotion ? 0 : 8)
            .onAppear {
                guard !shown else { return }
                withDCAnimation { shown = true }
                didShow()
            }
    }
}

/// Which cards the thread on screen has seen arrive. Only a card that arrives while the thread
/// is open rises, and once: opening the drawer, scrolling back and rebuilding a card move nothing.
@MainActor
final class CardArrivals {
    private struct Card: Hashable { let run: UUID; let id: AnyHashable }
    private var session: ObjectIdentifier?
    /// Turns seen running here: no other turn can gain a card.
    private var liveRuns: Set<UUID> = []
    private var shown: Set<Card> = []

    /// Called as the thread builds. `pending` is the questions waiting for an answer.
    func observe(_ session: AnyObject, latest: BrowserAgentRun?, pending: @autoclosure () -> [UUID]) {
        let opened = self.session != ObjectIdentifier(session)
        self.session = ObjectIdentifier(session)
        guard let latest, latest.state.isRunning else { return }
        liveRuns.insert(latest.id)
        guard opened else { return }
        // What the running turn already shows when the thread opens.
        let cards = latest.toolCalls.filter { !$0.isRunning }.map { AnyHashable($0.id) }
            + BrowserAgentRunsView.savedScriptEntries(in: latest).map { AnyHashable($0.id) }
            + pending().map { AnyHashable($0) }
        shown.formUnion(cards.map { Card(run: latest.id, id: $0) })
    }

    func isNew(run: UUID, card: AnyHashable) -> Bool {
        liveRuns.contains(run) && !shown.contains(Card(run: run, id: card))
    }

    func didShow(run: UUID, card: AnyHashable) {
        shown.insert(Card(run: run, id: card))
    }
}

/// How tall each run's answer is on screen, written as it is laid out and read when the run completes
/// (a tall answer is read from its beginning). Nothing observes it, so a write redraws nothing.
@MainActor
final class AnswerExtents {
    var latest: (run: UUID, height: Int)?
}

extension EnvironmentValues {
    @Entry var answerExtents: AnswerExtents?
    @Entry var cardArrivals: CardArrivals?
    /// Scrolls the conversation to a run.
    @Entry var showAgentRun: (@MainActor (UUID) -> Void)?
}

extension View {
    /// How a card that arrives in the conversation enters it.
    func dcRiseIn(_ arrivals: CardArrivals?, run: UUID, card: AnyHashable) -> some View {
        modifier(DCRiseIn(isNew: arrivals?.isNew(run: run, card: card) ?? false) {
            arrivals?.didShow(run: run, card: card)
        })
    }
}

// MARK: - ToolRow

/// Plain labels for the browser Agent's tools: present progressive while running,
/// past tense when done. Code names show only in developer mode.
enum DCToolLabel {
    static func browser(_ tool: String, running: Bool) -> String {
        switch tool {
        case "read_page": running ? String(localized: "Reading page") : String(localized: "Read page")
        case "run_js": running ? String(localized: "Running script") : String(localized: "Ran script")
        case "inject_css": running ? String(localized: "Styling page") : String(localized: "Styled page")
        case "wait_for": running ? String(localized: "Waiting for page") : String(localized: "Waited for page")
        case "scroll": running ? String(localized: "Scrolling page", comment: "Tool row label while the Agent scrolls the page") : String(localized: "Scrolled page", comment: "Tool row label after the Agent scrolled the page")
        case "script_save": running ? String(localized: "Saving script") : String(localized: "Saved script")
        case "script_list": running ? String(localized: "Listing scripts") : String(localized: "Listed scripts")
        case "script_read": running ? String(localized: "Reading script") : String(localized: "Read script")
        case "script_update": running ? String(localized: "Updating script") : String(localized: "Updated script")
        case "script_delete": running ? String(localized: "Deleting script") : String(localized: "Deleted script")
        case "screenshot": running ? String(localized: "Taking screenshot") : String(localized: "Took screenshot")
        case "network_log": running ? String(localized: "Reading network log") : String(localized: "Read network log")
        case "navigate": running ? String(localized: "Opening page") : String(localized: "Opened page")
        case "reload_page": running ? String(localized: "Reloading page") : String(localized: "Reloaded page")
        case "tabs": running ? String(localized: "Listing tabs", comment: "Tool row label while the Agent lists open browser tabs") : String(localized: "Listed tabs", comment: "Tool row label after the Agent listed open browser tabs")
        case "http_request", "GM_xmlhttpRequest": running ? String(localized: "Sending request") : String(localized: "Sent request")
        case "GM_ai", "GM_ai.map": running ? String(localized: "Asking model", comment: "Audit/tool row label while a userscript calls GM_ai") : String(localized: "Asked model", comment: "Audit/tool row label after a userscript called GM_ai")
        case "cookies_get": running ? String(localized: "Reading cookies") : String(localized: "Read cookies")
        case "click": running ? String(localized: "Clicking", comment: "Tool row label while the Agent clicks something on the page") : String(localized: "Clicked", comment: "Tool row label after the Agent clicked something on the page")
        case "type": running ? String(localized: "Typing", comment: "Tool row label while the Agent types into a field on the page") : String(localized: "Typed", comment: "Tool row label after the Agent typed into a field on the page")
        case "select_option": running ? String(localized: "Choosing an option", comment: "Tool row label while the Agent chooses in a menu on the page") : String(localized: "Chose an option", comment: "Tool row label after the Agent chose in a menu on the page")
        case "file_read": running ? String(localized: "Reading file") : String(localized: "Read file")
        case "file_write": running ? String(localized: "Writing file") : String(localized: "Wrote file")
        case "file_list": running ? String(localized: "Listing files") : String(localized: "Listed files")
        case "search_forum": running ? String(localized: "Searching site") : String(localized: "Searched site")
        case "search_comments": running ? String(localized: "Searching comments") : String(localized: "Searched comments")
        case "list_latest": running ? String(localized: "Listing latest") : String(localized: "Listed latest")
        case "read_topic": running ? String(localized: "Reading thread") : String(localized: "Read thread")
        case "summarize_topic": running ? String(localized: "Summarizing thread") : String(localized: "Summarized thread")
        case "read_aloud": running ? String(localized: "Starting reading aloud") : String(localized: "Reading aloud")
        case "watch_topic": String(localized: "Following thread")
        case BrowseToolName.open, BrowseToolName.focus: running ? String(localized: "Opening page") : String(localized: "Opened page")
        case BrowseToolName.findSite: running ? String(localized: "Looking up site", comment: "Tool row label while the Agent looks for a site by its name") : String(localized: "Looked up site", comment: "Tool row label after the Agent looked for a site by its name")
        case BrowseToolName.showCards: running ? String(localized: "Showing cards", comment: "Tool row label while the Agent puts threads on screen as cards") : String(localized: "Showed cards", comment: "Tool row label after the Agent put threads on screen as cards")
        case BrowseToolName.openChat: running ? String(localized: "Opening chat", comment: "Tool row label while the Agent brings the chat forward") : String(localized: "Opened chat", comment: "Tool row label after the Agent brought the chat forward")
        case "notify": running ? String(localized: "Sending notification") : String(localized: "Sent notification")
        case "page_tools_list": running ? String(localized: "Listing page tools") : String(localized: "Listed page tools")
        case "page_tool_call": running ? String(localized: "Running page tool") : String(localized: "Ran page tool")
        case ResearchTool.plan: running ? String(localized: "Planning the research", comment: "Tool row label while the Agent shows the plan of a research") : String(localized: "Planned the research", comment: "Tool row label after the person answered the plan of a research")
        case ResearchTool.read: running ? String(localized: "Searching and reading", comment: "Tool row label while a research searches the web or reads pages") : String(localized: "Searched and read", comment: "Tool row label after a research searched the web or read pages")
        default: running ? String(localized: "Using a tool") : String(localized: "Used a tool")
        }
    }

    static func browser(_ tool: String, argumentsJSON: String?, openedTabID: String? = nil, running: Bool) -> String {
        if openedTabID != nil {
            return running
                ? String(localized: "Opening a new tab", comment: "Tool row label while the Agent opens a new browser tab")
                : String(localized: "Opened a new tab", comment: "Tool row label after the Agent opened a new browser tab")
        }
        guard tool == "tabs" else {
            return browser(tool, running: running)
        }
        let action = argumentsJSON
            .flatMap { try? JSONValue.parseObjectJSON($0) }?["action"]?
            .stringValue ?? "list"
        switch action {
        case "open":
            return running
                ? String(localized: "Opening a new tab", comment: "Tool row label while the Agent opens a new browser tab")
                : String(localized: "Opened a new tab", comment: "Tool row label after the Agent opened a new browser tab")
        case "switch":
            return running
                ? String(localized: "Switching tab", comment: "Tool row label while the Agent switches the active browser tab")
                : String(localized: "Switched tab", comment: "Tool row label after the Agent switched the active browser tab")
        case "close":
            return running
                ? String(localized: "Closing tab", comment: "Tool row label while the Agent closes a browser tab")
                : String(localized: "Closed tab", comment: "Tool row label after the Agent closed a browser tab")
        case "read":
            return running ? String(localized: "Reading page") : String(localized: "Read page")
        default:
            return running
                ? String(localized: "Listing tabs", comment: "Tool row label while the Agent lists open browser tabs")
                : String(localized: "Listed tabs", comment: "Tool row label after the Agent listed open browser tabs")
        }
    }
}

/// One step as a single line: a 28 pt disc (check, turning gold ring or cinnabar triangle),
/// a plain label, an optional summary; tap expands `detail`.
struct DCToolRow<Detail: View>: View {
    typealias State = DCToolRowState

    let label: String
    var codeName: String?
    var duration: String?
    var summary: String = ""
    /// Replaces the spinner while the row waits on the person (Your step).
    var runningSymbol: String? = nil
    let state: State
    var doneSymbol: String = "checkmark"
    var isExpanded = false
    var onToggle: (() -> Void)?
    var actionTitle: String? = nil
    var actionHint: String? = nil
    var actionIdentifier: String = "agentToolAction"
    var onAction: (() -> Void)? = nil
    var rowIdentifier = "agentToolRow"
    /// Developer mode: whose row it is.
    var owner: DevRowOwner?
    @ViewBuilder var detail: () -> Detail
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if dynamicTypeSize.isAccessibilitySize, actionTitle != nil, onAction != nil {
                VStack(alignment: .leading, spacing: 2) {
                    mainButton
                    actionButton
                        .padding(.leading, 32)
                }
            } else {
                HStack(spacing: 8) {
                    mainButton
                    actionButton
                }
            }

            if isExpanded {
                detail().padding(.leading, 38).padding(.bottom, 8)
            }
        }
        .devRowGround(owner)
    }

    private var mainButton: some View {
        Button { onToggle?() } label: {
            VStack(alignment: .leading, spacing: 4) {
                // Beside the disc and the time it would push the row off the screen.
                if let owner, dynamicTypeSize.isAccessibilitySize { DevOwnerTag(owner: owner) }
                HStack(spacing: 10) {
                    disc
                    VStack(alignment: .leading, spacing: 2) {
                        if let owner, !dynamicTypeSize.isAccessibilitySize {
                            ViewThatFits(in: .horizontal) {
                                HStack(spacing: 6) {
                                    DevOwnerTag(owner: owner)
                                    title
                                }
                                VStack(alignment: .leading, spacing: 2) {
                                    DevOwnerTag(owner: owner)
                                    title
                                }
                            }
                        } else {
                            title
                        }
                        if !summary.isEmpty {
                            Text(verbatim: summary)
                                .font(.caption)
                                .foregroundStyle(state == .error ? DCTheme.danger : (state == .warning ? DCTheme.warning : DCTheme.inkMuted))
                                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                                .multilineTextAlignment(.leading)
                        }
                    }
                    Spacer(minLength: 4)
                    if let duration {
                        Text(verbatim: duration)
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(DCTheme.inkMuted)
                    }
                    if onToggle != nil, onAction == nil || isExpanded {
                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(DCTheme.inkFaint)
                            .accessibilityHidden(true)
                    }
                }
            }
            .padding(.vertical, 6)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityAddTraits(onToggle != nil ? .isButton : [])
        .accessibilityLabel(Text(verbatim: spokenParts.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")))
        .accessibilityIdentifier(rowIdentifier)
    }

    private var title: some View {
        Text(verbatim: codeName ?? label)
            .font(codeName == nil
                ? .subheadline.weight(.semibold)
                : .subheadline.weight(.semibold).monospaced())
            .foregroundStyle(state == .running ? DCTheme.goldInk : DCTheme.ink)
            .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
    }

    private var spokenParts: [String?] {
        guard let owner else { return [label, codeName, summary] }
        guard let codeName else { return [owner.name, label, summary] }
        return [owner.called(codeName), label == codeName ? nil : label, summary]
    }

    @ViewBuilder
    private var actionButton: some View {
        if let actionTitle, let onAction {
            Button(action: onAction) {
                Text(verbatim: actionTitle)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(DCTheme.goldInk)
                    .fixedSize(horizontal: true, vertical: false)
                    .padding(.horizontal, 6)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityShowsLargeContentViewer {
                Label(actionTitle, systemImage: "square.on.square")
            }
            .accessibilityLabel(Text(verbatim: actionTitle))
            .accessibilityHint(Text(verbatim: actionHint ?? ""))
            .accessibilityIdentifier(actionIdentifier)
        }
    }

    @ViewBuilder
    private var disc: some View {
        switch state {
        case .running:
            if let runningSymbol {
                Circle().fill(DCTheme.goldWash).frame(width: 28, height: 28)
                    .overlay { Image(systemName: runningSymbol).font(.caption.weight(.bold)).foregroundStyle(DCTheme.goldInk) }
            } else {
                DCAgentRing(state: .working, size: 28, lineWidth: DCTheme.ringWidth)
            }
        case .done:
            Circle().fill(DCTheme.surfaceRaised).frame(width: 28, height: 28)
                .overlay { Image(systemName: doneSymbol).font(.caption.weight(.bold)).foregroundStyle(DCTheme.inkMuted) }
        case .warning:
            Circle().fill(DCTheme.surfaceRaised).frame(width: 28, height: 28)
                .overlay { Image(systemName: "exclamationmark.triangle").font(.caption.weight(.bold)).foregroundStyle(DCTheme.warning) }
        case .error:
            Circle().fill(DCTheme.cinnabarWash).frame(width: 28, height: 28)
                .overlay { Image(systemName: "exclamationmark.triangle.fill").font(.caption.weight(.bold)).foregroundStyle(DCTheme.danger) }
        }
    }
}

extension DCToolRow where Detail == EmptyView {
    init(
        label: String, codeName: String? = nil, duration: String? = nil, summary: String = "", state: State,
        rowIdentifier: String = "agentToolRow", owner: DevRowOwner? = nil
    ) {
        self.init(
            label: label, codeName: codeName, duration: duration, summary: summary, state: state, rowIdentifier: rowIdentifier, owner: owner,
            detail: { EmptyView() }
        )
    }
}

enum DCToolRowState { case running, done, warning, error }

/// The folded run: "Steps N" with a chevron; `content` shows when expanded.
struct DCStepsFold<Content: View>: View {
    let count: Int
    let errorCount: Int
    let isExpanded: Bool
    /// Developer mode: whose steps they are.
    var owner: DevRowOwner?
    let onToggle: () -> Void
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button(action: onToggle) {
                HStack(spacing: 8) {
                    if let owner { DevOwnerTag(owner: owner) }
                    Text("Steps \(count)", comment: "Folded Agent steps header showing the number of tool calls")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(DCTheme.ink)
                    if errorCount > 0 {
                        Text("\(errorCount) errors", comment: "Agent steps header: tool error count")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(DCTheme.danger)
                    }
                    Spacer(minLength: 4)
                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(DCTheme.inkFaint)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(isExpanded ? Text("Expanded") : Text("Collapsed"))
            .accessibilityIdentifier("agentStepsSummary")
            if isExpanded { content() }
        }
    }
}

// MARK: - ResultCard

/// A tool result the user reads: `surface`, hairline edge, `radius-lg`, with a jade header strip
/// (jade means "this came from the website").
struct DCResultCard<Trailing: View, Content: View>: View {
    /// A card the person opens and collapses: the whole header strip is one 44 pt button, and
    /// while it is collapsed `preview` (the title and one takeaway) stands in for the content.
    struct Disclosure {
        let isOpen: Bool
        let title: String
        let takeaway: String?
        let onToggle: () -> Void
    }

    let label: String
    var systemImage = "doc.text"
    var isLazy = false
    var disclosure: Disclosure?
    @ViewBuilder var trailing: () -> Trailing
    @ViewBuilder var content: () -> Content
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var header: some View {
        HStack(spacing: 6) {
            Image(systemName: systemImage).font(.caption.weight(.semibold)).accessibilityHidden(true)
            Text(verbatim: label).font(.caption.weight(.semibold)).accessibilityAddTraits(.isHeader)
            Spacer(minLength: 4)
            trailing().foregroundStyle(DCTheme.jade)
            if let disclosure {
                Image(systemName: disclosure.isOpen ? "chevron.up" : "chevron.down")
                    .font(.caption.weight(.semibold))
                    .accessibilityHidden(true)
            }
        }
        .foregroundStyle(DCTheme.jade)
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, minHeight: disclosure == nil ? nil : DCTheme.controlHeight, alignment: .leading)
        .background(DCTheme.jadeWash)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let disclosure {
                Button {
                    DCHaptics.tap()
                    disclosure.onToggle()
                } label: { header.contentShape(Rectangle()) }
                .buttonStyle(.plain)
                .accessibilityValue(Text(disclosure.isOpen
                    ? String(localized: "Expanded", comment: "VoiceOver value of an open summary card")
                    : String(localized: "Collapsed", comment: "VoiceOver value of a collapsed summary card")))
                .accessibilityHint(Text(disclosure.isOpen
                    ? String(localized: "Collapses the summary", comment: "VoiceOver hint on the summary card header when open")
                    : String(localized: "Expands the summary", comment: "VoiceOver hint on the summary card header when collapsed")))
                .accessibilityIdentifier("summaryCardToggle")
            } else {
                header
            }

            Group {
                if let disclosure, !disclosure.isOpen {
                    VStack(alignment: .leading, spacing: 4) {
                        if !disclosure.title.isEmpty {
                            Text(verbatim: disclosure.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                        }
                        if let takeaway = disclosure.takeaway {
                            Text(verbatim: takeaway).font(.footnote).foregroundStyle(DCTheme.inkMuted).lineLimit(2)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("summaryCardCollapsed")
                } else if isLazy {
                    LazyVStack(alignment: .leading, spacing: 12) { content() }
                } else {
                    VStack(alignment: .leading, spacing: 12) { content() }
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(DCTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: DCTheme.radiusLg, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DCTheme.radiusLg, style: .continuous)
                .strokeBorder(DCTheme.hairline, lineWidth: DCTheme.hairlineWidth)
        }
        // Reduce Motion: no animation at all (the owner's rule for this card).
        .animation(reduceMotion ? nil : DCMotion.standard, value: disclosure?.isOpen)
    }
}

extension DCResultCard where Trailing == EmptyView {
    init(label: String, systemImage: String = "doc.text", isLazy: Bool = false, disclosure: Disclosure? = nil, @ViewBuilder content: @escaping () -> Content) {
        self.init(label: label, systemImage: systemImage, isLazy: isLazy, disclosure: disclosure, trailing: { EmptyView() }, content: content)
    }
}

/// The jade header strip of a ResultCard on its own, for results whose rows must stay lazy.
struct DCResultHeader: View {
    let label: String
    var systemImage = "doc.text"

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: systemImage).font(.caption.weight(.semibold)).accessibilityHidden(true)
            Text(verbatim: label).font(.caption.weight(.semibold)).accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
        }
        .foregroundStyle(DCTheme.jade)
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(DCTheme.jadeWash, in: RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous))
    }
}

/// A numbered citation: jade-wash square, jade number, at least 20 pt.
struct DCCitationChip: View {
    let number: String

    var body: some View {
        Text(verbatim: number)
            .font(.caption.weight(.bold).monospacedDigit())
            .foregroundStyle(DCTheme.jade)
            .frame(minWidth: 20, minHeight: 20)
            .padding(.horizontal, 2)
            .background(DCTheme.jadeWash, in: RoundedRectangle(cornerRadius: DCTheme.radiusSm, style: .continuous))
            .accessibilityHidden(true)
    }
}

/// The numbered sources of an Agent answer: one tappable row per source, with its
/// citation chip, title and host. Tapping calls `onSelect`; the caller opens it.
struct DCSourcesList: View {
    let sources: [AgentSources.Source]
    /// For the report of a research: each source says whether it was read.
    var research: ResearchSummary?
    let onSelect: (AgentSources.Source) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Sources")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.secondary)
                .accessibilityAddTraits(.isHeader)
            ForEach(sources) { source in
                Button {
                    DCHaptics.tap()
                    onSelect(source)
                } label: {
                    HStack(alignment: .top, spacing: 10) {
                        DCCitationChip(number: source.label)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(source.title)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(.primary)
                                .multilineTextAlignment(.leading)
                                .lineLimit(2)
                            Text(detail(of: source))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                        Image(systemName: "arrow.up.right")
                            .font(.caption.weight(.bold))
                            .foregroundStyle(DCTheme.jade)
                    }
                    .padding(10)
                    .background(DCTheme.surfaceRaised.opacity(0.5), in: RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous))
                    .contentShape(RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Source \(source.number): \(source.title)")
                .accessibilityValue(source.postNumber.map { String(localized: "Post \($0)", comment: "Accessibility value of an Ask the forum source that is one post of a topic; the number is the post number") } ?? "")
                .accessibilityHint(hint(of: source))
                .accessibilityIdentifier("agentSource-\(source.number)")
            }
        }
    }

    private func hint(of source: AgentSources.Source) -> String {
        if source.postNumber != nil {
            return String(localized: "Opens the topic at this post in the browser", comment: "Accessibility hint of an Ask the forum source that is one post of a topic")
        }
        return source.topicID == nil
            ? String(localized: "Opens the page in the browser", comment: "Accessibility hint of an answer's source that is an ordinary web page")
            : String(localized: "Opens the topic in the browser")
    }

    /// The forum host, with the post number for a post-level source.
    private func detail(of source: AgentSources.Source) -> String {
        let host = source.url.host ?? ""
        if let research { return "\(host) · \(research.state(of: source.url))" }
        if !source.cited {
            return String(localized: "Read, not cited · \(host)", comment: "Source the agent read but didn't cite; the placeholder is the forum host")
        }
        if let post = source.postNumber {
            return String(localized: "Post \(post) · \(host)", comment: "Ask the forum source that is one post of a topic; the number is the post number, the placeholder the forum host")
        }
        return host
    }
}

/// The listen row: a round ink play button, the title, a gold progress bar and the time left.
struct DCListenRow: View {
    let title: String
    let detail: String
    let progress: Double
    let isPlaying: Bool

    var body: some View {
        HStack(spacing: 12) {
            Circle().fill(DCTheme.ink).frame(width: 36, height: 36)
                .overlay {
                    Image(systemName: isPlaying ? "pause.fill" : "play.fill")
                        .font(.subheadline).foregroundStyle(DCTheme.ground)
                }
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: title).font(.subheadline.weight(.semibold)).foregroundStyle(DCTheme.ink).lineLimit(1)
                GeometryReader { proxy in
                    Capsule().fill(DCTheme.surfaceRaised)
                        .overlay(alignment: .leading) {
                            Capsule().fill(DCTheme.gold).frame(width: proxy.size.width * min(max(progress, 0), 1))
                        }
                }
                .frame(height: 4)
                Text(verbatim: detail).font(.caption.monospacedDigit()).foregroundStyle(DCTheme.inkMuted).lineLimit(1)
            }
        }
        .padding(12)
        .background(DCTheme.surface, in: RoundedRectangle(cornerRadius: DCTheme.radiusLg, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DCTheme.radiusLg, style: .continuous)
                .strokeBorder(DCTheme.hairline, lineWidth: DCTheme.hairlineWidth)
        }
    }
}

// MARK: - Message

/// The user's bubble: three `radius-lg` corners, `radius-sm` bottom-trailing.
struct DCUserBubbleShape: Shape {
    func path(in rect: CGRect) -> Path {
        Path(
            roundedRect: rect,
            cornerRadii: RectangleCornerRadii(
                topLeading: DCTheme.radiusLg,
                bottomLeading: DCTheme.radiusLg,
                bottomTrailing: DCTheme.radiusSm,
                topTrailing: DCTheme.radiusLg
            ),
            style: .continuous
        )
    }
}

/// A voice turn in the conversation (artboard `PhoneVoice`): what the user
/// said is the user's bubble, the spoken reply is plain text like an answer;
/// both lead with the voice glyph.
struct DCVoiceBubble: View {
    let text: String
    let isUser: Bool
    /// The user corrected what was heard.
    var isEdited = false
    /// The sentence just spoken: a tap edits it.
    var onCorrect: (() -> Void)?
    /// Developer mode: "This went wrong".
    var mark: VoiceMarkButton?

    var body: some View {
        if isUser {
            VStack(alignment: .trailing, spacing: 0) {
                HStack {
                    Spacer(minLength: 44)
                    content
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(DCTheme.surfaceRaised, in: DCUserBubbleShape())
                        .onTapGesture { onCorrect?() }
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel(Text("You said: \(text)", comment: "Accessibility label of a voice bubble with what the user said; the placeholder is the transcript"))
                .accessibilityIdentifier("agentVoiceUser")
                if isEdited || onCorrect != nil || mark != nil {
                    Group {
                        if mark == nil {
                            HStack(spacing: DCTheme.space2) { actions }
                        } else {
                            ViewThatFits(in: .horizontal) {
                                HStack(spacing: DCTheme.space4) { actions }
                                VStack(alignment: .trailing, spacing: 0) { actions }
                            }
                        }
                    }
                    .font(.footnote.weight(.semibold))
                    .padding(.top, isEdited && onCorrect == nil ? DCTheme.space1 : 0)
                }
            }
        } else {
            content
                .padding(.vertical, 2)
                .accessibilityElement(children: .combine)
                .accessibilityLabel(Text("Voice reply: \(text)", comment: "Accessibility label of the voice assistant's spoken reply in the conversation; the placeholder is the transcript"))
                .accessibilityIdentifier("agentVoiceReply")
        }
    }

    @ViewBuilder private var actions: some View {
        if isEdited {
            Text("Edited", comment: "Under a spoken sentence the user corrected in the conversation")
                .foregroundStyle(DCTheme.inkMuted)
                .accessibilityIdentifier("agentVoiceEdited")
        }
        if let onCorrect {
            Button(action: onCorrect) {
                Text("Misheard? Edit", comment: "Button under the sentence just spoken; opens it in the composer to correct it")
                    .foregroundStyle(DCTheme.goldInk)
                    .frame(minHeight: DCTheme.controlHeight)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("agentVoiceCorrect")
        }
        mark
    }

    private var content: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "waveform")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(DCTheme.inkMuted)
                .accessibilityHidden(true)
            Text(verbatim: text)
                .font(.subheadline)
                .foregroundStyle(DCTheme.ink)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// "Saved. Faster next time.": a gold-wash chip with the ring's done glyph.
struct DCSavedNote: View {
    var animateDone = false
    var onDoneAnimationStarted: () -> Void = {}

    var body: some View {
        HStack(spacing: 6) {
            DCAgentRing(
                state: .done,
                size: 14,
                lineWidth: 1.5,
                animatesDoneOnAppear: animateDone,
                onAppearDonePlayed: onDoneAnimationStarted
            )
            Text("Saved. Faster next time.", comment: "Note after the Agent saves a script")
                .font(.caption.weight(.semibold))
        }
        .foregroundStyle(DCTheme.goldInk)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(DCTheme.goldWash, in: RoundedRectangle(cornerRadius: DCTheme.radiusSm, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityValue(String(localized: "Saved", comment: "Accessibility value of the ring on a saved note or provider test row"))
        .accessibilityIdentifier("agentSavedNote")
    }
}
