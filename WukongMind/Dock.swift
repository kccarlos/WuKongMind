import SwiftUI

// The Dock (spec §8): the one floating layer at the bottom of the page. The
// layer for each state is chosen by `BottomLayer.resolve`; the "Answer ready"
// row and the drawer's hint row share one glass shape, voice's words stand on
// the page above the bar. They change in place: no morph between them, no transition
// (design-unified.md §6, "Motion").

// MARK: - Which layer shows

/// What sits at the bottom of the screen (§8.1): exactly one of these.
enum BottomLayer: Equatable {
    /// The browser bar alone.
    case bar
    /// The bar with a "Needs your answer" row: the Agent waits, and a tap on the ring may talk instead.
    case barWithNeedsYou
    /// The bar with an "Answer ready" row.
    case barWithAnswerReady
    /// The bar with a row for a run that stopped with a problem.
    case barWithProblem
    /// The bar with a row about a run in another tab (OtherTabRow.swift).
    case barWithOtherTab(OtherTabNews)
    /// The bar with the AI drawer's hint row (DrawerHint): first-run tip,
    /// new replies, or AI to set up.
    case barWithHint(DrawerHint.Row)
    /// The bar with the one-time tip for people who knew the ring as the chat's button.
    case barWithRingTip
    /// The bar with voice's words above it (`VoiceWords`); the band is around the bar.
    case barWithVoice
    /// The drawer or the split panel is up: its status row carries voice
    /// and research.
    case drawer

    static func resolve(
        drawerOpen: Bool,
        voiceShowing: Bool,
        needsYou: Bool = false,
        answerReady: Bool,
        problem: Bool = false,
        otherTab: OtherTabNews? = nil,
        ringTip: Bool = false,
        hint: DrawerHint.Row? = nil
    ) -> BottomLayer {
        if drawerOpen { return .drawer }
        if voiceShowing { return .barWithVoice }
        if needsYou { return .barWithNeedsYou }
        if let otherTab, otherTab.state == .needsYou { return .barWithOtherTab(otherTab) }
        if answerReady { return .barWithAnswerReady }
        if problem { return .barWithProblem }
        if let otherTab { return .barWithOtherTab(otherTab) }
        if ringTip { return .barWithRingTip }
        if let hint { return .barWithHint(hint) }
        return .bar
    }

    /// The AI button's dot: the topic has new replies, but another row won
    /// the place of the hint row that would say so.
    func showsNewRepliesDot(hint: DrawerHint.Row?) -> Bool {
        guard case .checkNew? = hint?.action else { return false }
        switch self {
        case .barWithAnswerReady, .barWithNeedsYou, .barWithProblem, .barWithOtherTab, .barWithRingTip, .barWithVoice: return true
        case .bar, .barWithHint, .drawer: return false
        }
    }
}

// MARK: - Text

enum DockText {
    /// "4:12".
    static func clock(_ seconds: Double) -> String {
        let whole = Int(max(0, seconds))
        return String(format: "%d:%02d", whole / 60, whole % 60)
    }
}

// MARK: - Answer ready and research (one source for the bar and the drawer)

extension AppModel {
    /// The running Ask the forum research, for the AI button's ring.
    var activeResearch: WorkRecord? {
        activities.first { $0.type == .agent && !$0.status.isTerminal }
    }

    /// A finished answer the reader has not looked at yet.
    var readyAnswer: WorkRecord? {
        activities.first {
            $0.type == .agent && $0.status == .completed && ($0.completedAt ?? .distantPast) > router.answersSeenAt
        }
    }
}

// MARK: - Hint row and the layer (one source for the Dock and the AI button)

extension AppModel {
    var drawerHintInput: DrawerHint.Input {
        let role = currentRole
        let session = currentSession
        let topicKey = currentTopic?.topicKey
        return DrawerHint.Input(
            pageState: assistantPageState,
            mode: assistantMode,
            providerReady: isProviderReady(for: role),
            hasSummary: session?.hasSummary ?? false,
            summaryRunning: activities.contains {
                $0.topicKey == topicKey && ($0.type == .summary || $0.type == .pull) && !$0.status.isTerminal
            },
            totalPosts: session?.totalPosts,
            summaryPostCount: session?.summaryPostCount
        )
    }

    /// The hint row over the bar: only in the drawer layout, on pages.
    var drawerHint: DrawerHint.Row? {
        guard isDrawerAvailable else { return nil }
        return DrawerHint.row(drawerHintInput, tipPending: router.summarizeTipPending)
    }

    /// The AI button's (split: the panel toggle's) dot. Drawer layout: new
    /// replies while another row holds the hint row's place. Split layout
    /// (no hint row): new replies while the panel is hidden.
    var showsNewRepliesDot: Bool {
        if router.usesDrawer { return bottomLayer.showsNewRepliesDot(hint: drawerHint) }
        return DrawerHint.showsSplitNewRepliesDot(drawerHintInput, panelShown: isAIViewShown)
    }

    /// What sits at the bottom of the page now (§8.1).
    var bottomLayer: BottomLayer {
        // The Agent's rows open the drawer: not in the split layout, not over Home.
        let agent = agentRingState(isAvailable: isDrawerAvailable)
        return BottomLayer.resolve(
            drawerOpen: isAIViewShown,
            // A resting conversation can wait, an answer goes first; the ring goes on with it all the same.
            voiceShowing: voice.showsLine && (!voice.isResting || readyAnswer == nil),
            needsYou: agent == .needsYou,
            answerReady: agent == .done || (activeResearch == nil && readyAnswer != nil),
            problem: agent == .failed,
            otherTab: otherTabNews,
            ringTip: router.ringTipPending && isDrawerAvailable && ringFace == .talk,
            hint: drawerHint
        )
    }

    /// The hint row's button: the drawer at medium, and its action (the
    /// same summarize / check new replies / setup the drawer offers; a second
    /// tap while a summary runs does nothing more).
    func performDrawerHint(_ action: DrawerHint.Action) {
        guard showAIView() else { return }
        switch action {
        case .summarize, .checkNew:
            guard currentTopic != nil, !drawerHintInput.summaryRunning else { return }
            startSummary()
        case .setUpAI:
            let role = currentRole
            let selection = selection(for: role)
            perform(ModelSetupAction(readiness(of: selection), provider: selection.provider), for: role)
        }
    }
}

// MARK: - Material

/// The Dock's glass (iOS 26+) or material, one shape for every state.
struct DockSurface: ViewModifier {
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: DCTheme.cardCornerRadius, style: .continuous)
        if #available(iOS 26.0, *) {
            content
                .background(DCTheme.surface.opacity(0.95), in: shape)
                .glassEffect(.regular, in: shape)
        } else {
            content
                .background(DCTheme.surface.opacity(0.95), in: shape)
                .background(.regularMaterial, in: shape)
                .overlay { shape.stroke(DCTheme.border) }
                .shadow(color: .black.opacity(0.12), radius: 10, y: 4)
        }
    }
}

private struct DockContainer<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        if #available(iOS 26.0, *) {
            GlassEffectContainer { content }
        } else {
            content
        }
    }
}

// MARK: - The layer

/// Result cards, and above the bar voice's words or a row. Sits
/// in the page's bottom overlay (`BrowserContent`).
struct DockLayer: View {
    @ObservedObject var app: AppModel
    @ObservedObject var browser: ForumBrowserModel
    @ObservedObject var voice: VoiceController
    @ObservedObject var router: PresentationRouter
    @ObservedObject var podcast: PodcastController
    let showsHome: Bool
    /// Split layout, panel hidden: the Dock floats bottom-right.
    var floatsTrailing = false

    private var layer: BottomLayer { app.bottomLayer }

    var body: some View {
        if !browser.isEditingAddress {
            dockContent
        }
    }

    private var dockContent: some View {
        VStack(alignment: floatsTrailing ? .trailing : .center, spacing: DCTheme.spacingS) {
            #if DEBUG
            if VoiceDebug.speaksTypedInput {
                VoiceAcceptanceDebugState(
                    app: app,
                    browser: browser,
                    voice: voice,
                    podcast: podcast,
                    player: podcast.player,
                    injector: voice.debugSpeechInjector,
                    probe: voice.debugAcceptanceProbe
                )
            }
            #endif
            // While the drawer or the panel is up the cards are a chip in
            // its status row (`DrawerStatusRow`), not both.
            if !showsHome, !app.isAIViewShown {
                ResultCardsOverlay(app: app, browser: browser, voice: voice)
            }
            DockContainer {
                switch layer {
                case .barWithVoice:
                    VoiceWords(app: app, voice: voice, live: voice.live)
                        .modifier(VoiceWordsFollowBar(app: app, browser: browser, progressModel: browser.barProgressModel))
                case .barWithNeedsYou:
                    DockAgentRow(symbol: "questionmark.circle.fill", text: AgentRingState.needsYou.accessibilityValue ?? "") {
                        app.showAIView()
                    }
                    .modifier(DockSurface())
                    .accessibilityIdentifier("dockNeedsYou")
                case .barWithAnswerReady:
                    DockAgentRow(symbol: "checkmark.circle.fill", text: AgentRingState.done.accessibilityValue ?? "") {
                        if let record = app.readyAnswer { app.showAnswer(for: record) } else { app.showAIView() }
                    }
                    .modifier(DockSurface())
                    .accessibilityIdentifier("dockAnswerReady")
                case .barWithProblem:
                    DockAgentRow(symbol: "exclamationmark.triangle.fill", text: AgentRingState.failed.accessibilityValue ?? "") {
                        app.showAIView()
                    }
                    .modifier(DockSurface())
                    .accessibilityIdentifier("dockProblem")
                case .barWithOtherTab(let news):
                    DockAgentRow(symbol: news.symbol, text: news.text, chevron: "chevron.right") { app.openOtherTab(news) }
                        .modifier(DockSurface())
                        .accessibilityLabel(news.spoken)
                        .accessibilityIdentifier("dockOtherTab")
                case .barWithRingTip:
                    DockRingTip(router: router, barOnTop: app.settings.browserBarPosition.resolved(isSplit: false) == .top)
                        .modifier(DockSurface())
                case .barWithHint(let hint):
                    DockHintRow(app: app, hint: hint)
                        .modifier(DockSurface())
                case .bar, .drawer:
                    EmptyView()
                }
            }
            .frame(maxWidth: floatsTrailing ? 420 : DCTheme.contentMaxWidth)
        }
    }
}

// MARK: - Rows

/// The Agent waits, has answered or stopped; the whole row opens it.
private struct DockAgentRow: View {
    let symbol: String
    let text: String
    var chevron = "chevron.up"
    let open: () -> Void

    var body: some View {
        Button {
            DCHaptics.tap()
            open()
        } label: {
            HStack(spacing: DCTheme.spacingS) {
                Image(systemName: symbol)
                    .foregroundStyle(DCTheme.goldInk)
                    .accessibilityHidden(true)
                Text(verbatim: text)
                    .font(.subheadline.weight(.semibold))
                Spacer(minLength: 0)
                Image(systemName: chevron)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.tertiary)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, DCTheme.spacingM)
            .frame(maxWidth: .infinity, minHeight: 48)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// Once, after an update: what the gold ring does now.
private struct DockRingTip: View {
    let router: PresentationRouter
    let barOnTop: Bool
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        // At the largest sizes the button goes below, so that the text has the whole width.
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 0))
            : AnyLayout(HStackLayout(spacing: DCTheme.spacingS))
        layout {
            Group {
                if barOnTop {
                    Text("Tap the gold ring to talk. Pull it down for the chat.", comment: "One-time tip above the browser bar after an update, with the address bar at the top")
                } else {
                    Text("Tap the gold ring to talk. Pull it up for the chat.", comment: "One-time tip above the browser bar after an update")
                }
            }
            .font(.subheadline.weight(.medium))
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                DCHaptics.tap()
                router.ringTipDone()
            } label: {
                Text("Got it", comment: "Closes the one-time tip about the gold ring")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(DCTheme.goldInk)
                    .frame(minWidth: DCTheme.controlHeight, minHeight: DCTheme.controlHeight)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("dockRingTipDone")
        }
        .padding(.horizontal, DCTheme.spacingM)
        .frame(minHeight: 48)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("dockRingTip")
        .onAppear { router.ringTipShown() }
    }
}

/// The AI drawer's hint while it is closed: the text opens the drawer at
/// medium, the button opens it and does the action.
struct DockHintRow: View {
    @ObservedObject var app: AppModel
    let hint: DrawerHint.Row
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        HStack(spacing: 0) {
            Button {
                DCHaptics.tap()
                app.showAIView()
            } label: {
                HStack(spacing: DCTheme.spacingS) {
                    if hint.isTip {
                        Image(systemName: "lightbulb.fill")
                            .foregroundStyle(DCTheme.warning)
                            .accessibilityHidden(true)
                    }
                    Text(verbatim: hint.text)
                        .font(.subheadline.weight(.medium))
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                        .fixedSize(horizontal: false, vertical: true)
                        .foregroundStyle(.primary)
                    Spacer(minLength: 0)
                }
                .padding(.leading, DCTheme.spacingM)
                .padding(.vertical, dynamicTypeSize.isAccessibilitySize ? DCTheme.spacingS : 0)
                .frame(maxWidth: .infinity, minHeight: 48)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(verbatim: hint.text))
            .accessibilityHint(Text("Opens the drawer", comment: "Accessibility hint of the AI drawer's hint row over the bar"))
            .accessibilityIdentifier("dockHintText")
            Button {
                DCHaptics.tap()
                app.performDrawerHint(hint.action)
            } label: {
                Image(systemName: hint.action.symbol)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(DCTheme.onGold)
                    .frame(width: 36, height: 36)
                    .background(DCTheme.gold, in: RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous))
                    .overlay(alignment: .topTrailing) {
                        if let badge = hint.action.badge {
                            Text(verbatim: badge)
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(DCTheme.goldInk)
                                .padding(.horizontal, 5)
                                .frame(minWidth: 18, minHeight: 18)
                                .background(DCTheme.goldWash, in: RoundedRectangle(cornerRadius: DCTheme.radiusSm, style: .continuous))
                                .offset(x: 6, y: -4)
                        }
                    }
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(verbatim: hint.action.title))
            .accessibilityIdentifier("dockHintAction")
            .padding(.trailing, DCTheme.spacingXS)
        }
        .background(Color(uiColor: .systemBackground), in:
            RoundedRectangle(cornerRadius: DCTheme.cardCornerRadius, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("dockHintRow")
    }
}

// MARK: - Levels

/// The microphone's and the voice's loudness, written by the audio threads and
/// read where it is drawn. Not observable: it changes many times a second.
final class VoiceLevels: @unchecked Sendable {
    private let lock = NSLock()
    private var inputLevel: Float = 0
    private var outputs: [Output] = []

    /// One piece of the voice and when it is heard.
    struct Output {
        let start: TimeInterval
        let end: TimeInterval
        let level: Float
    }

    func setInput(_ level: Float) {
        lock.lock(); inputLevel = level; lock.unlock()
    }

    /// The voice arrives about four times faster than it is heard, so each piece keeps its own time.
    func addOutput(_ pieces: [Output], at now: TimeInterval) {
        lock.lock(); defer { lock.unlock() }
        outputs.removeAll { $0.end < now }
        outputs += pieces
    }

    func clearOutput() {
        lock.lock(); outputs = []; lock.unlock()
    }

    var input: Float {
        lock.lock(); defer { lock.unlock() }
        return inputLevel
    }

    /// The voice's level as it is heard at `time`; zero when nothing plays.
    func output(at time: TimeInterval) -> Float {
        lock.lock(); defer { lock.unlock() }
        return outputs.first { $0.start <= time && time < $0.end }?.level ?? 0
    }
}
