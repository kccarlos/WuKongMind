import SwiftUI
import UIKit

// MARK: - Presentation router
//
// Every sheet, full-screen cover and alert that used to hang off the root
// (WukongMindApp, ContentView) goes through one host, `RouterHost`. SwiftUI
// presents one sheet per view level, so while the iPhone AI drawer (itself a
// sheet) is up the host sits inside the drawer's content; otherwise it sits on
// the root. Presenters nested inside the panel or a routed sheet stay local.
//
// - `RootPresentation`   what the host shows; derived from the app's own
//                        triggers (`requestedSettingsPage`, …) plus
//                        `PresentationRouter.item`
// - `RootAlert`          the root alert (an error; DEBUG: the keychain probe)
// - `PresentationRouter` explicit routes, the walkthrough replay and the
//                        drawer's state (open, detent, host location)

/// Optional follow-up action offered by the root error alert.
enum ErrorAction: Equatable {
    /// Opens Settings › AI models so the user can add or update an API key.
    case openAIModels
}

/// An error waiting for the root alert (`AppModel.errorQueue`); its own id,
/// so the same message coming back later shows again.
struct PresentedError: Identifiable, Equatable {
    let id = UUID()
    let message: String
    var action: ErrorAction? = nil
}

/// A sheet or full-screen cover presented from the root.
enum RootPresentation: Identifiable, Equatable {
    case onboarding
    case providerSetup(ModelRole)
    case settings(SettingsPage)
    case expanded(ExpandedPanelRoute)
    case translatePosts
    case translateText(title: String, text: String, target: String)
    case pinnedForums
    case instructions
    case exportOptions
    case addForum
    /// The Bookmarks list (`BookmarksView.swift`).
    case bookmarks
    /// The Downloads list (`DownloadsSheet.swift`).
    case downloads
    /// "Share from Safari or Chrome" (Home card).
    case shareHowTo
    /// M4 userscript import & update review sheet (`ScriptImportViews.swift`).
    case scriptImport
    /// A finished download: Quick Look, the share sheet, or the Files picker at its folder (`DownloadPresentation`).
    case download(DownloadPresentation)
    /// Before the first request that sends web page content to a third-party AI provider (`AIDataConsent.swift`).
    case aiConsent(AIProvider)
    /// Before the first live voice session sending microphone audio to Google (`AIDataConsent.swift`).
    case voiceConsent(VoiceProvider)
    /// Terms of Use acceptance shown once on first run before onboarding and consent (`TermsAndReporting.swift`).
    case termsGate
    /// Report an AI summary or answer (`TermsAndReporting.swift`).
    case reportAIOutput(AIOutputReportTarget)
    #if DEBUG
    /// `-dc-show-settings <page>`: Settings as a cover (screenshots).
    case debugSettings(SettingsPage?)
    #endif

    var id: String {
        switch self {
        // On iPhone Terms and onboarding are one cover: one id, so the cover stays and its content cross-fades.
        case .onboarding: isFullScreen ? RootPresentation.firstRunCoverID : "onboarding"
        case .providerSetup(let role): "providerSetup-\(role.rawValue)"
        case .settings(let page): "settings-\(page.rawValue)"
        case .expanded(let route): "expanded-\(route.rawValue)"
        case .translatePosts: "translatePosts"
        case .translateText(let title, let text, let target): "translateText-\(target)-\(title.hashValue)-\(text.hashValue)"
        case .pinnedForums: "pinnedForums"
        case .instructions: "instructions"
        case .exportOptions: "exportOptions"
        case .addForum: "addForum"
        case .bookmarks: "bookmarks"
        case .downloads: "downloads"
        case .shareHowTo: "shareHowTo"
        case .scriptImport: "scriptImport"
        case .download(let presentation): "download-\(presentation)"
        case .aiConsent(let provider): "aiConsent-\(provider.rawValue)"
        case .voiceConsent(let provider): "voiceConsent-\(provider.rawValue)"
        case .termsGate: RootPresentation.firstRunCoverID
        case .reportAIOutput(let target): "reportAIOutput-\(target.id)"
        #if DEBUG
        case .debugSettings(let page): "debugSettings-\(page?.rawValue ?? "root")"
        #endif
        }
    }

    static let firstRunCoverID = "firstRun"

    /// Covers the whole screen instead of a sheet.
    var isFullScreen: Bool {
        switch self {
        // iPhone: a cover. iPad: a form sheet over the browser.
        case .onboarding: UIDevice.current.userInterfaceIdiom == .phone
        case .aiConsent, .voiceConsent, .termsGate: true
        #if DEBUG
        case .debugSettings: true
        #endif
        default: false
        }
    }
}

/// The root alert.
enum RootAlert: Identifiable, Equatable {
    case error(PresentedError)
    /// Notices when a run ends (`AppModel.offerRunNotices`).
    case runNotices
    #if DEBUG
    case keychainProbe(String)
    #endif

    var id: String {
        switch self {
        case .error(let error): "error-\(error.id)"
        case .runNotices: "runNotices"
        #if DEBUG
        case .keychainProbe: "keychainProbe"
        #endif
        }
    }
}

/// Where the iPhone drawer's sheet is. Moves on from the sheet's own
/// callbacks (its content appearing, its dismissal); UIKit can drop a
/// presentation (another one still animating), so a phase that does not move
/// on in time falls back to `.closed` (`PresentationRouter.watchdogDelay`).
enum DrawerPhase: Equatable {
    /// No sheet: the root hosts the root presentations.
    case closed
    /// Asked for; waiting for its content to appear.
    case presenting
    /// Up: the drawer hosts the root presentations.
    case shown
    /// Asked to close; waiting for the sheet's dismissal.
    case dismissing
    /// A presentation never appeared: closed for a moment (a sheet still on
    /// screen goes first), then tried again.
    case recovering

    /// The sheet's `isPresented`.
    var isPresented: Bool { self == .presenting || self == .shown }
}

/// Settings › Help › Show onboarding again. A routed sheet (Settings) goes
/// first and the walkthrough's cover comes once it has gone: UIKit drops a
/// cover presented while a sheet is still leaving.
enum OnboardingReplay: Equatable {
    case none
    /// Asked for over a sheet; waiting for the sheet's dismissal.
    case waitingForSheet
    case showing
}

/// Whether the split layout's AI panel shows: collapsed on Home, shown on
/// pages, until the reader hides or shows it (back to `.auto` when Home
/// comes or goes).
enum SplitPanelMode: Equatable {
    case auto, shown, hidden

    func isVisible(onHome: Bool) -> Bool {
        switch self {
        case .auto: !onHome
        case .shown: true
        case .hidden: false
        }
    }

    /// The mode after the toggle button.
    func toggled(onHome: Bool) -> SplitPanelMode {
        isVisible(onHome: onHome) ? .hidden : .shown
    }
}

/// Heights of the AI drawer. No smaller height for the conversation: closed,
/// the hint row over the bar (Dock.swift) says what it can do.
enum DrawerDetent: String {
    /// As high as the card of a request that waits for the person (`ApprovalCard.swift`):
    /// the drawer then shows only that card.
    case card
    case medium
    case large
}

@MainActor
final class PresentationRouter: ObservableObject {
    /// Routes the app asks for explicitly (the others follow app state).
    @Published var item: RootPresentation?
    /// Whether the multi-tab card grid overview (`TabOverviewView`) is currently open.
    @Published var isTabOverviewPresented = false
    /// The overview shows its search field and only the tabs that match.
    @Published var isSearchingTabs = false
    /// Settings › Help › replay the walkthrough.
    @Published var onboardingReplay: OnboardingReplay = .none
    var replayingOnboarding: Bool { onboardingReplay != .none }
    #if DEBUG
    @Published var keychainProbeResult: String?
    #endif

    // MARK: Window layout (Phase 8)

    /// Side by side (page left, AI panel right) or the drawer layout, by
    /// window width (`WorkspaceMetrics.nextIsSplit`, with hysteresis). nil
    /// until the first size is known.
    @Published var splitLayout: Bool?
    /// Live window width from `ContentView` so views inside `NavigationStack`
    /// track rotation and Split View / Stage Manager resizes without stale closures.
    @Published var windowWidth: CGFloat = 0
    /// Whether the split layout's AI panel shows.
    @Published var splitPanelMode: SplitPanelMode = .auto
    /// Live AI panel width while dragging `PanelResizeHandle` (`nil` at rest).
    @Published var splitPanelDragWidth: CGFloat?
    /// Incremented when ⌘L requests address bar editing so the bar host updates immediately.
    @Published var addressEditRevision = 0
    /// Armed when "Ask the Agent" is triggered from outside the composer without a ready model.
    @Published var pendingProviderSetup = false
    /// The empty tab the person asked the Agent in: it has a chat before (and without) a run (`AppModel.homeHasChat`).
    @Published var homeChatTabID: String?
    /// Whether a narrow-window drawer is wide enough for a two-column medium summary.
    @Published var usesWideDrawerSummary = false

    /// The bottom bar and the AI drawer: iPhone, and iPad windows narrower
    /// than the split threshold.
    var usesDrawer: Bool { splitLayout != true }

    // MARK: Drawer (iPhone and narrow windows)

    /// The user (or a hand-off) wants the AI drawer; it shows on web pages,
    /// not on the Forums home (`AppModel.syncDrawer`).
    @Published var wantsDrawer = false
    /// The drawer's height; the sheet comes back at the same one after every
    /// presentation.
    @Published var drawerDetent: DrawerDetent = .medium
    /// How high `.card` is, from the card itself (`ApprovalCardDrawer`).
    @Published var cardHeight: CGFloat = 240
    /// The room of the window while the card is up; a new one (rotation, a resized window) fits the card again.
    @Published var cardWindow = CGSize.zero
    /// The sheet's binding.
    var drawerDetentSelection: PresentationDetent {
        get {
            switch drawerDetent {
            case .card: .height(cardHeight)
            case .medium: .medium
            case .large: .large
            }
        }
        set {
            switch newValue {
            case .large: if drawerDetent != .large { drawerDetent = .large }
            case .medium: if drawerDetent != .medium { drawerDetent = .medium }
            // A card's height, this one or the one before it: still the card.
            default: break
            }
        }
    }
    /// The heights a drag can reach. A card has one: scrolling a high card must not pull the drawer up over the page.
    var drawerDetents: Set<PresentationDetent> {
        drawerDetent == .card ? [.height(cardHeight)] : [.medium, .large]
    }
    /// Where the drawer's sheet is. Only moves on while nothing routed is
    /// up, so the host never moves under a live presentation; routed
    /// presentations wait while it is presenting or dismissing.
    @Published private(set) var drawerPhase: DrawerPhase = .closed
    /// Presentations in a row that never appeared; after
    /// `maximumDroppedPresentations` the request is given up.
    private var droppedPresentations = 0
    private var watchdog: Task<Void, Never>?
    /// How long presenting or dismissing may take before it is taken as
    /// dropped.
    var watchdogDelay: Duration = .seconds(2)
    /// How long `.recovering` lasts.
    var recoveryDelay: Duration = .milliseconds(600)
    static let maximumDroppedPresentations = 2
    /// How long a dismissed sheet takes to leave for good before a cover can
    /// be presented in its place.
    static var settleDelay: Duration = .milliseconds(450)
    /// How long a root presentation may take to appear before it is taken as dropped.
    static var appearanceDeadline: Duration = .seconds(1)
    /// How long anything waiting for a sheet's dismissal to report (a replay,
    /// consent, a script import) waits before going on anyway.
    static var dismissalFallback: Duration = .seconds(1)
    /// The id of the root sheet the host has presented, until its dismissal
    /// reports (`AppModel.rootSheetDismissed`): up, or leaving. A cover or a
    /// different sheet asked for meanwhile is dropped by UIKit, so it waits.
    @Published var sheetOnScreen: String?
    private var sheetFallback: Task<Void, Never>?

    /// A sheet is on its way out (nothing the host presents is wanted any
    /// more): if its dismissal does not report in time, it is taken as gone.
    func sheetDismissalBegan() {
        guard sheetOnScreen != nil, sheetFallback == nil else { return }
        sheetFallback = Task { @MainActor [weak self] in
            try? await Task.sleep(for: PresentationRouter.dismissalFallback)
            guard !Task.isCancelled else { return }
            self?.sheetReported()
        }
    }

    func sheetDismissalCancelled() {
        sheetFallback?.cancel()
        sheetFallback = nil
    }

    func sheetReported() {
        sheetDismissalCancelled()
        sheetOnScreen = nil
    }
    /// Ask the forum answers finished after this show "Answer ready" in the
    /// drawer's status row until the reader opens Ask the forum.
    @Published var answersSeenAt = Date()
    /// The hint row's "Summarize this topic" tip is still to come: until the
    /// drawer first opens on a topic or a summary starts. Kept in the user
    /// defaults (`summarizeTipKey`); published so the row goes at once.
    @Published private(set) var summarizeTipPending = !UserDefaults.standard.bool(forKey: summarizeTipKey)

    func summarizeTipSeen() {
        guard summarizeTipPending else { return }
        summarizeTipPending = false
        UserDefaults.standard.set(true, forKey: Self.summarizeTipKey)
    }

    /// The one-time tip for people who update: a tap on the gold ring talks now, and the chat is a pull. Someone new
    /// never sees it.
    @Published private(set) var ringTipPending = false

    /// At launch. `isUpdate`: the walkthrough was done before, so the app was here already.
    func prepareRingTip(isUpdate: Bool, in defaults: UserDefaults = .standard) {
        let seen = defaults.bool(forKey: Self.ringTipKey)
        ringTipPending = isUpdate && !seen
        if !isUpdate, !seen { ringTipShown(in: defaults) }
    }

    /// On screen: it stays until it is closed or the ring is used, but does not come again at the next launch.
    func ringTipShown(in defaults: UserDefaults = .standard) {
        defaults.set(true, forKey: Self.ringTipKey)
    }

    func ringTipDone() {
        if ringTipPending { ringTipPending = false }
    }

    #if DEBUG
    /// After the launch arguments reset or set the tips.
    func reloadSummarizeTip() {
        summarizeTipPending = !UserDefaults.standard.bool(forKey: Self.summarizeTipKey)
    }
    #endif

    func openDrawer(at detent: DrawerDetent = .medium) {
        drawerDetent = detent
        droppedPresentations = 0
        PerfProbe.mark("wantsDrawer")
        wantsDrawer = true
    }

    func closeDrawer() {
        wantsDrawer = false
    }

    /// Which host presents the root sheets, covers and alerts: the root
    /// while the drawer is closed, the drawer while it is up, neither while
    /// it is on its way.
    var rootHostIsActive: Bool { drawerPhase == .closed || drawerPhase == .recovering }
    var drawerHostIsActive: Bool { drawerPhase == .shown }

    func presentDrawer() {
        guard drawerPhase == .closed else { return }
        move(to: .presenting)
    }

    func dismissDrawer() {
        guard drawerPhase.isPresented else { return }
        move(to: .dismissing)
    }

    /// The drawer's content appeared.
    func drawerAppeared() {
        guard drawerPhase == .presenting else { return }
        droppedPresentations = 0
        move(to: .shown)
    }

    /// The sheet was dismissed (by `dismissDrawer` or a swipe).
    func drawerDismissed() {
        move(to: .closed)
    }

    private func move(to phase: DrawerPhase) {
        PerfProbe.mark("phase.\(phase)")
        drawerPhase = phase
        watchdog?.cancel()
        let delay: Duration
        switch phase {
        case .presenting, .dismissing: delay = watchdogDelay
        case .recovering: delay = recoveryDelay
        case .closed, .shown: return
        }
        watchdog = Task { @MainActor [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled, let self, self.drawerPhase == phase else { return }
            self.timedOut(in: phase)
        }
    }

    /// The sheet never appeared (or never went): closed, so the root host is
    /// not left inactive. A drawer still wanted is tried again after
    /// `.recovering` (`AppModel.syncDrawer`), and given up after a few.
    private func timedOut(in phase: DrawerPhase) {
        switch phase {
        case .presenting:
            droppedPresentations += 1
            if droppedPresentations >= Self.maximumDroppedPresentations {
                droppedPresentations = 0
                wantsDrawer = false
                move(to: .closed)
            } else {
                move(to: .recovering)
            }
        case .dismissing, .recovering:
            move(to: .closed)
        case .closed, .shown:
            break
        }
    }

    /// First-run tips, once each (§4.5): "Summarize this topic" over the bar
    /// (the hint row) and "Tap a post number to jump to it" with the first
    /// summary.
    static let summarizeTipKey = "dc.tipSummarizeShown"
    static let citationTipKey = "dc.tipCitationShown"
    static let ringTipKey = "dc.tipRingShown"
    /// "This topic / Whole forum" the first time the Ask box is focused (§5).
    static let tipKeys = [summarizeTipKey, citationTipKey]
}

/// A composer (chat, Ask the forum) gained or lost focus. The iPhone drawer
/// goes to its large height so it never covers the keyboard.
struct ComposerFocusAction {
    var action: (Bool) -> Void = { _ in }
    func callAsFunction(_ focused: Bool) { action(focused) }
}

private struct ComposerFocusKey: EnvironmentKey {
    static let defaultValue = ComposerFocusAction()
}

extension EnvironmentValues {
    var composerFocusChanged: ComposerFocusAction {
        get { self[ComposerFocusKey.self] }
        set { self[ComposerFocusKey.self] = newValue }
    }
}

// MARK: - Resolving

extension AppModel {
    /// What the root host shows, highest priority first. A request that
    /// arrives while a higher one is up waits until it closes.
    var rootPresentation: RootPresentation? {
        if needsTermsAcceptance { return .termsGate }
        if !settings.hasCompletedOnboarding || router.onboardingReplay == .showing { return .onboarding }
        // The sheet the replay was asked from is leaving: nothing else comes.
        if router.onboardingReplay == .waitingForSheet { return nil }
        // A run waits for consent: it comes before any sheet, which leaves first.
        if let provider = aiConsent.asking { return shown(.aiConsent(provider)) }
        if let provider = voice.consentProvider { return .voiceConsent(provider) }
        if let item = router.item { return item }
        // With Settings up the import opens inside it (SettingsRootView).
        if let page = requestedSettingsPage { return .settings(page) }
        if scriptImporter.activeSessionID != nil { return shown(.scriptImport) }
        return nil
    }

    /// `presentation` once the sheet that is up or leaving has reported its
    /// dismissal (UIKit drops a presentation asked for before).
    private func shown(_ presentation: RootPresentation) -> RootPresentation? {
        guard let up = router.sheetOnScreen, up != presentation.id else { return presentation }
        return nil
    }

    /// Clears the trigger behind a presentation the user closed.
    func dismissRootPresentation(_ presentation: RootPresentation) {
        switch presentation {
        case .onboarding:
            router.onboardingReplay = .none
            if !settings.hasCompletedOnboarding { completeOnboarding() }
        case .settings:
            requestedSettingsPage = nil
            requestedScriptID = nil
            if scriptImporter.activeSessionID != nil { scriptImporter.dismissImport() }
        case .scriptImport:
            scriptImporter.dismissImport()
        case .aiConsent(let provider):
            aiConsent.resolve(provider)
        case .voiceConsent:
            voice.declineConsent()
        case .providerSetup:
            router.item = nil
            needsProviderSetup = nil
        default:
            if router.item == presentation { router.item = nil }
        }
        syncDrawer()
    }

    /// Settings › Help › Show onboarding again. Settings (as a sheet or a
    /// Settings page request) closes for good, so it doesn't come back after
    /// the walkthrough.
    func replayOnboarding() {
        guard router.onboardingReplay == .none else { return }
        let overSheet = rootPresentation.map { !$0.isFullScreen } ?? false
        router.item = nil
        requestedSettingsPage = nil
        guard overSheet else {
            router.onboardingReplay = .showing
            return
        }
        router.onboardingReplay = .waitingForSheet
        // The sheet's dismissal moves it on; in case it never reports.
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: PresentationRouter.dismissalFallback)
            guard let self, self.router.onboardingReplay == .waitingForSheet else { return }
            self.router.onboardingReplay = .showing
        }
    }

    /// A root sheet went (its `onDismiss`). UIKit still finishes the
    /// dismissal for a moment after it reports (iPad form sheets), and a
    /// cover asked for then is dropped without a word, so it waits a beat.
    func rootSheetDismissed() {
        router.sheetReported()
        syncDrawer()
        guard router.onboardingReplay == .waitingForSheet else { return }
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: PresentationRouter.settleDelay)
            guard let self, self.router.onboardingReplay == .waitingForSheet else { return }
            self.router.onboardingReplay = .showing
        }
    }

    var rootAlert: RootAlert? {
        #if DEBUG
        if let result = router.keychainProbeResult { return .keychainProbe(result) }
        #endif
        return errorQueue.first.map(RootAlert.error) ?? (offersRunNotices ? .runNotices : nil)
    }

    func dismissRootAlert() {
        #if DEBUG
        if router.keychainProbeResult != nil {
            router.keychainProbeResult = nil
            return
        }
        #endif
        if rootAlert == .runNotices {
            offersRunNotices = false
        } else {
            dismissPresentedError()
        }
    }

    /// A shared link needs an AI provider first; not over the walkthrough.
    func presentProviderSetupIfNeeded() {
        guard let role = needsProviderSetup, acceptsSystemWork, !router.replayingOnboarding else { return }
        if isProviderReady(for: role) {
            needsProviderSetup = nil
        } else if router.item == nil {
            router.item = .providerSetup(role)
        }
    }
}

// MARK: - Host

/// What a full-screen cover shows: the root presentation now, so Terms and
/// onboarding (one cover, one id) cross-fade in place instead of the cover
/// sliding away and back. `shown` stays while the cover is leaving.
private struct RootCoverContent<Content: View>: View {
    @ObservedObject var app: AppModel
    let shown: RootPresentation
    @ViewBuilder let content: (RootPresentation) -> Content
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let current = app.rootPresentation.flatMap { $0.isFullScreen ? $0 : nil } ?? shown
        content(current)
            .transition(.opacity)
            .animation(DCMotion.respecting(reduceMotion, DCMotion.quick), value: current)
    }
}

/// Hosts every root presentation. Attached twice (drawer content and root);
/// only the `active` one presents.
struct RouterHost: ViewModifier {
    @ObservedObject var app: AppModel
    @ObservedObject var router: PresentationRouter
    @ObservedObject var podcast: PodcastController
    @ObservedObject var aiConsent: AIConsentGate
    @ObservedObject var voice: VoiceController
    let active: Bool
    /// The presentation whose content appeared. UIKit drops a presentation asked for while another one is still
    /// animating (a drawer sheet just up) without a word: the binding stays set and nothing shows.
    @State private var appeared: String?
    /// Takes the presentation away for a beat, so the next one is a fresh ask.
    @State private var representing = false
    /// A forum was added from the Add forum sheet.
    var onForumAdded: (Forum) -> Void = { _ in }

    init(
        app: AppModel,
        active: Bool,
        onForumAdded: @escaping (Forum) -> Void = { _ in }
    ) {
        self.app = app
        router = app.router
        podcast = app.podcast
        aiConsent = app.aiConsent
        voice = app.voice
        self.active = active
        self.onForumAdded = onForumAdded
    }

    private func binding(fullScreen: Bool) -> Binding<RootPresentation?> {
        Binding(
            get: {
                guard active, !representing, let current = app.rootPresentation, current.isFullScreen == fullScreen else { return nil }
                #if DEBUG
                if fullScreen, AIDrawerDebug.holdsCoverBack() { return nil }
                #endif
                return current
            },
            set: { newValue in
                guard newValue == nil, active, !representing, let current = app.rootPresentation,
                      current.isFullScreen == fullScreen else { return }
                app.dismissRootPresentation(current)
            }
        )
    }

    /// A root sheet is on screen but nothing wanted is a sheet: it is leaving.
    private var sheetIsLeaving: Bool {
        guard active, router.sheetOnScreen != nil else { return false }
        return app.rootPresentation?.isFullScreen ?? true
    }

    /// The first-run cover appears without sliding up (nothing is under it to slide over).
    @State private var firstCoverShown = false

    func body(content: Content) -> some View {
        content
            .task(id: active ? app.rootPresentation?.id : nil) { await representUnlessShown(app.rootPresentation?.id) }
            .transaction { transaction in
                if !firstCoverShown, app.rootPresentation?.id == RootPresentation.firstRunCoverID {
                    transaction.disablesAnimations = true
                }
            }
            .sheet(item: binding(fullScreen: false), onDismiss: { app.rootSheetDismissed() }) { presentation in
                view(for: presentation)
                    .tint(DCTheme.goldInk)
                    .onAppear { appeared = presentation.id }
                    .onDisappear { if appeared == presentation.id { appeared = nil } }
                    .modifier(RootAlertModifier(app: app, active: active, presentation: presentation))
                    .onAppear { router.sheetOnScreen = presentation.id; router.sheetDismissalCancelled() }
            }
            .fullScreenCover(item: binding(fullScreen: true)) { presentation in
                RootCoverContent(app: app, shown: presentation) { view(for: $0) }
                    .tint(DCTheme.goldInk)
                    .onAppear {
                        firstCoverShown = true
                        appeared = presentation.id
                    }
                    .onDisappear { if appeared == presentation.id { appeared = nil } }
                    .modifier(RootAlertModifier(app: app, active: active, presentation: presentation))
            }
            .modifier(RootAlertModifier(app: app, active: active, presentation: nil))
            // The sheet is leaving (nothing is wanted in it) until it reports.
            .onChange(of: sheetIsLeaving) { _, leaving in
                if leaving { router.sheetDismissalBegan() } else { router.sheetDismissalCancelled() }
            }
    }

    /// A presentation that has not appeared a beat after it was asked for was dropped: asked for again. The AI
    /// consent page is one of them, and a run waits on it.
    private func representUnlessShown(_ id: String?) async {
        guard let id else { return }
        for _ in 0..<PresentationRouter.maximumDroppedPresentations {
            try? await Task.sleep(for: PresentationRouter.appearanceDeadline)
            guard !Task.isCancelled, appeared != id else { return }
            representing = true
            #if DEBUG
            AIDrawerDebug.askedCoverAgain()
            #endif
            try? await Task.sleep(for: PresentationRouter.settleDelay)
            representing = false
            guard !Task.isCancelled else { return }
        }
    }

    // MARK: Views

    @ViewBuilder
    private func view(for presentation: RootPresentation) -> some View {
        switch presentation {
        case .onboarding:
            OnboardingFlow(app: app, initialStep: initialOnboardingStep) {
                router.onboardingReplay = .none
            }
        case .providerSetup(let role):
            ProviderSetupSheet(app: app, role: role)
        case .settings(let page):
            // Start a Voice Chat without voice set up: Settings › Voice.
            NavigationStack {
                SettingsRootView(app: app, initialPage: page)
                    .navigationTitle("Settings")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Done") {
                                app.requestedSettingsPage = nil
                                app.requestedScriptID = nil
                            }
                        }
                    }
            }
        case .expanded(let route):
            ExpandedPanel(app: app, route: route)
        case .translatePosts:
            PostsTranslationSheet(app: app)
        case .translateText(let title, let text, let target):
            TranslationSheet(
                title: title,
                sources: [TranslationSource(id: "text", text: text)],
                target: target
            )
        case .pinnedForums:
            PinnedForumsEditor(app: app)
        case .instructions:
            InstructionsSheet(app: app)
        case .exportOptions:
            ExportOptionsSheet(payload: app.currentExportPayload, options: $app.exportOptions)
        case .bookmarks:
            BookmarksView(app: app)
        case .downloads:
            DownloadsSheet(browser: app.browser).presentationDetents([.medium, .large])
        case .shareHowTo:
            ShareHowToSheet(onDone: { router.item = nil })
        case .addForum:
            AddForumSheet(app: app, onAdded: onForumAdded)
        case .scriptImport:
            ScriptImportSheet(app: app)
        case .download(let presentation):
            DownloadPresentationView(presentation: presentation) { router.item = nil }
        case .aiConsent(let provider):
            AIDataConsentPage(
                provider: provider,
                onAllow: { app.answerAIConsent(provider, allow: true) },
                onDecline: { app.answerAIConsent(provider, allow: false) }
            )
        case .voiceConsent(let provider):
            VoiceConsentPage(
                provider: provider,
                onAllow: { voice.agree(provider) },
                onDecline: { voice.declineConsent() }
            )
        case .termsGate:
            TermsGateView(app: app)
        case .reportAIOutput(let target):
            AIOutputReportSheet(target: target)
        #if DEBUG
        case .debugSettings(let page):
            NavigationStack {
                SettingsRootView(app: app, initialPage: page)
                    .navigationTitle("Settings")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        // UI tests close it (screenshots keep it bare).
                        if AssistantDebug.has("-dc-test-present") {
                            ToolbarItem(placement: .confirmationAction) {
                                Button(action: { router.item = nil }) { Text(verbatim: "Done") }
                                    .accessibilityIdentifier("debugSettingsDone")
                            }
                        }
                    }
            }
        #endif
        }
    }

    private var initialOnboardingStep: OnboardingStep {
        #if DEBUG
        if let step = OnboardingDebug.initialStep, !router.replayingOnboarding { return step }
        #endif
        return .model
    }
}

private struct RootAlertModifier: ViewModifier {
    @ObservedObject var app: AppModel
    let active: Bool
    let presentation: RootPresentation?

    private var activeAlert: RootAlert? {
        guard active, app.rootPresentation == presentation else { return nil }
        return app.rootAlert
    }

    private var alertBinding: Binding<Bool> {
        Binding(
            get: { activeAlert != nil },
            set: { if !$0, active, app.rootPresentation == presentation { app.dismissRootAlert() } }
        )
    }

    func body(content: Content) -> some View {
        let alert = activeAlert
        content.alert(
            alertTitle(alert),
            isPresented: alertBinding,
            presenting: alert
        ) { alert in
            if case .error(let error) = alert, let action = error.action {
                Button("AI models…") {
                    app.performErrorAction(action)
                }
                Button("Cancel", role: .cancel) {
                    app.dismissRootAlert()
                }
            } else if alert == .runNotices {
                Button("Turn on") {
                    Task { await app.turnOnRunNotices() }
                }
                Button(role: .cancel) {
                    app.dismissRootAlert()
                } label: {
                    Text("Not now", comment: "Declines the offer of notices when a task ends; Settings has the switch")
                }
            } else {
                Button(role: .cancel) {
                    app.dismissRootAlert()
                } label: {
                    alertButton(alert)
                }
            }
        } message: { alert in
            alertMessage(alert)
        }
    }

    private func alertTitle(_ alert: RootAlert?) -> Text {
        switch alert {
        case .runNotices: Text("Tell you when a task ends?", comment: "Title of the question that comes once, when the person is back at a run that went on without them")
        #if DEBUG
        case .keychainProbe: Text(verbatim: "Keychain sync probe")
        #endif
        default: Text("WukongMind")
        }
    }

    @ViewBuilder
    private func alertButton(_ alert: RootAlert) -> some View {
        switch alert {
        #if DEBUG
        case .keychainProbe: Text(verbatim: "OK")
        #endif
        default: Text("OK")
        }
    }

    private func alertMessage(_ alert: RootAlert) -> Text {
        switch alert {
        case .error(let error): Text(error.message)
        case .runNotices: Text("Your task was still going when you left. WukongMind can send a notification when one ends, needs you or pauses.", comment: "Message of the question Tell you when a task ends?")
        #if DEBUG
        case .keychainProbe(let result): Text(result)
        #endif
        }
    }
}

// MARK: - DEBUG launch arguments

#if DEBUG
/// - `-dc-drawer-first-run`        the first-run tips show again ("Summarize this
///                                 topic" over the bar; the sample leaves the drawer
///                                 closed) (other `-dc-` / `-ui-test-` launches, UI
///                                 tests among them, count as having seen them)
/// - `-dc-drawer-detent <detent>`  medium | large once the drawer is up
/// - `-dc-test-present <kind>`     after `-dc-test-present-after <s>` (default 6):
///                                 settings | cover | error | pending-drawer;
///                                 approval-cards: two requests at once;
///                                 act-cards: a send on the page, then a delete;
///                                 act-cards-on-voice: the same once voice listens;
///                                 drawer-on-voice: the drawer opens once voice runs
///                                 and result cards show
/// - `-dc-drawer-drop-first`       the drawer's first presentation never reports
///                                 its content (a dropped presentation)
extension AppModel {
    func applyDrawerDebugArguments() {
        let arguments = ProcessInfo.processInfo.arguments
        let keys = PresentationRouter.tipKeys
        if arguments.contains("-dc-drawer-first-run") {
            keys.forEach { UserDefaults.standard.removeObject(forKey: $0) }
        } else if arguments.contains(where: { $0.hasPrefix("-dc-") || $0.hasPrefix("-ui-test-") }) {
            keys.forEach { UserDefaults.standard.set(true, forKey: $0) }
        }
        router.reloadSummarizeTip()
        // Pictures and UI tests show the ring's tip only when they ask for it: `-dc-ring-tip`.
        if arguments.contains("-dc-ring-tip") {
            UserDefaults.standard.removeObject(forKey: PresentationRouter.ringTipKey)
        } else if arguments.contains(where: { $0.hasPrefix("-dc-") || $0.hasPrefix("-ui-test-") }) {
            UserDefaults.standard.set(true, forKey: PresentationRouter.ringTipKey)
        }
        // The same for the offer of notices about runs: `-dc-run-notices-offer`.
        if arguments.contains("-dc-run-notices-offer") {
            UserDefaults.standard.removeObject(forKey: AppModel.runNoticesOfferedKey)
            settings.agentRunNotices = false
        } else if arguments.contains(where: { $0.hasPrefix("-dc-") || $0.hasPrefix("-ui-test-") }) {
            UserDefaults.standard.set(true, forKey: AppModel.runNoticesOfferedKey)
        }
    }

    private func presentActCards() async {
        // A page that loads makes a send void.
        while browser.currentURL == nil || browser.isLoading { try? await Task.sleep(for: .milliseconds(100)) }
        let page = browser.currentURL?.absoluteString ?? ""
        let message = ConfirmationFacts(site: "forum.example.org", target: "Trip planning", text: "Trip budget: 1,200 EUR.\nWho books the train?")
        for action in ConfirmationTicket.Action.allCases {
            let answer = try? await agentConfirmations.askToAct(tool: "click", action: action, facts: message, pageURL: page, reread: { message })
            if answer == .once { presentToast(TabClosedToastState(message: "Test: went ahead")) }
        }
    }

    /// UI tests: a root presentation of each kind while the drawer is up.
    func runPresentationTestTrigger() async {
        if let value = AssistantDebug.value("-dc-drawer-detent"), let detent = DrawerDetent(rawValue: value) {
            for _ in 0..<60 where router.drawerPhase != .shown {
                try? await Task.sleep(for: .milliseconds(250))
            }
            // After the sample's second "show the assistant" (1.7 s in).
            try? await Task.sleep(for: .seconds(2))
            router.drawerDetent = detent
        }
        guard let kind = AssistantDebug.value("-dc-test-present") else { return }
        if kind == "drawer-on-voice" {
            for _ in 0..<480 where !(voice.isActive && !browseCursor.isEmpty) {
                try? await Task.sleep(for: .milliseconds(250))
            }
            try? await Task.sleep(for: .seconds(1))
            router.openDrawer(at: .medium)
            return
        }
        if kind == "act-cards-on-voice" {
            while voice.session?.state.isActive != true { try? await Task.sleep(for: .milliseconds(100)) }
            return await presentActCards()
        }
        let delay = AssistantDebug.value("-dc-test-present-after").flatMap(Double.init) ?? 6
        try? await Task.sleep(for: .seconds(delay))
        switch kind {
        case "settings": requestedSettingsPage = .voice
        case "cover": router.item = .debugSettings(nil)
        case "error": presentError("Test error")
        case "translate-posts": router.item = .translatePosts
        case "approval-cards":
            // Two requests at once: a send to another site, then a password. Not while the page loads: that makes a send void.
            while browser.currentURL == nil || browser.isLoading { try? await Task.sleep(for: .milliseconds(250)) }
            let gate = agentConfirmations, page = browser.currentURL?.absoluteString ?? ""
            async let send = gate.askCrossSite(
                tool: "http_request", receiver: "tripnotes.example", pageURL: page,
                detail: "POST https://tripnotes.example/save\n{\"note\": \"Trip budget: 1,200 EUR\"}", offersGrant: true
            )
            while gate.pending.isEmpty { await Task.yield() }
            async let step: Void = gate.askToContinue(tool: "run_js", kind: .password)
            _ = try? await (send, step)
        case "act-cards":
            await presentActCards()
        case "pending-drawer":
            // A root sheet up while the drawer is wanted; the UI test closes
            // the sheet, the drawer comes back and an error shows over it.
            router.closeDrawer()
            for _ in 0..<40 where router.drawerPhase != .closed { try? await Task.sleep(for: .milliseconds(250)) }
            requestedSettingsPage = .voice
            try? await Task.sleep(for: .seconds(1.5))
            router.openDrawer(at: .medium)
            for _ in 0..<240 where requestedSettingsPage != nil || router.drawerPhase != .shown {
                try? await Task.sleep(for: .milliseconds(250))
            }
            try? await Task.sleep(for: .seconds(1))
            presentError("Test error")
        default: break
        }
    }
}
#endif
