import Combine
import SwiftUI
import UIKit

// MARK: - What a run says off screen

/// The haptic and the VoiceOver words of a run that ends or waits for the person, panel open or closed.
/// Haptics come once per run, and not for an end within 2 s. `AppModel.announce` says the words.
@MainActor
struct AgentRunSignals {
    enum Haptic: Equatable { case success, warning, needsYou }
    var haptic: (Haptic) -> Void = { haptic in
        switch haptic {
        case .success: DCHaptics.success()
        case .warning: DCHaptics.warning()
        case .needsYou: DCHaptics.tap()
        }
    }
    var elapsed: (BrowserAgentRun) -> TimeInterval = { Date().timeIntervalSince($0.startedAt) }
    private var tappedRunIDs: Set<UUID> = []

    /// Plays the haptic of a run's end and returns what to announce.
    func ended(_ run: BrowserAgentRun) -> String? {
        let feel: Haptic
        let words: String?
        switch run.state {
        case .completed:
            (feel, words) = (.success, AgentRingState.done.accessibilityValue)
        case .failed(let message):
            (feel, words) = (.warning, message)
        case .stepLimitReached(let limit):
            (feel, words) = (.warning, String(
                localized: "Stopped after \(limit) steps",
                comment: "Browser agent step limit card title; placeholder is the step limit integer"
            ))
        case .idle, .running, .stopped:
            return nil
        }
        if elapsed(run) >= 2 { haptic(feel) }
        return words
    }

    mutating func needsYou(runID: UUID) {
        if tappedRunIDs.insert(runID).inserted { haptic(.needsYou) }
    }
}

// MARK: - iPhone AI drawer
//
// A system sheet over the page with two heights: medium (the page stays
// scrollable and tappable) and large; and a third one, as high as the card of
// a request that waits for the person (ApprovalCard.swift). It shows on web pages, never on the
// Forums home, and opens from the bar's AI button or the hint row over the
// bar (Dock.swift). A swipe down closes it (from large a slow drag stops at
// medium, a flick closes it). While it is up, every root presentation is
// hosted inside it (PresentationRouter.swift), so it comes back at the same
// height after each.

struct AIDrawerModifier: ViewModifier {
    @ObservedObject var app: AppModel
    @ObservedObject var router: PresentationRouter
    let onOpenURL: (URL) -> Void
    let onForumAdded: (Forum) -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    init(
        app: AppModel,
        onOpenURL: @escaping (URL) -> Void,
        onForumAdded: @escaping (Forum) -> Void
    ) {
        self.app = app
        router = app.router
        self.onOpenURL = onOpenURL
        self.onForumAdded = onForumAdded
    }

    private var isPresented: Binding<Bool> {
        Binding(
            get: { router.drawerPhase.isPresented },
            set: { shown in
                // A swipe down (SwiftUI also writes false when the app
                // closes it: the phase has moved on already then).
                if !shown, router.drawerPhase.isPresented {
                    router.wantsDrawer = false
                    router.dismissDrawer()
                }
            }
        )
    }

    func body(content: Content) -> some View {
        // Not onDisappear: a full-screen cover over the drawer hides its
        // content too, and the host must stay active under it.
        content.sheet(isPresented: isPresented, onDismiss: {
            router.drawerDismissed()
            // Reopened while it was still closing.
            app.syncDrawer()
        }) {
            DrawerContent(app: app, router: router, onOpenURL: onOpenURL)
                .modifier(RouterHost(
                    app: app,
                    active: router.drawerHostIsActive,
                    onForumAdded: onForumAdded
                ))
                .presentationDetents(
                    router.drawerDetents,
                    selection: $router.drawerDetentSelection
                )
                // Start with room for accessibility text. Medium remains
                // available when the reader lowers the drawer to see a post.
                // Not while a Your step waits: the page's field must stay visible above the drawer.
                .onChange(of: dynamicTypeSize, initial: true) {
                    if dynamicTypeSize.isAccessibilitySize, router.drawerDetent != .card, !app.agentConfirmations.pending.contains(where: { $0.kind != nil }) {
                        router.drawerDetent = .large
                    }
                }
                .presentationBackgroundInteraction(.enabled(upThrough: router.drawerDetent == .card ? router.drawerDetentSelection : .medium))
                // A card higher than its room scrolls; a drag on it must not turn into the conversation.
                .presentationContentInteraction(router.drawerDetent == .card ? .scrolls : .automatic)
                // On its side the iPhone would give a sheet the whole screen; the page must stay visible.
                .presentationCompactAdaptation(horizontal: .sheet, vertical: router.drawerDetent == .card ? .sheet : .automatic)
                .presentationDragIndicator(.visible)
                .onAppear {
                    #if DEBUG
                    if AIDrawerDebug.dropsThisPresentation() { return }
                    #endif
                    router.drawerAppeared()
                }
        }
    }
}

extension AppModel {
    /// The drawer shows on web pages and on an empty tab with a chat, not on Home otherwise or over the tab overview.
    var isDrawerAvailable: Bool {
        router.usesDrawer && (!browser.showsForumsHome || homeHasChat) && !router.isTabOverviewPresented
    }

    /// Whether the split layout's AI panel has content to show: always on a web
    /// page or an empty tab with a chat, and over Home once a page or topic has been opened or History is up.
    var isSplitPanelAvailable: Bool {
        if !browser.showsForumsHome || homeHasChat { return true }
        if panelRoute != .topic { return true }
        if assistantPageState == .loading, !browser.isLoading { return false }
        return browser.currentURL != nil || currentTopic != nil
    }

    /// The AI view comes forward: in the drawer layout the drawer at medium,
    /// in the split layout the panel. Every entry point goes through here
    /// (the AI button, the hint row, Answer ready, ⌘ shortcuts, hand-offs).
    /// Not on Home without a chat: nothing changes there, so no request is
    /// left armed. Returns whether it shows.
    @discardableResult
    func showAIView() -> Bool {
        if browser.showsForumsHome {
            guard homeHasChat else { return false }
            // Stays open when the conversation is cleared.
            router.homeChatTabID = tabs.currentTabID
        }
        if appleIntelligenceStatus == .unavailable(.modelNotReady) {
            refreshAppleIntelligenceStatus()
        }
        if router.usesDrawer {
            if !router.wantsDrawer {
                router.openDrawer(at: .medium)
            } else if router.drawerDetent == .card {
                router.drawerDetent = .medium
            }
        } else if !router.splitPanelMode.isVisible(onHome: browser.showsForumsHome) {
            router.splitPanelMode = .shown
        }
        return true
    }

    /// ⌥⌘0 and the split bar's toggle: the panel hides or shows (also over
    /// Home, where it is collapsed by default); the drawer closes or opens.
    func toggleAIView() {
        if router.usesDrawer {
            if router.wantsDrawer {
                router.closeDrawer()
            } else {
                showAIView()
            }
        } else {
            let currentlyVisible = isSplitPanelAvailable && router.splitPanelMode.isVisible(onHome: browser.showsForumsHome)
            if !currentlyVisible, !isSplitPanelAvailable { return }
            router.splitPanelMode = currentlyVisible ? .hidden : .shown
        }
    }

    /// History and Settings (the menus, Home's top bar, ⌘, and ⇧⌘Y). History:
    /// a sheet in the drawer layout and over Home, in the panel in the split
    /// layout. Settings: a sheet everywhere (one host; in the split panel its
    /// navigation stack would sit inside the page's and lose its bar).
    func openPanelRoute(_ route: ExpandedPanelRoute) {
        browser.setEditingAddress(false)
        if route == .history, !router.usesDrawer, !browser.showsForumsHome {
            panelRoute = .history
            showAIView()
        } else {
            router.item = .expanded(route)
        }
    }

    /// Whether `SplitWorkspace` mounts its inline `AssistantPanel`. Waits
    /// until any compact drawer sheet has finished closing (`drawerPhase == .closed`)
    /// so `AIDrawerContent` and `AssistantPanel` are never mounted at once.
    func showsSplitPanel(forWidth width: CGFloat? = nil) -> Bool {
        let isSplit = router.splitLayout ?? width.map { ContentView.usesSplitLayout(width: $0) } ?? false
        return !router.isTabOverviewPresented
            && isSplit
            && router.drawerPhase == .closed
            && isSplitPanelAvailable
            && router.splitPanelMode.isVisible(onHome: browser.showsForumsHome)
    }

    /// The drawer or the split panel is up.
    var isAIViewShown: Bool {
        router.drawerPhase.isPresented || showsSplitPanel()
    }

    /// Maps the current tab's Agent state to the single `AgentRingState` used by every bar ring.
    func agentRingState(isAvailable: Bool) -> AgentRingState {
        AgentRingState.resolve(
            isAvailable: isAvailable,
            hasPendingConfirmation: !agentConfirmations.pending.isEmpty || browserAgent.awaitingConsentProvider != nil,
            runState: browserAgent.runState,
            lastRunID: browserAgent.runs.last?.id,
            seenRunID: browserAgent.seenRunID,
            hasActiveResearch: activeResearch != nil,
            hasReadyAnswer: readyAnswer != nil
        )
    }

    /// The AI view went away (the drawer closed, the panel hid, the window
    /// changed layout): the next time it opens on the topic, not on the
    /// History or Settings it last showed. Not while a dropped drawer is
    /// tried again (still wanted) or while the tab overview temporarily hides the panel.
    func aiViewVisibilityChanged() {
        // Back at the page after typing: voice hears again.
        if !isAIViewShown, !router.wantsDrawer { voice.session?.setPausedForTyping(false) }
        guard !router.isTabOverviewPresented else { return }
        if isAIViewShown {
            browserAgent.markCurrentRunSeen()
        }
        if !isAIViewShown, !router.wantsDrawer, !voice.isActive {
            voice.dismiss()
        }
        guard !isAIViewShown, !router.wantsDrawer, panelRoute != .topic else { return }
        panelRoute = .topic
    }

    /// "Answer ready" (the row over the bar, the drawer's status row): an old
    /// Research run's record opens its saved answer, read-only in History.
    func showAnswer(for record: WorkRecord) {
        guard let id = agentRunID(for: record), agentRuns.contains(where: { $0.id == id }) else { return }
        openAgentRun(id: id)
        router.answersSeenAt = Date()
    }

    /// Presents or closes the drawer to match the request, but only while no
    /// root presentation is up: the router host moves with the drawer, so
    /// moving it under a live sheet would close that sheet. While it is on
    /// its way in or out, the sheet's callbacks (or the router's watchdog)
    /// come back here.
    func syncDrawer() {
        guard rootPresentation == nil, router.onboardingReplay != .waitingForSheet else { return }
        let wanted = router.wantsDrawer && isDrawerAvailable
        switch router.drawerPhase {
        case .closed where wanted: router.presentDrawer()
        case .presenting where !wanted, .shown where !wanted: router.dismissDrawer()
        default: break
        }
    }
}

/// Keeps the drawer in step with the page, the request and the root
/// presentations, and resets the mode for a new topic. On the root view.
struct AIDrawerCoordinator: ViewModifier {
    @ObservedObject var app: AppModel
    @ObservedObject var tabs: BrowserTabs
    @ObservedObject var router: PresentationRouter
    /// What the last Home check saw. `onReceive` replays when `body` rebuilds
    /// its publisher, which must not reset a panel the reader just hid.
    @State private var lastPlace: AIViewPlace?

    init(app: AppModel) {
        self.app = app
        tabs = app.tabs
        router = app.router
    }

    func body(content: Content) -> some View {
        content
            // A citation or solved-hint jump landed (§4.5).
            .sensoryFeedback(.selection, trigger: app.citationJump)
            .background { ApprovalCardWatcher(app: app, tabs: tabs, router: router) }
            .onChange(of: router.wantsDrawer) { app.syncDrawer() }
            .onChange(of: router.isTabOverviewPresented) { app.syncDrawer() }
            .onChange(of: router.homeChatTabID) { syncHomeVisibility() }
            .onChange(of: app.isAIViewShown) { app.aiViewVisibilityChanged() }
            // Closed again by the watchdog (a dropped presentation): retry.
            .onChange(of: router.drawerPhase) { app.syncDrawer() }
            .onChange(of: app.rootPresentation?.id) { app.syncDrawer() }
            .onChange(of: tabs.currentTabID) {
                syncHomeVisibility()
                if app.isAIViewShown {
                    app.browserAgent.markCurrentRunSeen()
                }
            }
            // The browser's and the controllers' changes don't re-render the
            // root, and arrive before the value lands: look once it has.
            .onReceive(
                tabs.currentTab.browser.$isForumsHomeRequested
                    .combineLatest(tabs.currentTab.browser.$currentURL.map { $0 == nil })
                    .map { $0 || $1 }
                    .removeDuplicates()
            ) { _ in
                Task { @MainActor in
                    syncHomeVisibility()
                }
            }
    }

    private func syncHomeVisibility() {
        let place = AIViewPlace(app), last = lastPlace
        guard place != last else { return }
        lastPlace = place
        // Leaving for Home closes the drawer; leaving Home pops
        // the pages pushed over it. The split panel goes back to
        // collapsed on Home, shown on pages (a hide or show by
        // the reader holds until Home comes or goes).
        if place == .home { router.closeDrawer() }
        router.splitPanelMode = place.panelMode(from: last, mode: router.splitPanelMode)
        app.aiViewVisibilityChanged()
        app.syncDrawer()
    }
}

/// The card of a request that waits for the person, or the conversation.
private struct DrawerContent: View {
    let app: AppModel
    @ObservedObject var router: PresentationRouter
    let onOpenURL: (URL) -> Void

    var body: some View {
        ZStack {
            if router.drawerDetent == .card {
                ApprovalCardDrawer(app: app, tabs: app.tabs, router: router)
            } else {
                AIDrawerContent(app: app, router: router, onOpenURL: onOpenURL)
            }
        }
        #if DEBUG
        .overlay(alignment: .topLeading) { DrawerDebugState(router: router) }
        #endif
    }
}

struct AIDrawerContent: View {
    let app: AppModel
    @ObservedObject var router: PresentationRouter
    let onOpenURL: (URL) -> Void
    @State private var bottomInset: CGFloat = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let _ = PerfProbe.hit("AIDrawerContent.body")
        AssistantPanel(
            app: app,
            // Post & responses opens as a sheet over the drawer.
            onExpand: { route in app.router.item = .expanded(route) },
            onOpenURL: onOpenURL
        )
        .environment(\.composerBottomInset, bottomInset)
        .environment(\.composerFocusChanged, ComposerFocusAction { focused in
            // Never cover the keyboard.
            if focused { setDetent(.large) }
        })
        // Manage and Settings need the room.
        .onReceive(app.$panelRoute.removeDuplicates()) { route in
            if route != .topic { setDetent(.large) }
        }
        // Open on a topic: the hint row's first-run tip has done its job.
        .onReceive(app.$currentTopic.map { $0 != nil }.removeDuplicates()) { onTopic in
            if onTopic { router.summarizeTipSeen() }
        }
        // VoiceOver's escape (two-finger scrub) closes the drawer.
        .accessibilityElement(children: .contain)
        .accessibilityAction(.escape) { router.closeDrawer() }
        #if DEBUG
        .overlay(alignment: .topLeading) {
            VStack(alignment: .leading, spacing: 0) {
                if AssistantDebug.has("-dc-perf-probe") { PerfProbeState(app: app) }
                if AssistantDebug.has("-dc-state-debug"), router.drawerPhase == .shown {
                    AppStateDigestDebugView(app: app)
                }
            }
        }
        #endif
        .ignoresSafeArea(.container, edges: .bottom)
        .onAppear {
            bottomInset = Self.windowBottomInset()
            if app.assistantPageState == .topic { router.summarizeTipSeen() }
        }
    }

    private func setDetent(_ detent: DrawerDetent) {
        guard router.drawerDetent != detent else { return }
        withAnimation(DCMotion.respecting(reduceMotion, DCMotion.standard)) { router.drawerDetent = detent }
    }

    private static func windowBottomInset() -> CGFloat {
        guard let window = window(),
              window.traitCollection.horizontalSizeClass == .compact
              || window.traitCollection.verticalSizeClass == .compact else { return 0 }
        return window.safeAreaInsets.bottom
    }

    /// The window the drawer comes up in.
    static func window() -> UIWindow? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
        // Never the app lock's cover, which is above the app's level.
        let key = scene?.keyWindow
        return key?.windowLevel == .normal ? key : scene?.windows.first { $0.windowLevel == .normal }
    }
}

#if DEBUG
/// The drawer's height as an accessibility element for UI tests
/// (`drawerState`, label `detent=<card|medium|large>`).
private struct DrawerDebugState: View {
    @ObservedObject var router: PresentationRouter

    var body: some View {
        let state = "detent=\(router.drawerDetent.rawValue)"
        Text(verbatim: state)
            .font(.system(size: 2))
            .frame(width: 4, height: 4)
            .opacity(0.02)
            .allowsHitTesting(false)
            .accessibilityLabel(Text(verbatim: state))
            .accessibilityIdentifier("drawerState")
    }
}
#endif

#if DEBUG
/// `-dc-drawer-drop-first`: the first presentation's content never reports
/// it appeared, as when UIKit drops a presentation (UI tests of the watchdog).
enum AIDrawerDebug {
    private static var dropped = false

    /// `-dc-drop-first-cover`: the first full-screen cover is not presented until it is asked for again, as when
    /// UIKit drops it.
    static func holdsCoverBack() -> Bool {
        guard AssistantDebug.has("-dc-drop-first-cover") else { return false }
        return !coverAskedAgain
    }

    static func askedCoverAgain() { coverAskedAgain = true }
    private static var coverAskedAgain = false

    static func dropsThisPresentation() -> Bool {
        guard AssistantDebug.has("-dc-drawer-drop-first"), !dropped else { return false }
        dropped = true
        return true
    }
}
#endif
