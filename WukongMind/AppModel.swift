import BackgroundTasks
import Combine
import Foundation
import SwiftUI
import UIKit
import UserNotifications
import WebKit

// MARK: - AppModel API for the UI (multi-forum)
//
// Forums (see ForumDirectory.swift for `Forum` / `SuggestedForum`):
// - `forums`                        every added/visited forum (published)
// - `pinnedForums`                  pinned, in the user's order
// - `recentForums`                  unpinned, most recently visited first
// - `AppModel.suggestedForums`      well-known forums offered before adding
// - `currentForum`                  forum of the current page, else the last one shown (computed from `currentSiteURL`)
// - `forum(for:)`                   directory entry for a site URL
// - `addForum(fromAddress:pin:)`    validates a URL/host via basic-info.json, adds it
// - `pin(_:)` / `unpin(_:)` / `togglePin(_:)` / `movePinned(fromOffsets:toOffset:)`
// - `removeForum(_:deleteData:)`    optionally deletes its summaries/chats/runs/watches
// - `openForum(_:)`                 loads its /latest in the browser
// - `recordVisit(siteURL:kind:name:iconURL:)` called automatically for detected forum pages
//
// Page and assistant:
// - `pageContext`                   browser page state (.loading/.notForum/.maybe/.forumHome/.topic)
// - `currentTopic`, `currentSession` topic of the page and its saved session
// - `isProviderReady(for:)`         a role's model can run (key present when required);
//                                   roles and model selection: AppModel+Models.swift
// - `agentRuns`                     saved answers (old Research runs and Agent answers),
//                                   read-only in History's `SavedAnswerView`
// - `sessions` is keyed by topic key (`host[/basePath]/t/{id}`); per-topic calls take
//   `topicKey:` (`setKept`, `deleteSession`, `setInstructions`, `isWatched`, `unwatch`,
//   `markWatchedSeen`)
//
// Onboarding / hand-off:
// - `settings.hasCompletedOnboarding`, `completeOnboarding()`
// - `handle(_ request: IncomingLinkRequest)` share-extension / deep-link hand-off (deduped by id)
// - `drainSharedInbox()`            deliver the App Group inbox (also runs on scene .active)
// - `openShared(url:action:)`       open a shared link; "summary" | "chat" | "agent" | "open"
// - `requestAssistant()`            a hand-off wants the Assistant pane (`assistantRequest`)
// - `needsProviderSetup`            the role a hand-off needs a provider for (UI resets it)
// - `handleDeepLink(_:)`            wukongmind://open?url=…&action=…
//
// Ad and tracker blocking: see AppModel+ContentBlocking.swift.
//
// Post-level browsing (AppModel+Navigation.swift): `openTopic(_:at:)`,
// `focus(_:)`, `find(_:scope:)`, `next()` / `previous()`, `read(post:)`,
// `openLink(_:)`; the current list is
// `browseCursor`, page changes for the voice layer arrive on `pageChanges`.

/// What the AI view shows: the topic, or (split layout) History in place.
/// Settings is always a sheet: inside the split panel its navigation stack
/// would be nested in the page's and lose its bar.
enum PanelRoute: String, CaseIterable {
    case topic = "Topic"
    case history = "History"
}

/// A request to open the audit log, optionally at one step of one task.
struct AuditLogRequest: Identifiable, Equatable {
    var taskID: String?
    var step: Int?
    var id: String { "\(taskID ?? "all")-\(step ?? 0)" }
}

enum AssistantMode: String, CaseIterable, Identifiable {
    case summary = "Summary"
    case browserAgent = "BrowserAgent"

    var id: String { rawValue }
}

enum AgentError: LocalizedError {
    case missingArgument(String)
    /// The argument's name and why it is wrong (model-visible, recoverable).
    case invalidArgument(String, reason: String)
    /// The site has closed its comment search; the run goes on without it.
    case commentsUnavailable
    case topicBudgetExhausted(Int)
    /// The tool asked for and the names this run offers.
    case unknownTool(String, available: [String])
    case runNotFound
    case queueFull

    /// Shown in the step list (localized).
    var errorDescription: String? {
        switch self {
        case .missingArgument(let name):
            String(localized: "Missing argument \"\(name)\".", comment: "Ask the forum step error; the placeholder is a technical argument name such as query or topic_id")
        case .invalidArgument(let name, let reason):
            String(localized: "Invalid argument \"\(name)\": \(reason)", comment: "Ask the forum step error; the first placeholder is a technical argument name, the second the reason (English)")
        case .commentsUnavailable:
            String(localized: "This site does not allow searching comments. Use search_forum and read_topic instead.", comment: "Ask the forum step error: the WordPress site closed its comment search")
        case .topicBudgetExhausted(let limit):
            String(localized: "The topic-read budget (\(limit)) is used up; answer with what you have.", comment: "Ask the forum step error; the number is the maximum topic reads per run")
        case .unknownTool(let name, let available):
            String(localized: "Unknown tool \"\(name)\". Available: \(available.joined(separator: ", "))", comment: "Ask the forum step error; placeholders are technical tool names")
        case .runNotFound:
            String(localized: "The agent run no longer exists.")
        case .queueFull:
            String(localized: "The task queue is full. Cancel or wait for an existing task.")
        }
    }

    /// Handed back to the model as the tool's observation: always English,
    /// like the rest of the prompt.
    var modelDescription: String {
        switch self {
        case .missingArgument(let name): "Missing argument \"\(name)\"."
        case .invalidArgument(let name, let reason): "Invalid argument \"\(name)\": \(reason)"
        case .commentsUnavailable:
            "COMMENTS_UNAVAILABLE: This site does not allow searching comments. Use search_forum and read_topic instead."
        case .topicBudgetExhausted(let limit):
            "The topic-read budget (\(limit)) is used up; answer with what you have."
        case .unknownTool(let name, let available):
            "Unknown tool \"\(name)\". Available: \(available.joined(separator: ", "))"
        case .runNotFound: "The agent run no longer exists."
        case .queueFull: "The task queue is full."
        }
    }
}

/// Outcome of a provider test or model load.
enum ProviderCheckResult: Equatable {
    case success
    case failure(String)
    /// The provider settings changed (or a newer check started) before it
    /// finished; the result was dropped.
    case stale
}

enum WatchCheckReason {
    case foreground
    case manual
    case background
}

/// Whether ⌘⇧T has anything to reopen; its own object so only the menu item observes it.
@MainActor
final class ReopenAvailability: ObservableObject {
    @Published var canReopen = false
}

@MainActor
final class AppModel: ObservableObject {
    /// A person's tap on a summary card, kept while the app lives (not saved): open or collapsed.
    let summaryCardChoices = SummaryCardChoices()
    /// Save as PDF from the page menu: the work, its pill and its share sheet.
    let pdfExport = PagePDFExport()
    /// Developer mode: what the voice model was sent and answered. In memory only.
    let voiceLog = VoiceDeveloperLog()
    /// Developer mode: the voice turns the user marked as wrong.
    var voiceMisses = VoiceMissStore()
    /// Edits apply at once: work that has not started yet uses them, work
    /// already running keeps the values it started with (`RunSettings`). Every
    /// change is persisted, coalesced (see `saveSettings()`).
    @Published var settings: AppSettings {
        didSet {
            settingsDidChange(from: oldValue)
        }
    }
    @Published private(set) var sessions: [String: TopicSession] {
        didSet { spotlightDataDidChange() }
    }
    @Published private(set) var activities: [WorkRecord]
    @Published private(set) var currentTopic: ForumTopic?
    /// Topics whose saved summary New conversation hid from the drawer (WUKO-134).
    /// In memory only: the saved summary stays; asking for one again shows it.
    @Published private(set) var drawerSummaryHiddenTopicKeys: Set<String> = []
    /// Per-process guard so the Terms gate assembly plays at most once per
    /// launch (the cold-start logo has `ColdStartLatch`). In memory only.
    var hasPlayedTermsLogoAssembly = false
    @Published var panelRoute: PanelRoute = .topic
    /// Shared between the inline panel and its full-screen copy so opening the
    /// assistant full screen keeps the same mode.
    @Published var assistantMode: AssistantMode = .summary
    /// Streaming summary and chat text; observed by the views that show it
    /// only, not by this model (`StreamStore`).
    let streams = StreamStore()
    /// Live 0…1 progress of running work; observed only by the views that
    /// draw a progress bar, ring or percentage (`ProgressStore`).
    let progress = ProgressStore()
    /// Unsent composer text. Not published here: it changes on every
    /// keystroke, so only the Ask box and the composers observe it.
    let drafts: ComposerDrafts
    /// Cached availability of the Apple Intelligence provider (through
    /// `aiService`, so tests can fake it). Computed once at launch and refreshed
    /// on activation, locale changes, and settings changes — never from a view body.
    @Published private(set) var appleIntelligenceStatus: AppleIntelligenceStatus
    /// Errors waiting for the root alert, oldest first: one shows at a time
    /// and a newer one never replaces it (`presentError`).
    @Published private(set) var errorQueue: [PresentedError] = []
    /// The last connection test of each provider, with the key, address and
    /// model it tested. Read through `providerTestState(for:model:)`.
    @Published var providerChecks: [AIProvider: ProviderCheck] = [:]
    /// Models each provider offers, from the last successful load.
    @Published var discoveredModels: [AIProvider: [DiscoveredModel]] = [:]
    /// Which of the Gemini models can hold a voice conversation, by model ID (Settings › Voice).
    @Published var voiceModelVerdicts: [String: VoiceModelCheck.Verdict] = [:]
    /// The saved Agent answer History shows (`SavedAnswerView`); nil shows the list.
    @Published var savedAnswerRunID: UUID?
    @Published private(set) var agentRuns: [AgentRun]
    @Published private(set) var watchedTopics: [WatchedTopic]
    /// Bumped to focus the Ask box (⌘2, ⌘3).
    @Published var askFocusRequest = 0
    @Published private(set) var notificationsAuthorized = false
    /// The user's forums (pinned and recent); see the API list above.
    @Published private(set) var forums: [Forum] {
        didSet {
            spotlightDataDidChange()
            if forums.map(\.siteURL) != oldValue.map(\.siteURL) || forums.map(\.name) != oldValue.map(\.name) {
                forumsDidChangeForShortcuts()
            }
        }
    }
    /// The forum of the current page, or the last forum shown.
    @Published private(set) var currentSiteURL: String?
    /// Where Add forum is: detecting the platform of an address, then the
    /// outcome. One detection per address at a time.
    @Published private(set) var addForumPhase = AddForumPhase.idle
    private var addForumTask: (key: AddForumRequest, task: Task<Forum, Error>)?
    /// Bumped when a hand-off (shared link, Siri, Spotlight) wants the
    /// Assistant shown (`requestAssistant()`); the root view shows it once
    /// per new value.
    @Published private(set) var assistantRequest = 0
    /// A hand-off needed this role's model, which is not ready yet.
    @Published var needsProviderSetup: ModelRole?
    /// Where this launch is in the launch rule (HomeState.swift); not
    /// published, nothing draws it.
    var launchPhase: LaunchPhase = .waiting
    /// The current list (search hits, research sources, focused posts) and
    /// the result cards' state (AppModel+Navigation.swift).
    @Published var browseCursor = BrowseCursor()
    /// The last post citation (or solved hint) jumped to: drives the
    /// selection haptic and the filled chip (AppModel+Navigation.swift).
    @Published var citationJump: CitationJump?
    /// A Settings page an outside request wants shown (Start a Voice Chat
    /// without voice set up); RootView presents it and resets it.
    @Published var requestedSettingsPage: SettingsPage?
    /// Script ID to open immediately in `ScriptManagerView` when pushed from
    /// `PageScriptsPopover`; cleared once `ScriptManagerView` consumes it.
    @Published var requestedScriptID: String?
    /// Host whose site page `ScriptManagerView` opens at once (Manage scripts in `PageScriptsPopover`); consumed like `requestedScriptID`.
    @Published var requestedScriptsSiteHost: String?
    /// Export toggles shared between AssistantPanel and RouterHost's ExportOptionsSheet.
    @Published var exportOptions = ExportOptions()

    var currentExportPayload: TopicExportPayload {
        let session = currentSession
        return TopicExportPayload(
            summary: session?.summary ?? "",
            source: session?.source ?? "",
            title: session?.title ?? currentTopic?.title ?? "",
            url: session?.url ?? currentTopic?.url,
            history: session?.history ?? [],
            summaryUpdatedAt: session?.summaryUpdatedAt,
            summaryPostCount: session?.summaryPostCount,
            totalPosts: session?.totalPosts
        )
    }

    static var loadsOnlySamplePage: Bool {
        #if DEBUG
        return loadsOnlySamplePage(arguments: ProcessInfo.processInfo.arguments)
        #else
        return false
        #endif
    }

    #if DEBUG
    var suppressesPersistence = AppModel.loadsOnlySamplePage

    static func loadsOnlySamplePage(arguments: [String]) -> Bool {
        func value(_ flag: String) -> String? {
            guard let index = arguments.firstIndex(of: flag), index + 1 < arguments.count else { return nil }
            return arguments[index + 1]
        }
        return arguments.contains("-dc-sample")
            || value("-dc-browser-agent-demo") != nil
            || value("-dc-browser-agent-live-prompt") != nil
            || arguments.contains("-dc-browser-agent-live-key")
            || arguments.contains("-dc-browser-agent-fixture-page")
            || value("-dc-browser-agent-scripts-box") != nil
            || value("-dc-scripts-sample") != nil
            || arguments.contains("-dc-scripts-sample")
            || value("-dc-m4-import-preview") != nil
            || value("-dc-bar-morph-fixture") != nil
            || value("-dc-seed-open-tabs") != nil
            || arguments.contains("-dc-store-tabs")
            || value("-dc-fixture-model") != nil
            || arguments.contains("-dc-no-provider")
            || arguments.contains(VoiceBench.argument)
    }
    #endif

    nonisolated static var suggestedSites: [SuggestedSite] {
        [
            SuggestedSite(
                name: "Wikipedia",
                siteURL: "https://en.wikipedia.org",
                description: String(localized: "Free encyclopedia you can read and summarize.", comment: "Description of a suggested starter site")
            ),
            SuggestedSite(
                name: "NPR",
                siteURL: "https://www.npr.org",
                description: String(localized: "World news, stories, and radio.", comment: "Description of a suggested starter site")
            ),
            SuggestedSite(
                name: "MDN Web Docs",
                siteURL: "https://developer.mozilla.org",
                description: String(localized: "Documentation for web technologies.", comment: "Description of a suggested starter site")
            ),
            SuggestedSite(
                name: "Project Gutenberg",
                siteURL: "https://www.gutenberg.org",
                description: String(localized: "Free eBooks and classic literature.", comment: "Description of a suggested starter site")
            )
        ]
    }

    /// Open browser tabs (`BrowserTabs.swift`); `browser`, `browserAgent`,
    /// `scriptWebController`, `agentConfirmations`, and `agentHTTPClient` reflect
    /// the currently active tab while background tabs keep their own instances.
    let tabs: BrowserTabs
    var browser: ForumBrowserModel { tabs.currentTab.browser }
    private let appBox = WeakBox<AppModel>()
    /// Root sheets, covers and alerts, and the iPhone AI drawer
    /// (PresentationRouter.swift).
    let router = PresentationRouter()
    /// The gold ring's pull under way (RingPullEdge.swift).
    let ringPull = RingPullModel()
    /// The sites visited, for Home's Sites grid (HomeSites.swift); local to the device.
    let siteVisits = SiteVisitStore()
    /// Page-visit history (HistoryStore.swift); started with the first visit, so launch does nothing for it.
    private var historyRecorder: HistoryRecorder?
    private var historyStoreInstance: HistoryStore?
    /// Saved pages (BookmarkStore.swift); created on first use: the first Home, which reads only the small snapshot.
    private var bookmarkStoreInstance: BookmarkStore?
    /// Home's newest bookmarks; refreshed after every add and delete.
    private(set) lazy var homeBookmarks = HomeBookmarks(store: bookmarkStore()) { [weak self] in
        self?.spotlight.bookmarks?.update(.change)
    }
    /// The last queued write to the AI item index; each one waits for the one before it, so they land in save order.
    private var historyIndexTail: Task<Void, Never>?
    private var lastHistoryRetentionPass: Date?
    /// Bumped after a Clear or retention pass, so an open History reads its list again.
    @Published private(set) var historyClears = 0
    /// First-run step 3 over the browser (OnboardingTry.swift); nil when it is not running.
    @Published var firstRun: FirstRunStage?
    /// iCloud (CloudKit) sync (see CloudSyncController.swift).
    let cloudSync: CloudSyncController

    let store: PersistentStore

    func measureStateStorageStats() async -> StateStorageStats {
        let snapshotSessions = Array(sessions.values)
        let fileURL = store.stateFileURL
        return await Task.detached(priority: .utility) {
            StateStorageStats.measure(sessions: snapshotSessions, stateFileURL: fileURL)
        }.value
    }
    /// Requests waiting for an answer on the AI data consent page (`AIDataConsent.swift`).
    let aiConsent = AIConsentGate()
    let forumService: ForumService
    /// Every platform this build reads; tests inject their own.
    let sites: SiteRegistry
    let aiService: AIService
    let notifier: WatchNotifier
    private(set) lazy var runNotices = RunNotices(notifier: notifier)
    /// Settings › Data & privacy (AppLock.swift).
    let appLock: AppLock
    /// The question whether to tell when a run ends is up (`RootAlert.runNotices`).
    @Published var offersRunNotices = false
    /// A run was going when the app went to the background.
    var leftDuringRun = false
    private var localeChangeCancellable: AnyCancellable?
    private let limiter = TaskLimiter(limit: 2)
    /// The task of each job launched (waiting for a worker or running). The
    /// token tells a job that was paused and launched again from the old
    /// task still unwinding.
    private var runningTasks: [UUID: (token: UUID, task: Task<Void, Never>)] = [:]
    private var recordWaiters: [UUID: [UUID: CheckedContinuation<WorkRecord?, Never>]] = [:]
    private var summaryFeeds: [UUID: SummaryProgressFeed] = [:]
    /// Extra time to finish work after the app leaves the foreground.
    private let backgroundGrace: BackgroundGracing
    /// The time asked of the system to finish writing once the app is in the background (tests inject one).
    var saveGrace: BackgroundGracing = ApplicationBackgroundGrace()
    /// Pages fetched by a read are written at most this often.
    var pageSaveDelay: Duration = .seconds(10)
    /// The grace period, while the app is in the background with work
    /// running; at its end the work pauses (`pauseActiveWork`).
    private var backgroundWork: UIBackgroundTaskIdentifier?
    private var didRestoreTasks = false
    private var lastWatchCheck: Date?
    private var watchTimer: Task<Void, Never>?
    private var openURLObserver: NSObjectProtocol?
    private var pendingShare: PendingShare?
    /// Summarize Link in a link's menu: the link, the page it was on and the tab it opens in (`continueLinkSummary`).
    var linkToSummarize: (link: URL, from: URL?, tabID: String)?
    /// A web link that arrived while the walkthrough was still up; its last
    /// step opens it instead of the suggested site.
    private var linkBeforeOnboarding: URL?
    private var handledShareIDs: Set<UUID> = []
    private let keyStore: ProviderKeyStore
    /// API keys as last written to the key store; only changed ones are rewritten.
    private var persistedAPIKeys: [AIProvider: String] = [:]
    /// Trailing save for rapid settings edits (slider drags, typing).
    private var settingsSaveTask: Task<Void, Never>?
    /// Per provider: bumped when its key or address changes, or a newer
    /// test or model load starts, so an older result is dropped.
    private var connectionTestGeneration: [AIProvider: Int] = [:]
    private var activeConnectionTestGeneration: [AIProvider: Int] = [:]
    private var activeRoleConnectionTests: [ModelRole: (provider: AIProvider, generation: Int, selection: ModelSelection)] = [:]
    private var modelDiscoveryGeneration: [AIProvider: Int] = [:]
    @Published private(set) var isCheckingWatches = false
    /// A forum the user removed while its page is still open: the page must
    /// not add it straight back as a recent forum.
    private var suppressedAutoAddSiteURL: String?
    /// Delay before coalesced settings edits are written.
    var settingsSaveDelay: Duration = .milliseconds(400)
    private static let watchInterval: TimeInterval = 30 * 60
    static let agentTopicPrefix = "agent:"
    /// Runs started from code that wait for their outcome (in memory only).
    /// When true, agent tools and watch checks call the forum through
    /// ForumService's URLSession instead of the embedded web view (tests),
    /// and send and redact no web view cookies.
    var usesDirectForumRequests = false
    /// Topic overviews (title, slug, facts) by topic key, fetched once per
    /// topic for navigation (AppModel+Navigation.swift).
    var topicOverviews: [String: ForumTopicOverview] = [:]
    /// Voice's hand-off to the Agent (`hand_off_to_agent`), targeting the active tab's session.
    private(set) lazy var agentHandOff: AgentHandOff = {
        let handOff = AgentHandOff(sessionProvider: { [unowned self] in self.browserAgent })
        handOff.secrets = { [unowned self] in self.browserAgentRuntimeConfig.redactedSecrets }
        return handOff
    }()
    /// Feeds the voice session's silent context (AppModel+Voice.swift).
    var voicePageSubscription: AnyCancellable?
    /// Starts voice sessions for the UI (Voice/VoiceController.swift).
    /// Tests put one with their own clock here.
    lazy var voice = VoiceController(app: self)
    private let injectedPodcastPlayer: PodcastPlayer?
    /// Read-aloud player and synthesis (Podcast/PodcastController.swift).
    private(set) lazy var podcast: PodcastController = {
        PodcastController(
            app: self,
            store: PodcastStore(directory: podcastDirectory),
            player: injectedPodcastPlayer
        )
    }()
    /// Per-site userscript store and automatic WKWebView injector (`ScriptStore.swift`).
    let scriptStore: ScriptStore
    /// Userscript importer and daily foreground update checker (`ScriptImport.swift`).
    let scriptImporter: ScriptImporter
    private var scriptImporterCancellable: AnyCancellable?
    private var stateDigestMonitor: AppStateDigestMonitor?
    /// Per-host learned reading tool state (`SiteToolState.swift`).
    let siteToolStateStore: SiteToolStateStore
    /// The agent's on-disk audit log and task records (`AuditLog.swift`, `TaskRecord.swift`).
    let auditLog: AuditLog
    let taskRecordStore: TaskRecordStore
    /// The notes of its researches (`Research/`).
    let researchStore: ResearchStore
    /// Per-tab conversation and page-thumbnail sidecar store (`TabConversations/`, `TabSnapshots/`).
    let tabStateStore: TabStateStore
    private var lastPersistedTabsState: SavedBrowserTabsState?
    /// Active 5-second Undo toast after closing a tab (`design-browser-bar-tabs-models.md` §2, T3).
    @Published private(set) var tabClosedToast: TabClosedToastState?
    /// The most recently closed tabs, newest first, at most `Self.recentlyClosedLimit`. Kept after
    /// a quit by `recentlyClosedStore`, emptied by `clearRecentlyClosed()` and by every clear-data path.
    var recentlyClosed: [ClosedBrowserTabSnapshot] = [] {
        didSet {
            if reopenAvailability.canReopen != canReopenClosedTab { reopenAvailability.canReopen = canReopenClosedTab }
            storeRecentlyClosed()
        }
    }
    let recentlyClosedStore: RecentlyClosedStore
    /// The conversation ids of the entries written, so each is written once.
    var recentlyClosedOnDisk: Set<UUID> = []
    var hasLoadedRecentlyClosed = false
    /// Observed by the ⌘⇧T menu item alone, so the menu is not rebuilt on every AppModel change.
    let reopenAvailability = ReopenAvailability()
    static let recentlyClosedLimit = 10
    /// The entries a person can choose to reopen (a blank Home tab is kept only for the toast's Undo).
    var reopenableClosedTabs: [ClosedBrowserTabSnapshot] { recentlyClosed.filter(\.isReopenable) }
    var recentlyClosedRows: [RecentlyClosedRow] { reopenableClosedTabs.map(recentlyClosedRow) }
    private var tabClosedToastDismissTask: Task<Void, Never>?
    /// The short toast after ⋯ › Report a problem saved a report (`AppModel+Feedback.swift`).
    @Published var feedbackToast: FeedbackToastState?
    /// Posts a VoiceOver announcement; a test replaces it to count them.
    var announce: (String) -> Void = { UIAccessibility.post(notification: .announcement, argument: $0) }
    var feedbackToastDismissTask: Task<Void, Never>?
    /// Set to open the audit log (optionally at one task and step) from the panel.
    @Published var auditLogRequest: AuditLogRequest?

    /// WebMCP page-tool bridge (`PageToolBridge.swift`) for the active tab.
    var pageToolBridge: PageToolBridge { tabs.currentTab.pageToolBridge }
    /// Live userscript applier for the active tab.
    var scriptWebController: ScriptWebController { tabs.currentTab.scriptWebController }
    /// Where the active tab's Agent confirmation cards wait for Allow or Don't allow.
    var agentConfirmations: AgentConfirmationGate { tabs.currentTab.confirmations }
    /// The HTTP client behind `http_request` and `wukong.fetch` for the active tab.
    var agentHTTPClient: AgentHTTPClient { tabs.currentTab.httpClient }
    /// Observable browser agent session (`BrowserAgent.swift`) for the active tab.
    var browserAgent: BrowserAgentSession { tabs.currentTab.agentSession }
    var agentRunSignals = AgentRunSignals()
    let pageHush = PageHush()
    /// Brings the card of a waiting request up over the page.
    private(set) lazy var approvalCards = ApprovalCardRise(
        raise: { [weak self] in self?.raiseApprovalCard() },
        lower: { [weak self] in self?.router.closeDrawer() },
        pushedDown: { [weak self] id in self?.agentConfirmations.onCardPushedDown?(id) }
    )

    private static func makeBrowserTab(
        id: String,
        conversationID: UUID,
        snapshot: UIImage?,
        tabBrowser: ForumBrowserModel,
        appBox: WeakBox<AppModel>,
        agentWorkspace: AgentWorkspace,
        scriptStore: ScriptStore,
        initialPageToolsEnabled: Bool,
        forumService: ForumService,
        aiService: AIService,
        auditLog: AuditLog,
        taskRecordStore: TaskRecordStore,
        researchStore: ResearchStore
    ) -> BrowserTab {
        tabBrowser.agentBridge.workspace = agentWorkspace
        let pageToolBridge = PageToolBridge(
            webView: tabBrowser.existingWebView,
            isEnabled: appBox.value?.settings.agentPageToolsEnabled ?? initialPageToolsEnabled
        )
        let scriptWebController = ScriptWebController(
            webView: tabBrowser.existingWebView,
            store: scriptStore,
            agentBridge: tabBrowser.agentBridge,
            pageToolBridge: pageToolBridge
        )
        tabBrowser.onWebViewAttached = { [weak scriptWebController] attachedWebView in
            scriptWebController?.attach(to: attachedWebView)
        }
        tabBrowser.onWebViewDetached = { [weak scriptWebController] in
            scriptWebController?.detachWebView()
        }
        let sessionBox = WeakBox<BrowserAgentSession>()
        let confirmations = AgentConfirmationGate()
        confirmations.onAsk = { [weak appBox, weak tabBrowser, weak sessionBox] item in
            appBox?.value?.runNeedsPerson(inTab: id)
            guard let app = appBox?.value, let tabBrowser, app.browser === tabBrowser else { return }
            if let run = sessionBox?.value?.runs.last { app.agentRunSignals.needsYou(runID: run.id) }
            // A card on screen reads its own question; without one, say why the run waits.
            if !(app.isAIViewShown && app.panelRoute == .topic), let words = AgentRingState.needsYou.accessibilityValue {
                app.announce(words)
            }
            // With the drawer closed the card comes up by itself and looks after the field (`ApprovalCardDrawer`).
            if item.kind != nil, !app.router.usesDrawer || (app.isAIViewShown && app.router.drawerDetent != .card) {
                // A Your step: the field must stay usable above the drawer, so it drops to its medium detent.
                app.stepDownDrawerIfShown()
                Task { await tabBrowser.agentBridge.revealPrivateField() }
            }
            guard !app.isAIViewShown else { return }
            tabBrowser.expandChrome(deferIfTracking: true)
        }
        confirmations.onAnswer = { [weak sessionBox] tool, question, answer in
            sessionBox?.value?.recordConfirmation(tool: tool, question: question, answer: answer)
        }
        confirmations.desk = ConfirmationDesk(gate: confirmations, house: makeConfirmationHouse(appBox), timing: confirmationTiming)
        confirmations.onVoid = { [weak appBox] in
            appBox?.value?.presentToast(TabClosedToastState(message: String(
                localized: "The page changed. Nothing was sent.",
                comment: "Toast when the page changed while a card asked to send something to another site: the request is void"
            )))
        }
        confirmations.isSamePage = { [weak appBox] asked, now in
            PageContext.samePage(asked, now) || appBox?.value?.isSameTopic(asked, now) == true
        }
        confirmations.pageWatch = tabBrowser.$currentURL.dropFirst().sink { [weak confirmations] url in
            confirmations?.pageChanged(to: url)
        }
        installSelectionActions(on: tabBrowser, appBox: appBox)
        installLinkMenu(on: tabBrowser, appBox: appBox)
        tabBrowser.onPageTouch = { [weak appBox, weak tabBrowser] down in
            guard let app = appBox?.value, !down || app.browser === tabBrowser else { return }
            app.approvalCards.pageTouched(down)
        }
        let httpClient = AgentHTTPClient(
            pacer: forumService.pacer,
            scriptLimiter: scriptStore.valuesStore.requestLimiter,
            environment: AgentNetworkEnvironment(
                cookies: { [weak tabBrowser, weak appBox] in
                    guard let tabBrowser else { return [] }
                    // Direct requests send no cookies: nothing to redact, and no
                    // round trip to WebKit's network process after every tool call.
                    if await appBox?.value?.usesDirectForumRequests == true { return [] }
                    return await tabBrowser.configuredWebsiteDataStore.httpCookieStore.allCookies()
                },
                currentPageURL: { [weak tabBrowser] in
                    guard let tabBrowser else { return nil }
                    if let webViewURL = await tabBrowser.existingWebView?.url {
                        return webViewURL
                    }
                    return await tabBrowser.currentURL
                },
                confirmBeforeWrites: { [weak appBox] in
                    await appBox?.value?.settings.agentConfirmBeforeWrites ?? true
                },
                shareCookieValues: { [weak appBox] in
                    await appBox?.value?.settings.agentShareCookieValues ?? false
                },
                pacing: { [weak appBox] in
                    guard let app = await appBox?.value else { return (true, .gentle) }
                    return await (app.settings.forumRateLimitingEnabled, app.settings.forumRequestPace)
                },
                isForumHost: { [weak appBox] url in
                    await appBox?.value?.directory.forum(containing: url) != nil
                },
                onFetch: { [weak sessionBox] url, pageURL in
                    await sessionBox?.value?.recordFetch(url: url, pageURL: pageURL)
                }
            )
        )
        tabBrowser.agentBridge.fetchHandler = { [weak httpClient] url in
            guard let httpClient else { throw CancellationError() }
            return try await httpClient.scriptFetch(url)
        }
        tabBrowser.agentBridge.shareCookieValuesProvider = { [weak appBox] in
            appBox?.value?.settings.agentShareCookieValues ?? false
        }
        scriptWebController.gmBridge.httpClient = httpClient
        scriptWebController.gmBridge.auditLog = auditLog
        scriptWebController.gmBridge.aiService = GMAiService(
            cache: scriptStore.aiCache, limiter: scriptStore.aiLimiter, aiService: aiService, auditLog: auditLog,
            runtimeProvider: { [weak appBox, weak scriptStore] in
                appBox?.value?.gmAiRuntimeSnapshot() ?? .unavailable(isGlobalScriptsEnabled: scriptStore?.isGlobalEnabled ?? false)
            }
        )

        let learnedSummaries = LearnedSummaryCache()
        let agentSession = BrowserAgentSession(
            pageDriver: tabBrowser.agentBridge,
            modelClient: aiService,
            configProvider: { [weak appBox] in
                guard let app = appBox?.value else {
                    return BrowserAgentRuntimeConfig(
                        selection: nil,
                        configuration: nil,
                        maxSteps: BrowserAgentLimits.defaultMaxSteps,
                        truncationLimit: BrowserAgentLimits.defaultTruncationLimit,
                        customInstructions: "",
                        redactedSecrets: []
                    )
                }
                return app.browserAgentRuntimeConfig
            },
            registryBuilder: { [weak appBox, weak tabBrowser, weak pageToolBridge, weak scriptWebController, weak confirmations, weak httpClient, weak sessionBox] bridge, limit, secrets in
                guard let app = appBox?.value else {
                    return ToolRegistry.m1(bridge: bridge, truncationLimit: limit, redactedSecrets: secrets)
                }
                let forum = tabBrowser.flatMap { app.makeForumToolContext(for: $0) }
                var registry = ToolRegistry.m3(context: AgentToolContext(
                    bridge: bridge,
                    workspace: app.agentWorkspace,
                    scriptStore: app.scriptStore,
                    liveApplier: scriptWebController,
                    currentUserPrompt: { [weak sessionBox] in
                        sessionBox?.value?.lastUserPrompt
                    },
                    pageBaseline: { [weak sessionBox] in
                        sessionBox?.value?.pageBaseline
                    },
                    pageBaselineImage: { [weak sessionBox] in
                        sessionBox?.value?.pageBaselineImage
                    },
                    settings: AgentToolSettings(
                        truncationLimit: limit,
                        redactedSecrets: secrets,
                        supportsImageInput: app.settings.browserAgentModel?.supportsImageInput ?? false,
                        confirmBeforeWrites: app.settings.agentConfirmBeforeWrites,
                        saveScriptsWithoutAsking: app.settings.agentSaveScriptsWithoutAsking
                    ),
                    network: httpClient,
                    confirmations: confirmations,
                    scriptApprover: { [weak appBox, weak sessionBox] review in
                        guard let app = await appBox?.value else { return .declined }
                        let tool = review.isUpdate ? "script_update" : "script_save"
                        // The review sheet is a new screen, which VoiceOver reads; the wait is still felt.
                        await MainActor.run {
                            if let run = sessionBox?.value?.runs.last { app.agentRunSignals.needsYou(runID: run.id) }
                            app.runNeedsPerson(inTab: id)
                        }
                        do {
                            let decision = try await app.scriptImporter.requestAgentApproval(review: review, tabID: id)
                            let answer: String = switch decision {
                            case .approved(turnOn: true): "allowed"
                            case .approved(turnOn: false): "allowed (off)"
                            case .declined: "declined"
                            }
                            await sessionBox?.value?.recordConfirmation(tool: tool, question: review.candidate.name, answer: answer)
                            return decision
                        } catch is CancellationError {
                            await sessionBox?.value?.recordConfirmation(tool: tool, question: review.candidate.name, answer: "stopped")
                            throw CancellationError()
                        }
                    },
                    forum: forum,
                    learnedSite: forum == nil ? app.makeLearnedSiteContext(for: tabBrowser, pageToolBridge: pageToolBridge) : nil,
                    capabilities: tabBrowser.map { app.capabilityToolContext(for: $0, learnedSummaries: learnedSummaries) },
                    reader: app.readerToolContext(tabID: id),
                    pageTools: app.settings.agentPageToolsEnabled ? pageToolBridge.map {
                        PageToolContext(
                            bridge: $0,
                            scriptStore: app.scriptStore,
                            confirmBeforeWrites: { [weak appBox] in
                                await appBox?.value?.settings.agentConfirmBeforeWrites ?? true
                            }
                        )
                    } : nil,
                    siteToolStateStore: app.siteToolStateStore,
                    tabs: TabsToolContext(
                        tabs: app.tabs, sourceTabID: id,
                        prompt: { [weak sessionBox] in sessionBox?.value?.lastUserPrompt ?? "" }, confirmations: confirmations
                    ),
                    research: ResearchFeature.isOn ? sessionBox?.value?.research : nil,
                    crossSite: { [weak sessionBox] in sessionBox?.value?.crossSite },
                    readBeyondPage: { [weak sessionBox] pageURL in
                        sessionBox?.value?.crossSite?.readBeyondPage(pageURL: pageURL) ?? false
                    }
                ))
                registry.pageNote = { [weak tabBrowser] in tabBrowser?.agentBridge.takePageDialogNote() }
                registry.hasPage = { [weak tabBrowser] in tabBrowser?.currentURL != nil }
                return registry
            },
            auditLog: auditLog,
            taskRecords: taskRecordStore
        )
        sessionBox.value = agentSession
        agentSession.research = makeResearchDesk(tabID: id, app: appBox, session: sessionBox, confirmations: confirmations, httpClient: httpClient, store: researchStore)
        agentSession.authorizeProvider = { [weak appBox, weak sessionBox] provider, baseURL in
            guard let app = appBox?.value else { throw AssistantError.aiConsentRequired(provider) }
            let session = sessionBox?.value
            defer {
                if session?.awaitingConsentProvider == provider {
                    session?.setWaitingForConsent(nil)
                }
            }
            try await app.authorizeSending(
                to: provider,
                baseURL: baseURL,
                mayAsk: true,
                whileAsking: {
                    session?.setWaitingForConsent(provider)
                    if let run = session?.runs.last { app.agentRunSignals.needsYou(runID: run.id) }
                    app.runNeedsPerson(inTab: id)
                }
            )
        }
        agentSession.onAnswer = { [weak appBox, weak agentSession] answer in
            guard let app = appBox?.value else { return }
            let saved = app.saveAgentAnswer(answer) != nil
            // Notes live as long as their answer: none is in History, none stays.
            if !saved, answer.research != nil { Task { await app.researchStore.remove([answer.runID.uuidString]) } }
            agentSession?.noteAnswer(startedAt: answer.startedAt, savedToHistory: saved)
        }
        agentSession.onRunEndedWithError = { [weak appBox] taskID, _ in
            guard let app = appBox?.value, app.settings.saveFailedTasksForFeedback else { return }
            Task { await app.saveFeedbackReport(taskID: taskID, announces: false) }
        }
        agentSession.onRunEnded = { [weak appBox] run in
            appBox?.value?.voiceLog.runEnded(run)
            appBox?.value?.runEnded(run, inTab: id)
        }
        agentSession.onRunFinished = { [weak appBox, weak tabBrowser, weak sessionBox] in
            guard let app = appBox?.value, let tabBrowser, let session = sessionBox?.value,
                  app.browser === tabBrowser else { return }
            if let run = session.runs.last, let words = app.agentRunSignals.ended(run) { app.announce(words) }
            if app.isAIViewShown {
                session.markCurrentRunSeen()
            } else {
                tabBrowser.expandChrome(deferIfTracking: true)
            }
        }

        tabBrowser.onVisit = { [weak appBox] event in appBox?.value?.recordHistory(event) }
        tabBrowser.addressEditState.history = { [weak appBox] in appBox?.value?.historySuggestions() }
        tabBrowser.addressEditState.bookmarks = { [weak appBox] in appBox?.value?.bookmarkSuggestions() }
        tabBrowser.knownForumLookup = { [weak appBox] url in
            guard let forum = appBox?.value?.directory.forum(containing: url), forum.hasReader else { return nil }
            return KnownForumSite(siteURL: forum.siteURL, name: forum.name, iconURL: forum.iconURL, kind: forum.kind)
        }
        tabBrowser.onPageContextChanged = { [weak appBox, weak tabBrowser] context in
            guard let app = appBox?.value, let tabBrowser else { return }
            app.handlePageContext(context, from: tabBrowser)
        }
        tabBrowser.onNavigationFailed = { [weak appBox, weak tabBrowser] error in
            guard let app = appBox?.value, let tabBrowser, tabBrowser.onPageContextChanged != nil else { return }
            app.handleNavigationFailed(error, from: tabBrowser)
        }
        tabBrowser.onPagePositionChanged = { [weak appBox, weak tabBrowser] context in
            guard let app = appBox?.value, let tabBrowser else { return }
            app.handlePagePosition(context, from: tabBrowser)
        }
        tabBrowser.topicFactsLookup = { [weak appBox] topic in
            appBox?.value?.topicOverviews[topic.topicKey]?.facts
        }
        tabBrowser.onDownloadEvent = { [weak appBox] event in
            appBox?.value?.showDownloadToast(event)
        }
        tabBrowser.onUserScriptNavigation = { [weak appBox] url in
            appBox?.value?.openScriptImportFromBrowser(url)
        }
        if let app = appBox.value {
            tabBrowser.homeSiteURL = app.currentSiteURL
            tabBrowser.applyContentBlocking(app.effectiveContentBlockingPolicy)
            tabBrowser.linkSettings = app.linkSettings
        }

        let tab = BrowserTab(
            id: id,
            conversationID: conversationID,
            snapshot: snapshot,
            browser: tabBrowser,
            pageToolBridge: pageToolBridge,
            scriptWebController: scriptWebController,
            confirmations: confirmations,
            httpClient: httpClient,
            agentSession: agentSession,
            sessionBox: sessionBox
        )
        agentSession.onConversationChanged = { [weak appBox, weak tab] in
            guard let app = appBox?.value, let tab else { return }
            app.persistTabConversation(tab)
        }
        agentSession.onConversationReadFailed = { [weak appBox] in
            appBox?.value?.presentError(String(localized: "This tab's saved conversation couldn't be opened. Nothing was deleted.", comment: "Error when a restored tab's conversation file can't be read"))
        }
        agentSession.onWillResetConversation = { [weak appBox, weak tab] in
            guard let app = appBox?.value, let tab else { return }
            _ = app.archiveTabConversationToHistory(tab)
        }
        agentSession.onConversationReset = { [weak appBox, weak tab] in
            guard let app = appBox?.value, let tab else { return }
            app.handleTabConversationReset(tab)
        }
        agentSession.stateDigestProvider = { [weak appBox, weak tab] in
            guard let app = appBox?.value, let tab else {
                return AppStateDigest(drawer: "closed", summary: "none", run: "idle", page: "home", voice: "idle")
            }
            return app.stateDigest(for: tab)
        }
        return tab
    }
    /// Where podcast audio is cached (`Caches/Podcasts`; tests pass their own).
    let podcastDirectory: URL
    /// The browser Agent's files: `Documents/`, shown in the Files app (tests pass their own).
    let agentWorkspace: AgentWorkspace
    /// Read topics and summaries in Spotlight (AppModel+System.swift).
    let spotlight: SpotlightIndexer
    /// Siri suggestions for the topics the user reads.
    let topicActivityDonor: TopicActivityDonating
    /// The topic last offered to Siri suggestions (one donation per visit).
    var donatedTopicKey: String?
    /// Every page context change (both kinds); `pageChanges` debounces it.
    let pageUpdates = PassthroughSubject<PageContext, Never>()
    /// How long the page must settle before `pageChanges` reports it.
    var pageChangeDelay: DispatchQueue.SchedulerTimeType.Stride = .milliseconds(400)
    /// Fetch every opened topic's facts (post count, accepted answer) into
    /// the page context. Off by default (one more request per topic); the
    /// voice layer turns it on. Navigation actions fetch them either way.
    var prefetchesTopicFacts = false

    /// Loader that runs forum requests in the authenticated web view context.
    var webViewResourceLoader: (@MainActor (URL) async throws -> ForumResourceResponse)? {
        webViewResourceLoader(for: browser)
    }

    func webViewResourceLoader(
        for targetBrowser: ForumBrowserModel
    ) -> (@MainActor (URL) async throws -> ForumResourceResponse)? {
        guard !usesDirectForumRequests else { return nil }
        return { [targetBrowser] url in try await targetBrowser.fetchForumResource(url) }
    }

    init(
        store: PersistentStore = PersistentStore(),
        forumService: ForumService = ForumService(),
        sites: SiteRegistry = .standard,
        aiService: AIService = AIService(),
        browser: ForumBrowserModel? = nil,
        websiteDataStore: WKWebsiteDataStore? = nil,
        notifier: WatchNotifier = .shared,
        cloudSync: CloudSyncController? = nil,
        podcastDirectory: URL? = nil,
        podcastPlayer: PodcastPlayer? = nil,
        workspaceDirectory: URL? = nil,
        spotlightIndex: SpotlightIndexing? = nil,
        topicActivityDonor: TopicActivityDonating? = nil,
        backgroundGrace: BackgroundGracing? = nil,
        scriptStore: ScriptStore? = nil,
        siteToolStateStore: SiteToolStateStore? = nil,
        appLock: AppLock? = nil
    ) {
        self.appLock = appLock ?? (Self.isRunningTests ? .off() : .shared)
        self.store = store
        drafts = ComposerDrafts(
            file: Self.loadsOnlySamplePage && store.usesDefaultLocation ? nil : store.directoryURL.appendingPathComponent("unsent-text.txt"),
            writeQueue: store.writeQueue
        )
        let workspaceRoot = workspaceDirectory ?? AgentWorkspace.defaultRoot
        agentWorkspace = AgentWorkspace(root: workspaceRoot)
        let auditLog = AuditLog(directory: store.directoryURL.appendingPathComponent("AuditLog", isDirectory: true))
        let taskRecordStore = TaskRecordStore(
            directory: store.directoryURL.appendingPathComponent("Tasks", isDirectory: true),
            resultsRoot: workspaceRoot.appendingPathComponent(AgentWorkspace.resultsFolder, isDirectory: true),
            cookieSource: WebKitTaskCookieSource()
        )
        let tabStateStore = TabStateStore(baseDirectory: store.directoryURL)
        self.auditLog = auditLog
        self.taskRecordStore = taskRecordStore
        let researchStore = ResearchStore(directory: store.directoryURL.appendingPathComponent("Research", isDirectory: true))
        self.researchStore = researchStore
        self.tabStateStore = tabStateStore
        self.recentlyClosedStore = RecentlyClosedStore(baseDirectory: store.directoryURL)
        // Retention runs at launch: the oldest audit days and task records go.
        DispatchQueue.global(qos: .utility).async { auditLog.prune() }
        Task.detached(priority: .utility) {
            await taskRecordStore.prune()
            await researchStore.prune()
        }
        self.backgroundGrace = backgroundGrace ?? ApplicationBackgroundGrace()
        spotlight = Self.makeSpotlightIndexer(index: spotlightIndex, store: store)
        self.topicActivityDonor = topicActivityDonor ?? Self.makeTopicActivityDonor(store: store)
        self.podcastDirectory = podcastDirectory ?? PodcastStore.defaultDirectory
        self.injectedPodcastPlayer = podcastPlayer
        self.keyStore = store.keys
        self.cloudSync = cloudSync ?? CloudSyncController.makeDefault(for: store)
        self.forumService = forumService
        self.sites = sites
        self.aiService = aiService
        self.appleIntelligenceStatus = aiService.appleIntelligence.currentStatus()
        self.notifier = notifier

        let snapshot = store.load()
        forums = snapshot.forums
        let loadedRuns = snapshot.agentRuns.sorted { $0.createdAt > $1.createdAt }
        agentRuns = loadedRuns
        watchedTopics = snapshot.watchedTopics
        var loadedSettings = snapshot.settings
        var loadedKeys: [AIProvider: String] = [:]
        for provider in AIProvider.allCases {
            var configuration = loadedSettings.configuration(for: provider)
            configuration.apiKey = store.keys.value(for: provider)
            loadedKeys[provider] = configuration.apiKey
            loadedSettings.setConfiguration(configuration, for: provider)
        }
        #if DEBUG
        if AssistantDebug.value("-dc-browser-agent-scripts-box") != nil {
            loadedSettings.browserScriptsEnabled = true
        }
        #endif
        settings = loadedSettings
        persistedAPIKeys = loadedKeys

        let resolvedScriptStore: ScriptStore
        if let scriptStore {
            scriptStore.isGlobalEnabled = loadedSettings.browserScriptsEnabled
            resolvedScriptStore = scriptStore
        } else {
            let scriptsDirectory: URL
            #if DEBUG
            if Self.loadsOnlySamplePage && store.usesDefaultLocation {
                if let rawBox = AssistantDebug.value("-dc-browser-agent-scripts-box"), !rawBox.isEmpty {
                    let sanitizedBox = String(rawBox.filter { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" })
                    let tempRoot = FileManager.default.temporaryDirectory
                    let boxDir = tempRoot.appendingPathComponent(
                        "wukong-scripts-box-\(sanitizedBox.isEmpty ? "default" : sanitizedBox)",
                        isDirectory: true
                    )
                    if AssistantDebug.has("-dc-browser-agent-reset-scripts-box") {
                        try? FileManager.default.removeItem(at: boxDir)
                        if let siblings = try? FileManager.default.contentsOfDirectory(
                            at: tempRoot,
                            includingPropertiesForKeys: [.contentModificationDateKey],
                            options: [.skipsHiddenFiles]
                        ) {
                            let cutoff = Date().addingTimeInterval(-3600)
                            for url in siblings where url.lastPathComponent.hasPrefix("wukong-scripts-box-") && url != boxDir {
                                let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
                                if let modified, modified < cutoff {
                                    try? FileManager.default.removeItem(at: url)
                                }
                            }
                        }
                    }
                    scriptsDirectory = boxDir
                } else if let customPath = AssistantDebug.value("-dc-browser-agent-scripts-dir"), !customPath.isEmpty {
                    scriptsDirectory = URL(fileURLWithPath: customPath, isDirectory: true)
                } else {
                    scriptsDirectory = FileManager.default.temporaryDirectory
                        .appendingPathComponent("wukong-debug-scripts-\(UUID().uuidString)", isDirectory: true)
                }
            } else {
                scriptsDirectory = store.directoryURL.appendingPathComponent("Scripts", isDirectory: true)
            }
            #else
            scriptsDirectory = store.directoryURL.appendingPathComponent("Scripts", isDirectory: true)
            #endif
            resolvedScriptStore = ScriptStore(
                directoryURL: scriptsDirectory,
                isGlobalEnabled: loadedSettings.browserScriptsEnabled,
                loading: .inBackground
            )
        }
        self.scriptStore = resolvedScriptStore
        resolvedScriptStore.versionRetention = .current()
        if let siteToolStateStore {
            self.siteToolStateStore = siteToolStateStore
        } else {
            #if DEBUG
            let siteToolsDir = (Self.loadsOnlySamplePage && store.usesDefaultLocation)
                ? FileManager.default.temporaryDirectory.appendingPathComponent("wukong-debug-sitetools-\(UUID().uuidString)", isDirectory: true)
                : store.directoryURL.appendingPathComponent("SiteTools", isDirectory: true)
            #else
            let siteToolsDir = store.directoryURL.appendingPathComponent("SiteTools", isDirectory: true)
            #endif
            self.siteToolStateStore = SiteToolStateStore(directoryURL: siteToolsDir)
        }
        let box = self.appBox
        let resolvedImporter = ScriptImporter(
            scriptStore: resolvedScriptStore,
            stateDirectoryURL: resolvedScriptStore.directoryURL.deletingLastPathComponent(),
            httpClientProvider: {
                box.value?.agentHTTPClient ?? AgentHTTPClient()
            }
        )
        self.scriptImporter = resolvedImporter
        let workspace = self.agentWorkspace
        let initialPageToolsEnabled = loadedSettings.agentPageToolsEnabled
        let allowsTabRestore = browser == nil && !Self.loadsOnlySamplePage
        let restoredTabsState = allowsTabRestore ? snapshot.browserTabs : nil
        let restoredTabsFromSnapshot = (restoredTabsState?.tabs.isEmpty == false)
        self.tabs = BrowserTabs(
            initialBrowser: browser,
            restoredState: restoredTabsState,
            loadRestoredConversation: { conversationID in
                try tabStateStore.loadConversation(id: conversationID)
            },
            loadRestoredSnapshot: { tabID in
                tabStateStore.loadSnapshot(tabID: tabID)
            },
            sites: sites,
            websiteDataStore: websiteDataStore
        ) { tabID, conversationID, tabSnapshot, tabBrowser in
            Self.makeBrowserTab(
                id: tabID,
                conversationID: conversationID,
                snapshot: tabSnapshot,
                tabBrowser: tabBrowser,
                appBox: box,
                agentWorkspace: workspace,
                scriptStore: resolvedScriptStore,
                initialPageToolsEnabled: initialPageToolsEnabled,
                forumService: forumService,
                aiService: aiService,
                auditLog: auditLog,
                taskRecordStore: taskRecordStore,
                researchStore: researchStore
            )
        }

        let now = Date()
        sessions = Dictionary(
            snapshot.sessions.map { ($0.topicKey, $0) },
            uniquingKeysWith: { first, second in first.updatedAt >= second.updatedAt ? first : second }
        )
        activities = snapshot.activities
            .map {
                guard !$0.status.isTerminal else { return $0 }
                var interrupted = $0
                // The old Research loop is gone: an interrupted run's record
                // never runs again.
                if interrupted.type == .agent {
                    interrupted.status = .cancelled
                    interrupted.statusText = String(localized: "Cancelled", comment: "Status of AI work the user cancelled")
                    interrupted.completedAt = now
                } else {
                    interrupted.status = .queued
                    interrupted.statusText = String(localized: "Restoring interrupted work…", comment: "Status of AI work that was interrupted when the app quit and is starting again")
                }
                return interrupted
            }
            .sorted { $0.createdAt > $1.createdAt }

        // An old Research run that never finished is closed out instead of
        // spinning: the loop that ran it is gone.
        agentRuns = agentRuns.map { run in
            guard !run.isFinished else { return run }
            var updated = run
            if !updated.initialAnswer.isEmpty {
                updated.result = .completed
                updated.completedAt = updated.completedAt ?? now
            } else {
                updated.result = .cancelled
                updated.error = String(localized: "Interrupted before the run could finish.", comment: "Ask the forum: a research run stopped when the app quit")
                updated.completedAt = now
            }
            return updated
        }

        self.appBox.value = self
        self.tabs.onActiveTabChanged = { [weak self] newTab, oldTab in
            self?.handleActiveTabChanged(to: newTab, from: oldTab)
        }
        self.tabs.onTabsMutated = { [weak self] in
            self?.saveSettings()
        }
        self.tabs.onRunningTabsChanged = { [weak self] in
            self?.endBackgroundWorkIfIdle()
        }
        self.tabs.onTabClosed = { [weak self] closedTab in
            self?.handleTabClosed(closedTab)
        }
        self.tabs.onTabSnapshotUpdated = { [weak self] updatedTab in
            self?.persistTabSnapshot(updatedTab)
        }
        self.scriptStore.onGlobalEnabledChanged = { [weak self] isEnabled in
            guard let self, self.settings.browserScriptsEnabled != isEnabled else { return }
            self.settings.browserScriptsEnabled = isEnabled
        }
        self.scriptStore.onStoreChanged = { [weak self] in
            self?.scriptImporter.pruneDeletedScripts()
            self?.objectWillChange.send()
        }
        self.scriptStore.onSyncedScriptsChanged = { [weak self] in
            guard let self else { return }
            #if DEBUG
            if self.suppressesPersistence { return }
            #endif
            self.cloudSync.localDataDidChange()
        }
        self.scriptStore.libraryHTTPClientProvider = { [weak resolvedImporter] in
            resolvedImporter?.httpClientProvider()
        }
        self.scriptImporterCancellable = resolvedImporter.objectWillChange.sink { [weak self] _ in
            self?.objectWillChange.send()
        }
        self.stateDigestMonitor = AppStateDigestMonitor(app: self)
        // Start on the most recently visited forum (or the first pinned one);
        // with none, the browser stays empty and the UI shows the Forums home.
        currentSiteURL = Self.startForum(in: forums)?.siteURL
        // Ad/tracker blocking starts before the first page load.
        configureContentBlocking()
        for tab in self.tabs.tabs {
            tab.browser.homeSiteURL = currentSiteURL
            tab.browser.linkSettings = linkSettings
            if restoredTabsFromSnapshot {
                tab.browser.refreshPageContext()
            }
        }
        if restoredTabsFromSnapshot {
            // Only the front tab's conversation is read now; the others on first use.
            self.tabs.currentTab.agentSession.loadConversationIfNeeded()
            // Prune any sidecar files not referenced by the restored tabs.
            pruneOrphanTabState()
        }
        loadRecentlyClosedAfterLaunch()
        self.lastPersistedTabsState = self.tabs.exportState()
        // (DEBUG samples load only their own page: a restored forum's load
        // failing late would replace it with the Forums home.)
        if !restoredTabsFromSnapshot,
           self.browser.existingWebView?.url == nil,
           !Self.loadsOnlySamplePage,
           !Self.isRunningTests {
            self.loadHome()
        }
        openURLObserver = NotificationCenter.default.addObserver(
            forName: WatchNotifier.openURLNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let url = notification.object as? URL else { return }
            Task { @MainActor [weak self] in
                self?.openFromOutside {
                    $0.browser.load(url)
                    $0.panelRoute = .topic
                }
            }
        }
        WatchBackgroundRefresh.perform = { [weak self] in
            await self?.checkWatchedTopics(reason: .background)
            // On disk before the system suspends the app again.
            await self?.flushPendingSaves()
        }
        switch store.loadFailure {
        case .undecodable(let copy?):
            presentError(String(localized: "Your saved data couldn't be opened, so the app started empty. A copy was kept as \(copy).", comment: "Error at launch; the placeholder is a file name"))
        case .unreadable:
            presentError(String(localized: "Your saved data couldn't be read. Nothing was deleted. Changes made now are not saved and will be replaced by your saved data once it can be read.", comment: "Error at launch"))
        case .undecodable(nil):
            presentError(String(localized: "Your saved data couldn't be opened or copied. Nothing was deleted. Changes made now are not saved.", comment: "Error at launch"))
        case nil:
            break
        }
        // Prune old read-aloud audio and any legacy podcast folders.
        podcast.reconcile()
        localeChangeCancellable = NotificationCenter.default.publisher(for: NSLocale.currentLocaleDidChangeNotification)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                self?.refreshAppleIntelligenceStatus()
            }
        Task { [weak self] in
            guard let notifier = self?.notifier else { return }
            let authorized = await notifier.isAuthorized()
            if let self, self.notificationsAuthorized != authorized {
                self.notificationsAuthorized = authorized
            }
        }

        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains(where: { $0.hasPrefix("-ui-test-") }) {
            // UI-test seeds start past the walkthrough.
            settings.hasCompletedOnboarding = true
        }
        if AssistantDebug.isActive {
            seedAssistantSample()
        } else if ProcessInfo.processInfo.arguments.contains("-ui-test-manage-swipe") {
            seedUITestManageSession()
        } else if ProcessInfo.processInfo.arguments.contains("-ui-test-sample-session") {
            seedUITestSession()
        }
        applyBrowserAgentDebugArguments()
        applyBarMorphDebugArguments()
        seedScriptsSampleIfNeeded()
        seedM4ImportPreviewIfNeeded()
        // Sample only: never mix real device siteVisits from UserDefaults into `-dc-sample` Home grids.
        if AssistantDebug.isActive {
            siteVisits.hidesVisits = true
        }
        // `-dc-no-forums`: the sample as a new user sees Home (never saved).
        if AssistantDebug.isActive, AssistantDebug.has("-dc-no-forums") {
            directory = ForumDirectory(forums: [])
            currentSiteURL = nil
            self.browser.homeSiteURL = nil
        }
        applyStateDebugScript()
        if VoiceDebug.isFake {
            settings.voiceEnabled = true
            if AssistantDebug.has("-dc-ask-voice-consent") {
                settings.voiceConsent = [:]
            } else {
                settings.voiceConsent[VoiceConsent.key(.aiStudio)] = Date()
            }
        }
        #endif
        // Launch: what grew while the app ran last (and data from before
        // sessions were pruned at all) goes before anything reads it.
        pruneSessions(archiving: false)
        self.scriptStore.onLoaded = { [weak self] in
            guard let self else { return }
            self.cloudSync.noteScriptsLoaded(self.scriptStore.scripts.map(\.id))
            if !Self.loadsOnlySamplePage {
                self.scriptStore.retryUnresolvedSyncedLibraries()
            }
        }
        self.cloudSync.attach(self)
        // The consent backstop before every third-party AI request.
        aiService.consentCheck = { [weak self] provider, configuration in
            guard let self else { throw AssistantError.aiConsentRequired(provider) }
            try self.settings.requireAIConsent(for: provider, baseURL: configuration.baseURL)
        }
        if !Self.loadsOnlySamplePage {
            // A store opened in the background is empty here; `onLoaded` retries when its scan lands.
            self.scriptStore.retryUnresolvedSyncedLibraries()
        }
        // Launch: bring Spotlight up to date (only the difference, or
        // everything once after a new index version).
        spotlightDataDidChange()
        startBookmarkSpotlight(directory: store.directoryURL)
    }

    var currentSession: TopicSession? {
        guard let topicKey = currentTopic?.topicKey else { return nil }
        return sessions[topicKey]
    }

    /// Re-probes Apple Intelligence availability off the render path and publishes
    /// only when the status actually changed.
    func refreshAppleIntelligenceStatus() {
        let next = aiService.appleIntelligence.refreshStatus()
        if appleIntelligenceStatus != next {
            appleIntelligenceStatus = next
        }
    }

    /// The assistant role's provider settings and model.
    var selectedConfiguration: ProviderConfiguration {
        settings.configuration(for: .assistant)
    }

    func restorePendingTasksIfNeeded() {
        guard !didRestoreTasks else { return }
        didRestoreTasks = true
        for record in activities where record.status == .queued {
            launch(recordID: record.id)
        }
    }

    /// `wukongmind://open?url=…&action=open|summary|chat|agent`, or an
    /// http(s) link the system hands over (the app declares both schemes): the
    /// page opens and nothing else starts.
    ///
    /// Any app or web page can open such a link, so a link only starts AI
    /// work (which spends the user's credits) when the share extension queued
    /// the same request in the App Group inbox. Otherwise it opens the page
    /// and the Assistant in the requested mode, and the user starts it.
    func handleDeepLink(_ deepLink: URL) {
        // Waits as a whole, so a shared page stays in the inbox if the app is closed while locked.
        openFromOutside { $0.handleDeepLinkNow(deepLink) }
    }

    private func handleDeepLinkNow(_ deepLink: URL) {
        guard let request = IncomingLink.request(for: deepLink) else { return }
        guard !handledShareIDs.contains(request.id) else { return }
        // The share extension also queued this request in the inbox.
        let fromShareExtension = SharedInbox.remove(id: request.id)
        handle(request, autoRun: fromShareExtension)
    }

    /// Hand-off from the share extension or a deep link. A request is handled
    /// once even when it arrives both ways (inbox and URL). `autoRun: false`
    /// opens the page and Assistant without starting a summary or pull; before
    /// onboarding is done (`acceptsSystemWork`), AI work never starts
    /// automatically either.
    func handle(_ request: IncomingLinkRequest, autoRun: Bool = true) {
        openFromOutside { $0.handleNow(request, autoRun: autoRun) }
    }

    private func handleNow(_ request: IncomingLinkRequest, autoRun: Bool) {
        guard handledShareIDs.insert(request.id).inserted else { return }
        if request.action == .open, !settings.hasCompletedOnboarding {
            linkBeforeOnboarding = request.url
        }
        openShared(url: request.url, action: request.action.rawValue, autoRun: autoRun && acceptsSystemWork)
    }

    /// The walkthrough's last step: opens the link that arrived during it.
    /// False when there was none.
    func openLinkReceivedBeforeOnboarding() -> Bool {
        guard let url = linkBeforeOnboarding else { return false }
        linkBeforeOnboarding = nil
        browser.load(url)
        return true
    }

    /// Delivers the newest request the share extension queued in the App Group
    /// inbox (older ones are superseded) — call on launch/foreground.
    func drainSharedInbox() {
        // Left in the inbox while the app lock is shut.
        appLock.whenOpen { [weak self] in self?.drainSharedInboxNow() }
    }

    private func drainSharedInboxNow() {
        let requests = SharedInbox.drainAll().filter { !handledShareIDs.contains($0.id) }
        if let latest = requests.last { handle(latest) }
    }

    /// The error the root alert shows.
    var presentedError: String? { errorQueue.first?.message }
    var presentedErrorAction: ErrorAction? { errorQueue.first?.action }

    /// Queues an error for the root alert; a message already waiting is not
    /// queued twice. For what the user just did: work the app started by
    /// itself reports in Activity instead.
    func presentError(_ message: String, action: ErrorAction? = nil) {
        if let index = errorQueue.firstIndex(where: { $0.message == message }) {
            if errorQueue[index].action == nil, let action {
                errorQueue[index].action = action
            }
            return
        }
        errorQueue.append(PresentedError(message: message, action: action))
    }

    /// Runs the root error alert's follow-up action after dismissing the alert.
    func performErrorAction(_ action: ErrorAction, after delay: Duration? = nil) {
        let wait = delay ?? PresentationRouter.settleDelay
        dismissPresentedError()
        if router.item != nil { router.item = nil }
        Task { @MainActor [weak self] in
            if wait > .zero {
                try? await Task.sleep(for: wait)
            }
            guard let self else { return }
            switch action {
            case .openAIModels:
                self.requestedSettingsPage = .provider
            }
        }
    }

    /// The root alert's OK: the next error (if any) shows.
    func dismissPresentedError() {
        guard !errorQueue.isEmpty else { return }
        errorQueue.removeFirst()
    }

    /// Asks the root view to show the Assistant (once per call).
    func requestAssistant() {
        assistantRequest &+= 1
    }

    /// Opens the page browser agent on any loaded web page (whether a recognized
    /// forum or a general website).
    func openBrowserAgent() {
        browser.hideForumsHome()
        assistantMode = .browserAgent
        panelRoute = .topic
        requestAssistant()
        if !isProviderReady(for: .browserAgent) {
            needsProviderSetup = .browserAgent
        }
    }

    /// Display name of the model used for userscript capabilities (`GM_ai`).
    var scriptsModelDisplayName: String {
        roleModelDisplayName(for: .scripts)
    }

    /// Opens the userscript import review sheet when a `.user.js` navigation is intercepted.
    /// Ignores background or follow-up `.user.js` navigations while an import sheet is already active
    /// so a page behind the sheet can never swap what the person is reviewing.
    func openScriptImportFromBrowser(_ url: URL) {
        guard scriptImporter.activeSessionID == nil, scriptImporter.phase == nil else { return }
        // With Settings up (any page, however opened) the review opens inside it; otherwise any sheet goes first.
        if requestedSettingsPage == nil, router.item != .expanded(.settings) { router.item = nil }
        scriptImporter.openImport(from: url)
    }

    /// Dismisses the import review sheet, opens the Browser Agent, and sends the
    /// third-party script wrapped as untrusted web content for a read-only review.
    func askAgentToReviewImportedScript(_ review: ScriptImportReview) {
        scriptImporter.dismissImport()
        requestedSettingsPage = nil
        requestedScriptID = nil
        openBrowserAgent()
        guard isProviderReady(for: .browserAgent) else { return }
        let attached = Self.makeScriptReviewAttachedBlock(
            review: review,
            redactedSecrets: browserAgentRuntimeConfig.redactedSecrets
        )
        browserAgent.send(
            String(localized: "Review this script before I turn it on", comment: "User prompt sent to the Browser Agent when tapping Ask the Agent to review it in the script import sheet"),
            context: nil,
            attachedBlock: attached
        )
    }

    static func makeScriptReviewAttachedBlock(
        review: ScriptImportReview,
        redactedSecrets: [String]
    ) -> String {
        let untrustedPayload = """
        Install URL: \(review.installURL)
        Source host: \(review.finalHost)

        \(review.rawSource)
        """
        let wrapped = UntrustedWebContent.wrap(
            untrustedPayload,
            toolName: "userscript_import_review",
            secrets: redactedSecrets
        )
        return """
        The person is reviewing a third-party userscript before deciding whether to install or update it.
        Do NOT call script_save, script_delete, navigate, or any page-modifying tool. Explain in plain words what the script does, which sites and hosts it reaches, and any privacy or security risks.

        \(wrapped)
        """
    }

    /// Live configuration snapshot read by `browserAgent` when starting a turn.
    var browserAgentRuntimeConfig: BrowserAgentRuntimeConfig {
        let selection = settings.browserAgentModel
        let configuration: ProviderConfiguration? = selection.map { sel in
            var config = settings.configuration(for: sel.provider)
            config.model = sel.model
            return config
        }
        let secrets = AIProvider.allCases
            .map { settings.configuration(for: $0).apiKey }
            .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        return BrowserAgentRuntimeConfig(
            selection: selection,
            configuration: configuration,
            maxSteps: settings.browserAgentMaxSteps,
            truncationLimit: settings.browserAgentTruncationLimit,
            customInstructions: settings.systemPrompt,
            redactedSecrets: secrets,
            allScripts: scriptStore.allScripts()
        )
    }

    /// Opens a shared link. Once the page is detected as that topic (or, for
    /// "agent", any page of a Discourse forum), switches to the Assistant and
    /// starts the summary / focuses chat / prepares the agent for that forum.
    /// Without a configured provider it sets `needsProviderSetup` instead of
    /// starting AI work.
    func openShared(url: URL, action: String, autoRun: Bool = true) {
        guard ForumBrowserModel.isBrowsableURL(url) else { return }
        let kind = PendingShare.Action(rawValue: action.lowercased()) ?? .open
        linkToSummarize = nil
        pendingShare = kind == .open
            ? nil
            : PendingShare(
                url: url,
                action: kind,
                topicID: sites.looseTopicID(in: url),
                autoRun: autoRun
            )
        panelRoute = .topic
        browser.load(url)
    }

    /// The browser's current page as the assistant sees it, with the reading
    /// position (posts on screen, highlights). The browser is the only
    /// store: scrolling republishes `ForumBrowserModel`, not this model, which
    /// announces only new pages and routes (`handlePageContext`).
    var pageContext: PageContext {
        #if DEBUG
        if let seededPageContext { return seededPageContext }
        #endif
        return browser.pageContext
    }

    #if DEBUG
    /// Screenshot and UI-test seeds: the page context they show until the
    /// browser reports a scroll position.
    private(set) var seededPageContext: PageContext?
    #endif

    private func pruneOrphanTabState() {
        #if DEBUG
        if suppressesPersistence { return }
        #endif
        tabStateStore.pruneOrphans(
            keepingTabIDs: Set(tabs.tabs.map(\.id)),
            keepingConversationIDs: Set(tabs.tabs.map(\.conversationID))
        )
    }

    private func persistTabConversation(_ tab: BrowserTab) {
        #if DEBUG
        if suppressesPersistence { return }
        #endif
        // An unread session is empty, and saving empty deletes the file.
        guard tab.agentSession.isConversationRead else { return }
        tabStateStore.saveConversation(tab.agentSession.exportConversation(), id: tab.conversationID)
    }

    private func persistTabSnapshot(_ tab: BrowserTab) {
        #if DEBUG
        if suppressesPersistence { return }
        #endif
        // A new tab reuses a saved tab's id: its thumbnail stays.
        if store.refusesSaves { return }
        tabStateStore.saveSnapshot(tab.snapshot, tabID: tab.id)
    }

    private func handleTabClosed(_ tab: BrowserTab) {
        #if DEBUG
        if suppressesPersistence { return }
        #endif
        if store.refusesSaves { return }
        tabStateStore.removeSnapshot(tabID: tab.id)
        tabStateStore.removeConversation(id: tab.conversationID)
    }

    private func handleTabConversationReset(_ tab: BrowserTab) {
        let oldID = tab.assignNewConversationID()
        #if DEBUG
        if suppressesPersistence { return }
        #endif
        tabStateStore.removeConversation(id: oldID)
        saveSettings()
    }

    // MARK: - Tab Overview & Close-With-Undo (T3)

    func presentTabOverview(reduceMotion: Bool? = nil) {
        let resolvedReduceMotion = reduceMotion ?? UIAccessibility.isReduceMotionEnabled
        browser.setEditingAddress(false)
        let activeTab = tabs.currentTab
        if activeTab.isWebViewLoaded {
            activeTab.browser.refreshScrollPositionFromWebView()
            let zoomEnd = Duration.seconds(DCMotion.standardDuration)
            Task { @MainActor [weak activeTab] in
                _ = await activeTab?.captureSnapshotIfAvailable(applyingAfter: zoomEnd)
            }
        }
        guard !router.isTabOverviewPresented else { return }
        router.isSearchingTabs = false
        withAnimation(DCMotion.respecting(resolvedReduceMotion, DCMotion.standard)) {
            router.isTabOverviewPresented = true
        }
    }

    func dismissTabOverview(reduceMotion: Bool? = nil) {
        let resolvedReduceMotion = reduceMotion ?? UIAccessibility.isReduceMotionEnabled
        guard router.isTabOverviewPresented else { return }
        withAnimation(DCMotion.respecting(resolvedReduceMotion, DCMotion.standard)) {
            router.isTabOverviewPresented = false
        }
    }

    func selectTabFromOverview(id: String, reduceMotion: Bool? = nil) {
        let resolvedReduceMotion = reduceMotion ?? UIAccessibility.isReduceMotionEnabled
        withAnimation(DCMotion.respecting(resolvedReduceMotion, DCMotion.standard)) {
            router.isTabOverviewPresented = false
        }
        _ = tabs.switchToTab(id: id)
        PerfProbe.mark("tab.switch")
    }

    @discardableResult
    func openNewTabFromUI(reduceMotion: Bool? = nil) -> BrowserTab? {
        let resolvedReduceMotion = reduceMotion ?? UIAccessibility.isReduceMotionEnabled
        guard let opened = tabs.openTab(inFront: true) else { return nil }
        if router.isTabOverviewPresented {
            withAnimation(DCMotion.respecting(resolvedReduceMotion, DCMotion.standard)) {
                router.isTabOverviewPresented = false
            }
        }
        return opened
    }

    func switchToTabFromUI(id: String, reduceMotion: Bool? = nil) {
        let resolvedReduceMotion = reduceMotion ?? UIAccessibility.isReduceMotionEnabled
        _ = tabs.switchToTab(id: id)
        if router.isTabOverviewPresented {
            withAnimation(DCMotion.respecting(resolvedReduceMotion, DCMotion.standard)) {
                router.isTabOverviewPresented = false
            }
        }
    }

    @discardableResult
    func switchNextTab() -> Bool {
        tabs.switchToNextTab()
    }

    @discardableResult
    func switchPreviousTab() -> Bool {
        tabs.switchToPreviousTab()
    }

    /// Closes a tab from a user action (overview button/swipe/VoiceOver, bar long-press menu, or ⌘W):
    /// stops any active Agent run first, archives the conversation to History, removes the tab,
    /// and presents a 5-second Undo toast.
    @discardableResult
    func closeTabWithUndo(
        id: String,
        toastDuration: Duration = .seconds(5)
    ) -> Bool {
        guard let (voidsSend, hadConversation) = closeTabKeepingIt(id: id) else { return false }
        let toastMessage = voidsSend
            ? String(
                localized: "Tab closed. Nothing was sent.",
                comment: "Toast after closing a tab while a card asked to send something to another site: the request is void"
            )
            : hadConversation
            ? String(
                localized: "Tab closed. Its conversation is in History.",
                comment: "Toast shown for 5 seconds after closing a tab that had an Agent conversation"
            )
            : String(
                localized: "Tab closed.",
                comment: "Toast shown for 5 seconds after closing a tab with no Agent conversation"
            )
        presentToast(
            TabClosedToastState(
                message: toastMessage,
                hadConversation: hadConversation,
                action: .init(
                    title: String(localized: "Undo", comment: "Undo button on the toast shown after closing a browser tab"),
                    run: { [weak self] in _ = self?.undoCloseTab() }
                )
            ),
            duration: toastDuration
        )
        return true
    }

    /// Closes the tab, its chat kept in History and the tab in Recently Closed, without a toast. Nil when there is no
    /// such tab. `voidsSend`: a card in it was asking to send something.
    func closeTabKeepingIt(id: String) -> (voidsSend: Bool, hadConversation: Bool)? {
        guard let closingIndex = tabs.index(of: id) else { return nil }
        let closingTab = tabs.tabs[closingIndex]
        closingTab.agentSession.loadConversationIfNeeded()
        let voidsSend = closingTab.confirmations.pending.contains { $0.isSend }
        if closingTab.agentSession.isRunning {
            closingTab.agentSession.stop()
        }
        let hadConversation = closingTab.agentSession.hasConversation
        let savedTab = closingTab.exportSavedTab()
        let savedSnapshot = closingTab.snapshot
        let savedConversation = closingTab.agentSession.exportConversation()
        let wasCurrent = tabs.isCurrent(closingTab)
        let wasOnlyTab = wasCurrent && tabs.shownTabs.count == 1
        let addedHistoryRunIDs = hadConversation ? archiveTabConversationToHistory(closingTab) : []

        guard tabs.closeTab(id: id) else { return nil }
        let replacementHomeID = wasOnlyTab ? tabs.currentTabID : nil

        let entry = ClosedBrowserTabSnapshot(
            savedTab: savedTab,
            index: closingIndex,
            wasCurrent: wasCurrent,
            snapshot: savedSnapshot,
            conversation: savedConversation,
            hadConversation: hadConversation,
            addedHistoryRunIDs: addedHistoryRunIDs,
            replacementHomeTabID: replacementHomeID
        )
        recentlyClosed.insert(entry, at: 0)
        if recentlyClosed.count > Self.recentlyClosedLimit {
            recentlyClosed.removeLast(recentlyClosed.count - Self.recentlyClosedLimit)
        }
        return (voidsSend, hadConversation)
    }

    /// How a toast waits out its duration; tests replace it to see the duration asked for.
    var toastSleep: @MainActor (Duration) async throws -> Void = { try await Task.sleep(for: $0) }

    /// Shows `toast` in the one toast slot (the newest wins, so a pending Undo it replaces is lost), announces it, and
    /// ends it after 5 seconds (8 with VoiceOver).
    func presentToast(_ toast: TabClosedToastState, duration: Duration = .seconds(5)) {
        tabClosedToastDismissTask?.cancel()
        feedbackToastDismissTask?.cancel()
        feedbackToast = nil
        tabClosedToast = toast
        announce(toast.message)

        let toastID = toast.id
        let effectiveDuration = UIAccessibility.isVoiceOverRunning && duration <= .seconds(5)
            ? Duration.seconds(8)
            : duration
        let sleep = toastSleep
        tabClosedToastDismissTask = Task { @MainActor [weak self] in
            try? await sleep(effectiveDuration)
            guard !Task.isCancelled, let self, self.tabClosedToast?.id == toastID else { return }
            self.tabClosedToast = nil
        }
    }

    /// Saves the page (the page menu's Add Bookmark) and shows what happened (design-bookmarks.md section 4.3).
    /// `title` is the page's title; empty when it has none.
    func addBookmark(url: URL, title: String, toastDuration: Duration = .seconds(5)) async {
        let result = await bookmarkStore().add(url: url, title: title)
        if result == .added { await homeBookmarks.refresh() }
        let message: String = switch result {
        case .added: String(localized: "Bookmark added.", comment: "Toast after Add Bookmark saved the page")
        case .exists: String(localized: "Already in Bookmarks.", comment: "Toast after Add Bookmark on a page that is already saved")
        case .full: String(localized: "Bookmarks are full. Delete one to add another.", comment: "Toast after Add Bookmark when the list is full")
        case .failed: String(localized: "Couldn't save the bookmark.", comment: "Toast after Add Bookmark when the page could not be saved")
        }
        let view = result == .added ? TabClosedToastState.Action(
            title: String(localized: "View", comment: "Toast action after Add Bookmark: open the Bookmarks list"),
            run: { [weak self] in
                self?.dismissTabClosedToast()
                self?.openBookmarks()
            }
        ) : nil
        presentToast(TabClosedToastState(message: message, action: view), duration: toastDuration)
    }

    /// Saves the page in front (the page menu's Add Bookmark, ⌘D); nothing on Home or a page that cannot be saved.
    func addBookmarkOfCurrentPage() {
        guard !browser.showsForumsHome, let url = browser.currentURL, Bookmark.isSavable(url) else { return }
        let title = browser.pageTitle == ForumBrowserModel.defaultPageTitle ? "" : browser.pageTitle
        Task { await addBookmark(url: url, title: title) }
    }

    /// The Bookmarks sheet (the page menu's Bookmarks, the toast's View).
    func openBookmarks() {
        browser.setEditingAddress(false)
        router.item = .bookmarks
    }

    /// A tapped bookmark: closes the sheet and loads the page in the current tab.
    func openBookmark(_ bookmark: Bookmark) {
        router.item = nil
        if let url = URL(string: bookmark.url) { browser.load(url) }
    }

    /// Restores the newest closed tab (the toast's Undo).
    @discardableResult
    func undoCloseTab() -> BrowserTab? {
        guard let newest = recentlyClosed.first else {
            dismissTabClosedToast()
            return nil
        }
        return reopenClosedTab(id: newest.savedTab.id)
    }

    /// ⌘⇧T: whether there is a reopenable entry (at 30 open tabs it is a safe no-op).
    var canReopenClosedTab: Bool { !reopenableClosedTabs.isEmpty }

    /// ⌘⇧T: reopens the newest entry a person could choose; does nothing when there is none.
    @discardableResult
    func reopenNewestClosedTab() -> BrowserTab? {
        guard let newest = reopenableClosedTabs.first else { return nil }
        return reopenClosedTab(id: newest.savedTab.id)
    }

    /// Reopens the closed tab `id`: brings back its order, page, snapshot, and conversation, keeping any
    /// stopped run stopped without resuming it, and removes the History runs its close archived.
    /// Returns nil, keeping the entry, when 30 tabs are open; drops an entry whose id a tab now uses
    /// (tab numbering restarts after a reset), so a reopen never focuses an unrelated tab.
    @discardableResult
    func reopenClosedTab(id: String) -> BrowserTab? {
        guard let entryIndex = recentlyClosed.firstIndex(where: { $0.savedTab.id == id }) else { return nil }
        dismissTabClosedToast()
        let record = recentlyClosed[entryIndex]
        if tabs.tab(id: id) != nil {
            recentlyClosed.remove(at: entryIndex)
            return nil
        }
        guard let restored = tabs.restoreClosedTab(record) else { return nil }
        recentlyClosed.remove(at: entryIndex)
        // A tab of another group would come back where nobody sees it.
        if restored.groupID != tabs.currentGroupID { _ = tabs.switchToTab(id: restored.id) }
        persistTabSnapshot(restored)
        if restored.agentSession.hasConversation {
            persistTabConversation(restored)
        }
        if !record.addedHistoryRunIDs.isEmpty {
            let removeSet = Set(record.addedHistoryRunIDs)
            agentRuns.removeAll { removeSet.contains($0.id) }
            save()
        }
        saveSettings()
        return restored
    }

    /// Reopens from a menu row: the person asked for it and sees the page, so no toast; VoiceOver is told.
    @discardableResult
    func reopenClosedTabFromUI(id: String) -> BrowserTab? {
        guard let tab = reopenClosedTab(id: id) else { return nil }
        let title = tab.title
        UIAccessibility.post(
            notification: .announcement,
            argument: String(localized: "Reopened \(title).", comment: "VoiceOver announcement after a closed tab was reopened from Recently Closed; the argument is the tab title")
        )
        return tab
    }

    func dismissTabClosedToast() {
        tabClosedToastDismissTask?.cancel()
        tabClosedToastDismissTask = nil
        tabClosedToast = nil
    }

    /// Saves any unsaved conversation turns in `tab` to `agentRuns` (History), matching
    /// `New conversation` and tab close (`design-browser-bar-tabs-models.md` §2).
    @discardableResult
    func archiveTabConversationToHistory(_ tab: BrowserTab) -> [UUID] {
        guard tab.agentSession.hasConversation else { return [] }
        let selection = settings.browserAgentModel
        let defaultProvider = selection?.provider ?? .anthropic
        let defaultModel = selection?.model ?? ""
        let fallbackSiteURL = tab.browser.pageContext.siteURL
            ?? tab.url.flatMap { Self.origin(ofPage: $0.absoluteString) }
            ?? tab.agentSession.lastContextURL.flatMap(Self.origin(ofPage:))
            ?? ""

        var addedIDs: [UUID] = []
        for run in tab.agentSession.runs {
            let alreadySaved = agentRuns.contains {
                $0.id == run.id || abs($0.createdAt.timeIntervalSince(run.startedAt)) < 0.05 && $0.goal == run.prompt
            } || isArchived(key: "a:" + run.id.uuidString)
            guard !alreadySaved, !wasDeletedFromHistory(run) else { continue }

            let shapes = run.toolCalls.compactMap(\.shape)
            let sample = shapes.lazy.compactMap { shape -> URL? in
                switch shape {
                case .thread(let thread): URL(string: thread.url)
                case .list(let list): list.items.first.flatMap { URL(string: $0.url) }
                }
            }.first
            let forumURL = sample.flatMap { siteURL(containing: $0) }
            let resolvedSiteURL = forumURL ?? fallbackSiteURL
            let trimmed = run.assistantText.trimmingCharacters(in: .whitespacesAndNewlines)

            var archived = AgentRun(
                id: run.id, // as the task record has it
                siteURL: resolvedSiteURL,
                goal: run.prompt,
                provider: defaultProvider,
                model: run.finalTurn?.model ?? defaultModel,
                origin: run.origin
            )
            archived.loop = .agent
            archived.createdAt = run.startedAt
            archived.completedAt = Date()
            archived.answer = trimmed
            archived.initialAnswer = trimmed
            if !trimmed.isEmpty { archived.sources = savedSources(of: trimmed, siteURL: resolvedSiteURL, shapes: shapes) }

            switch run.state {
            case .completed:
                archived.result = .completed
            case .stopped:
                archived.result = trimmed.isEmpty ? .cancelled : .completed
                if trimmed.isEmpty {
                    archived.error = String(localized: "Stopped", comment: "Agent turn notice when a run was stopped before finishing")
                }
            case .failed(let message):
                archived.result = trimmed.isEmpty ? .failed : .completed
                if trimmed.isEmpty {
                    archived.error = message
                }
            case .stepLimitReached:
                archived.result = trimmed.isEmpty ? .cancelled : .completed
                if trimmed.isEmpty {
                    archived.error = String(localized: "Step limit reached", comment: "History error summary when a run stopped at the step limit")
                }
            case .idle, .running:
                archived.result = trimmed.isEmpty ? .cancelled : .completed
            }

            insertAgentRun(archived)
            addedIDs.append(archived.id)
        }

        if tab.agentSession.runs.isEmpty,
           let firstVoice = tab.agentSession.voiceTurns.first(where: { $0.role == .voiceUser }) {
            let alreadySaved = agentRuns.contains {
                abs($0.createdAt.timeIntervalSince(firstVoice.createdAt)) < 0.05 && $0.goal == firstVoice.text
            }
            if !alreadySaved {
                let replies = tab.agentSession.voiceTurns
                    .filter { $0.role == .voiceReply }
                    .map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                    .joined(separator: "\n\n")
                var archived = AgentRun(
                    siteURL: fallbackSiteURL,
                    goal: firstVoice.text,
                    provider: defaultProvider,
                    model: defaultModel,
                    origin: .voice
                )
                archived.loop = .agent
                archived.createdAt = firstVoice.createdAt
                archived.completedAt = Date()
                archived.result = .completed
                archived.answer = replies
                archived.initialAnswer = replies
                insertAgentRun(archived)
                addedIDs.append(archived.id)
            }
        }

        if !addedIDs.isEmpty {
            save()
        }
        return addedIDs
    }

    private func handleActiveTabChanged(to newTab: BrowserTab, from oldTab: BrowserTab?) {
        #if DEBUG
        seededPageContext = nil
        #endif
        oldTab?.confirmations.desk?.tabHidden()
        oldTab?.browser.setEditingAddress(false)
        oldTab?.browser.setSystemKeyboardVisible(false)
        oldTab?.browser.setExternalKeyboardFrozen(false)
        let context = newTab.browser.pageContext
        if let siteURL = context.siteURL ?? newTab.browser.homeSiteURL {
            if currentSiteURL != siteURL { currentSiteURL = siteURL }
        } else if let currentSiteURL {
            newTab.browser.homeSiteURL = currentSiteURL
        }
        select(topic: newTab.browser.showsForumsHome ? nil : context.topic)
        pageUpdates.send(context)
        // Clean up any legacy references
        objectWillChange.send()
        if prefetchesTopicFacts, let topic = context.topic, context.state == .topic,
           topicOverviews[topic.topicKey] == nil {
            Task { [weak self] in _ = await self?.topicOverview(siteURL: topic.siteURL, topicID: topic.topicID) }
        }
    }

    private func handlePageContext(_ context: PageContext, from tabBrowser: ForumBrowserModel) {
        let isCurrent = tabs.isCurrent(tabBrowser)
        if isCurrent {
            objectWillChange.send()
            if let suppressed = suppressedAutoAddSiteURL {
                // A forum removed while its page is open stays removed until the
                // browser settles on another forum or a non-forum page.
                if let siteURL = context.siteURL, siteURL != suppressed {
                    suppressedAutoAddSiteURL = nil
                } else if context.state == .notForum {
                    suppressedAutoAddSiteURL = nil
                }
            }
        }
        if let kind = context.site, let siteURL = context.siteURL, siteURL != suppressedAutoAddSiteURL {
            recordVisit(siteURL: siteURL, kind: kind, name: context.forumName, iconURL: context.iconURL)
            siteVisits.noteVisit(siteURL: siteURL, name: context.forumName, isForum: true)
        } else if context.state == .notForum, let origin = HomeSites.originOf(context.url) {
            siteVisits.noteVisit(siteURL: origin, name: HomeSites.displayName(forOrigin: origin), isForum: false)
        }
        guard isCurrent else { return }
        select(topic: context.topic)
        completePendingShare(with: context)
        pageUpdates.send(context)
        if prefetchesTopicFacts, let topic = context.topic, context.state == .topic,
           topicOverviews[topic.topicKey] == nil {
            Task { [weak self] in _ = await self?.topicOverview(siteURL: topic.siteURL, topicID: topic.topicID) }
        }
    }

    /// Only the page's position changed (posts on screen, highlights, the
    /// topic's facts): no topic selection or save.
    func handlePagePosition(_ context: PageContext, from tabBrowser: ForumBrowserModel? = nil) {
        if let tabBrowser, !tabs.isCurrent(tabBrowser) { return }
        #if DEBUG
        seededPageContext = nil
        #endif
        pageUpdates.send(context)
    }

    private func handleNavigationFailed(_ error: Error, from tabBrowser: ForumBrowserModel) {
        guard tabs.isCurrent(tabBrowser) else { return }
        presentError(error.localizedDescription)
    }

    /// How a link on `siteURL` is read: the site's adapter, with the forum's base
    /// path. Nothing parses when the site has no adapter.
    func linkParser(siteURL: String) -> AgentSources.Parse {
        linkParser(siteURL: siteURL, known: [:])
    }

    /// The parser of one run's links: the adapter's, then the permalinks the
    /// run's tools showed (`AgentRun.knownLinks`), for a platform whose links
    /// carry no topic id.
    func linkParser(for run: AgentRun) -> AgentSources.Parse {
        linkParser(siteURL: run.siteURL, known: run.knownLinks)
    }

    func linkParser(for saved: ContinuedAnswer) -> AgentSources.Parse {
        linkParser(siteURL: saved.siteURL, known: saved.knownLinks)
    }

    /// The parser of an Agent run's links: the permalinks its forum results
    /// showed (thread and list shapes) stand in for `AgentRun.knownLinks`.
    func linkParser(siteURL: String, shapes: [ForumShape]) -> AgentSources.Parse {
        guard let links = adapter(for: siteURL)?.links else { return linkParser(siteURL: siteURL) }
        var known: [String: String] = [:]
        func note(_ urlText: String, _ id: String?) {
            guard let id, !id.isEmpty, known.count < AgentRun.knownLinkLimit, let url = URL(string: urlText) else { return }
            known[AgentSources.knownKey(url, links: links)] = id
        }
        for shape in shapes {
            switch shape {
            case .thread(let thread): note(thread.url, thread.id)
            case .list(let list): list.items.forEach { note($0.url, $0.id) }
            }
        }
        return linkParser(siteURL: siteURL, known: known)
    }

    private func linkParser(siteURL: String, known: [String: String]) -> AgentSources.Parse {
        let links = adapter(for: siteURL)?.links
        let basePath = ForumSite.parse(siteURL: siteURL)?.basePath ?? ""
        return AgentSources.Parse(basePath: basePath) { url in
            guard let links else { return nil }
            if let link = links.parse(url, basePath: basePath) { return link }
            return known[AgentSources.knownKey(url, links: links)].map { SiteLink(topicID: $0, slug: nil, postNumber: nil) }
        }
    }

    /// Two places in one topic of a forum the app knows.
    func isSameTopic(_ lhs: URL, _ rhs: URL) -> Bool {
        guard let siteURL = siteURL(containing: lhs) else { return false }
        let parse = linkParser(siteURL: siteURL)
        return parse(lhs) != nil && AgentSources.topicIdentity(of: lhs, parse: parse) == AgentSources.topicIdentity(of: rhs, parse: parse)
    }

    /// The forum a URL is on: a directory forum, else the page's forum.
    func siteURL(containing url: URL) -> String? {
        if let forum = directory.forum(containing: url) { return forum.siteURL }
        if let siteURL = pageContext.siteURL, ForumSite.isSameForum(url: url, siteURL: siteURL) { return siteURL }
        return nil
    }

    nonisolated private static func sameSharedPage(_ lhs: URL, _ rhs: URL) -> Bool {
        if PageContext.samePage(lhs, rhs) { return true }
        func normalized(_ url: URL) -> String {
            var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
            components?.fragment = nil
            if let path = components?.path, path.count > 1, path.hasSuffix("/") {
                components?.path = String(path.dropLast())
            }
            return components?.string ?? url.absoluteString
        }
        return normalized(lhs) == normalized(rhs)
    }

    private func completePendingShare(with context: PageContext) {
        if dropsLinkSummaryOfOtherTab() { pendingShare = nil }
        guard var pending = pendingShare, let url = context.url else { return }
        if !pending.sawSharedPage, Self.sameSharedPage(url, pending.url) {
            pending.sawSharedPage = true
            pendingShare = pending
        }
        switch context.state {
        case .loading, .maybe:
            return
        case .notForum:
            // Plain web pages can open directly or launch the browser agent once
            // the page settles; forum-specific summary/chat shares still stop here.
            guard !browser.isLoading else { return }
            if pending.action == .summary, continueLinkSummary(pending.url, sawLink: pending.sawSharedPage, at: url) { return }
            pendingShare = nil
            if pending.action == .agent {
                assistantMode = .browserAgent
                panelRoute = .topic
                requestAssistant()
                if !isProviderReady(for: .browserAgent) { needsProviderSetup = .browserAgent }
            }
            return
        case .forumHome, .topic:
            break
        }
        let topicMatches: Bool
        if let expectedID = pending.topicID {
            topicMatches = context.topic?.topicID == expectedID
        } else {
            topicMatches = context.state == .topic
                && context.topic != nil
                && (Self.sameSharedPage(url, pending.url) || pending.sawSharedPage)
        }
        switch pending.action {
        case .open:
            pendingShare = nil
        case .agent:
            // The Agent, with this forum's tools (the old Research loop is gone).
            pendingShare = nil
            assistantMode = .browserAgent
            panelRoute = .topic
            requestAssistant()
            if !isProviderReady(for: .browserAgent) { needsProviderSetup = .browserAgent }
        case .summary, .chat:
            guard topicMatches else {
                // A Discourse page that is not the shared topic: stop waiting
                // once loading finished somewhere else. For a topic page that
                // needs the shared page to have been reached first (a late
                // report from the page before it must not cancel the share);
                // after that, the user went elsewhere, and visiting the
                // shared topic later must not start work by surprise.
                if !browser.isLoading, !Self.sameSharedPage(url, pending.url),
                   context.state == .forumHome || pending.sawSharedPage {
                    pendingShare = nil
                }
                return
            }
            pendingShare = nil
            assistantMode = .summary
            panelRoute = .topic
            requestAssistant()
            guard isProviderReady(for: .assistant) else {
                needsProviderSetup = .assistant
                return
            }
            // A deep link that did not come from the share extension — or a
            // hand-off before onboarding is done — only opens the Assistant;
            // the user starts the work.
            guard pending.autoRun, acceptsSystemWork else { return }
            if pending.action == .summary {
                // The same topic shared again while its summary runs: show it.
                if let topicKey = currentTopic?.topicKey,
                   hasActiveWork(topicKey: topicKey, type: .summary) {
                    return
                }
                startSummary()
            } else if currentSession?.source.isEmpty ?? true,
                      let topicKey = currentTopic?.topicKey,
                      !hasActiveWork(topicKey: topicKey, type: .pull) {
                pullTopic()
            }
        }
    }

    func select(topic: ForumTopic?) {
        #if DEBUG
        if topic == nil,
           ProcessInfo.processInfo.arguments.contains("-ui-test-sample-session") {
            return
        }
        #endif
        currentTopic = topic
        topicActivityDidChange(topic)
        guard let topic else { return }
        #if DEBUG
        let resetForPullUITest = ProcessInfo.processInfo.arguments.contains(
            "-ui-test-pull-mode"
        )
        #else
        let resetForPullUITest = false
        #endif
        var session = resetForPullUITest ? nil : sessions[topic.topicKey]
        if session == nil {
            session = TopicSession(siteURL: topic.siteURL, topicID: topic.topicID, url: topic.url, title: topic.title)
        }
        session?.url = topic.url
        session?.title = topic.title
        // The page is in front of the user: the one place a visit is recorded.
        session?.openedByUserAt = Date()
        sessions[topic.topicKey] = session
        save()
    }

    /// Starts a summary; `batchLimit` overrides the hierarchical-summary batch
    /// size for this run only.
    /// `regenerate`: write it again even when no reply is new (Retry).
    /// New conversation: hide the open thread's saved summary from the drawer
    /// until the person asks for it again (`startSummary`, `summarizeForTool`).
    func hideDrawerSummaryForNewConversation() {
        guard let key = currentTopic?.topicKey else { return }
        drawerSummaryHiddenTopicKeys.insert(key)
    }

    private func showDrawerSummary(topicKey: String) {
        if drawerSummaryHiddenTopicKeys.contains(topicKey) { drawerSummaryHiddenTopicKeys.remove(topicKey) }
    }

    func startSummary(batchLimit: Int? = nil, regenerate: Bool = false) {
        guard let topic = currentTopic else {
            presentError(AssistantError.noTopic.localizedDescription)
            return
        }
        if activities.contains(where: {
            $0.topicKey == topic.topicKey && $0.type == .summary && !$0.status.isTerminal
        }) {
            return
        }
        router.summarizeTipSeen()
        showDrawerSummary(topicKey: topic.topicKey)
        let shouldRegenerate = regenerate || (batchLimit != nil && currentSession?.hasSummary == true)
        enqueueSummary(for: topic, batchLimit: batchLimit, regenerate: shouldRegenerate)
    }

    /// Queues a summary task for any topic (used by watched-topic refreshes,
    /// `origin: .automatic`).
    @discardableResult
    func enqueueSummary(
        for topic: ForumTopic,
        batchLimit: Int? = nil,
        regenerate: Bool = false,
        origin: WorkOrigin = .user
    ) -> Bool {
        guard !activities.contains(where: {
            $0.topicKey == topic.topicKey && $0.type == .summary && !$0.status.isTerminal
        }) else {
            return false
        }
        guard activeTaskCount < 50 else {
            if origin == .user {
                presentError(String(localized: "The task queue is full. Cancel or wait for an existing task."))
            }
            return false
        }

        let selection = settings.assistantModel
        var record = WorkRecord(
            type: .summary,
            siteURL: topic.siteURL,
            topicID: topic.topicID,
            title: topic.title,
            url: topic.url,
            provider: selection.provider,
            model: selection.model
        )
        record.batchLimit = batchLimit.map(SummaryBatchLimit.normalized)
        record.origin = origin
        if regenerate { record.regenerate = true }
        activities.insert(record, at: 0)
        save()
        launch(recordID: record.id)
        return true
    }

    // MARK: Forums

    private var directory: ForumDirectory {
        get { ForumDirectory(forums: forums) }
        set { forums = newValue.forums }
    }

    var pinnedForums: [Forum] { directory.pinned }
    var recentForums: [Forum] { directory.recent }

    func forum(for siteURL: String) -> Forum? {
        directory.forum(siteURL: siteURL)
    }

    /// The adapter that reads `siteURL`. Lookup order: (1) a host the registry
    /// claims (one site whatever the path); (2) the directory forum's kind;
    /// (3) the open page's detected site when its site URL matches (a forum
    /// removed while its page is still open, `suppressedAutoAddSiteURL`).
    /// Nil means unsupported, and the registry is not asked for a guess: callers
    /// fail with `AssistantError.noForum`, never crash or delete anything.
    func adapter(for siteURL: String) -> (any SiteAdapter)? {
        if let host = URL(string: siteURL)?.host, let claimed = sites.claimedSite(forHost: host) { return claimed.adapter }
        if let forum = forum(for: siteURL) { return sites.adapter(for: forum.kind) }
        let normalized = ForumSite.normalizeSiteURL(siteURL) ?? siteURL
        if pageContext.siteURL == normalized, let kind = pageContext.site { return sites.adapter(for: kind) }
        for tab in tabs.tabs where tab.browser.pageContext.siteURL == normalized {
            if let kind = tab.browser.pageContext.site { return sites.adapter(for: kind) }
        }
        return nil
    }

    /// The transport for one job on `siteURL`: the forum's cookies, the pace the
    /// job started with and (unless `inPage` is false) the in-page loader.
    func network(
        for siteURL: String,
        pace: ForumRequestPace,
        isPaced: Bool? = nil,
        inPage: Bool = true,
        browser targetBrowser: ForumBrowserModel? = nil
    ) async -> SiteNetwork {
        let resolvedBrowser = targetBrowser ?? browser
        let cookieHeader = usesDirectForumRequests ? nil : await resolvedBrowser.cookieHeader(forSite: siteURL)
        var context = SiteRequestContext(
            cookieHeader: cookieHeader,
            pace: pace,
            isPaced: isPaced ?? settings.forumRateLimitingEnabled
        )
        if inPage, let loader = webViewResourceLoader(for: resolvedBrowser) {
            context.resourceLoader = { url in try await loader(url) }
        }
        return SiteNetwork(service: forumService, siteURL: siteURL, context: context)
    }

    /// The current forum: the last Discourse forum shown (or opened by the
    /// app), resolved from `currentSiteURL` so its name, icon and pin state
    /// always come from the directory.
    var currentForum: Forum? {
        currentSiteURL.map { forumInfo(siteURL: $0) }
    }

    func hasActiveWork(topicKey: String, type: WorkType) -> Bool {
        activities.contains { $0.topicKey == topicKey && $0.type == type && !$0.status.isTerminal }
    }

    /// Most recently visited forum, else the first pinned one.
    static func startForum(in forums: [Forum]) -> Forum? {
        let directory = ForumDirectory(forums: forums)
        return forums
            .filter { $0.lastVisitedAt != nil }
            .max { ($0.lastVisitedAt ?? .distantPast) < ($1.lastVisitedAt ?? .distantPast) }
            ?? directory.pinned.first
    }

    /// Adds (or refreshes) a forum and marks it visited; called for every
    /// detected Discourse page, so visited forums show up as recent.
    func recordVisit(siteURL: String, kind: SiteKind, name: String?, iconURL: URL?) {
        var directory = self.directory
        let previous = directory.forum(siteURL: siteURL)
        let now = Date()
        // Visits within a minute on the same forum do not rewrite the snapshot.
        let isFreshVisit = previous?.lastVisitedAt.map { now.timeIntervalSince($0) > 60 } ?? true
        guard let forum = directory.upsert(
            siteURL: siteURL,
            kind: kind,
            name: name,
            iconURL: iconURL,
            visitedAt: isFreshVisit ? now : nil
        ) else {
            return
        }
        let changed = forum != previous
        if changed { self.directory = directory }
        if currentSiteURL != forum.siteURL { currentSiteURL = forum.siteURL }
        if changed { save() }
    }

    /// Validates an address (URL or host, optionally a page on the forum) by
    /// asking each registered adapter, in order, for the site's info (Discourse:
    /// `/site/basic-info.json`, fallback `/about.json`), then adds the forum with
    /// its kind, name and icon. Existing forums are refreshed. A repeated call
    /// for the address being detected joins that detection (`addForumPhase`).
    @discardableResult
    func addForum(fromAddress address: String, pin: Bool = false) async throws -> Forum {
        let key = AddForumRequest(address: address, pin: pin)
        if case .detecting = addForumPhase, let running = addForumTask, running.key == key {
            return try await running.task.value
        }
        let task = Task { [weak self] () throws -> Forum in
            guard let self else { throw CancellationError() }
            return try await self.detectForum(key)
        }
        addForumTask = (key, task)
        addForumPhase = .detecting(address: address)
        defer {
            if addForumTask?.key == key {
                addForumTask = nil
                // Cancelled before it found an answer: not detecting any more.
                if case .detecting = addForumPhase { addForumPhase = .idle }
            }
        }
        return try await withTaskCancellationHandler {
            try await task.value
        } onCancel: {
            task.cancel()
        }
    }

    /// Ends the detection `key` started with `phase`, unless a newer one replaced it.
    private func finishAddForum(_ key: AddForumRequest, _ phase: AddForumPhase) {
        if addForumTask?.key == key { addForumPhase = phase }
    }

    private func detectForum(_ key: AddForumRequest) async throws -> Forum {
        let address = key.address
        var firstCandidate: String?
        var lastFailure: NetworkFailure?
        for adapter in sites.adapters {
            for siteURL in adapter.siteURLCandidates(fromAddress: address) {
                firstCandidate = firstCandidate ?? siteURL
                guard ForumSite.parse(siteURL: siteURL).flatMap({ URLComponents(string: $0.origin)?.host }) != nil else {
                    continue
                }
                let net = await network(for: siteURL, pace: settings.forumRequestPace, inPage: false)
                let info: ForumSiteInfo
                do {
                    info = try await adapter.siteInfo(siteURL: siteURL, net: net)
                } catch {
                    lastFailure = NetworkFailure.classify(error)
                    continue
                }
                var directory = self.directory
                guard var forum = directory.upsert(
                    siteURL: siteURL,
                    kind: adapter.kind,
                    name: info.name,
                    iconURL: info.iconURL,
                    overwritingKind: true
                ) else {
                    continue
                }
                if key.pin {
                    directory.setPinned(true, siteURL: forum.siteURL)
                    forum = directory.forum(siteURL: forum.siteURL) ?? forum
                }
                if suppressedAutoAddSiteURL == forum.siteURL { suppressedAutoAddSiteURL = nil }
                self.directory = directory
                save()
                browser.refreshPageContext()
                finishAddForum(key, .recognized(kind: adapter.kind, siteURL: forum.siteURL))
                return forum
            }
        }
        let plainSiteURL = firstCandidate
            ?? ForumBrowserModel.resolveAddress(address, currentSiteURL: nil)
                .flatMap(HomeSites.originOf)
                .flatMap(ForumSite.normalizeSiteURL)
        guard let plainSiteURL else {
            finishAddForum(key, .idle)
            throw ForumDirectoryError.invalidAddress
        }
        if lastFailure == .offline {
            finishAddForum(key, .failed(.offline))
            throw ForumDirectoryError.offline
        }
        // Any valid web address can be saved and pinned even when no built-in reader recognizes it.
        var directory = self.directory
        guard var site = directory.upsert(
            siteURL: plainSiteURL,
            kind: .web,
            name: HomeSites.displayName(forOrigin: plainSiteURL),
            iconURL: nil
        ) else {
            finishAddForum(key, .idle)
            throw ForumDirectoryError.invalidAddress
        }
        if key.pin {
            directory.setPinned(true, siteURL: site.siteURL)
            site = directory.forum(siteURL: site.siteURL) ?? site
        }
        if suppressedAutoAddSiteURL == site.siteURL { suppressedAutoAddSiteURL = nil }
        self.directory = directory
        save()
        browser.refreshPageContext()
        finishAddForum(key, .recognized(kind: site.kind, siteURL: site.siteURL))
        return site
    }

    /// Fetches a forum's name and icon in the background. Only the name and
    /// icon change: a forum removed meanwhile is not added back, and its pin
    /// state is whatever the user set while the request ran.
    func refreshForumInfo(siteURL: String) {
        guard let normalized = ForumSite.normalizeSiteURL(siteURL),
              let forum = forum(for: normalized),
              let adapter = adapter(for: normalized)
        else {
            return
        }
        Task { [weak self] in
            guard let self else { return }
            let net = await self.network(for: normalized, pace: self.settings.forumRequestPace, inPage: false)
            guard let info = try? await adapter.siteInfo(siteURL: normalized, net: net),
                  self.forum(for: normalized) != nil
            else {
                return
            }
            var directory = self.directory
            directory.upsert(siteURL: normalized, kind: forum.kind, name: info.name, iconURL: info.iconURL)
            guard directory.forums != self.forums else { return }
            self.directory = directory
            self.save()
        }
    }

    func pin(_ forum: Forum) {
        // A placeholder (`forumInfo`, kind .unknown) is not a forum the app can keep.
        guard forum.kind != .unknown || directory.forum(siteURL: forum.siteURL) != nil else { return }
        if suppressedAutoAddSiteURL == forum.siteURL { suppressedAutoAddSiteURL = nil }
        var directory = self.directory
        if directory.forum(siteURL: forum.siteURL) == nil {
            directory.upsert(siteURL: forum.siteURL, kind: forum.kind, name: forum.name, iconURL: forum.iconURL)
        }
        directory.setPinned(true, siteURL: forum.siteURL)
        self.directory = directory
        save()
    }

    func unpin(_ forum: Forum) {
        var directory = self.directory
        directory.setPinned(false, siteURL: forum.siteURL)
        self.directory = directory
        save()
    }

    func togglePin(_ forum: Forum) {
        if directory.forum(siteURL: forum.siteURL)?.isPinned == true {
            unpin(forum)
        } else {
            pin(forum)
        }
    }

    /// Reorders `pinnedForums` (offsets are into `pinnedForums`).
    func movePinned(fromOffsets source: IndexSet, toOffset destination: Int) {
        var directory = self.directory
        directory.movePinned(fromOffsets: source, toOffset: destination)
        self.directory = directory
        save()
    }

    /// Removes a forum from the directory. With `deleteData`, also cancels its
    /// active work and deletes its saved summaries, chats, agent runs, and
    /// watched topics.
    ///
    /// Work already running for the forum keeps running unless its data is
    /// deleted: a job resolved its adapter when it started and finishes with
    /// it (its pages and results are kept). Work still queued fails with
    /// `noForum` when the data is kept. The agent's forum falls back to the page's forum, and a page
    /// of the removed forum that is still open does not add it back.
    func removeForum(_ forum: Forum, deleteData: Bool) {
        let siteURL = forum.siteURL
        if deleteData {
            for record in activities where record.siteURL == siteURL && !record.status.isTerminal {
                cancel(record: record)
            }
            for key in sessions.values.filter({ $0.siteURL == siteURL }).map({ "s:" + $0.topicKey })
                + agentRuns.filter({ $0.siteURL == siteURL }).map({ "a:" + $0.id.uuidString }) {
                historyArchive.delete(key: key)
            }
            for key in sessions.values.filter({ $0.siteURL == siteURL }).map(\.topicKey)
                + activities.filter({ $0.siteURL == siteURL }).map(\.topicKey) {
                aiService.summarySections.drop(job: key)
            }
            sessions = sessions.filter { $0.value.siteURL != siteURL }
            activities.removeAll { $0.siteURL == siteURL }
            agentRuns.removeAll { $0.siteURL == siteURL }
            watchedTopics.removeAll { $0.siteURL == siteURL }
            deleteTaskRecords(ofSite: siteURL)
        }
        if pageContext.siteURL == siteURL { suppressedAutoAddSiteURL = siteURL }
        var directory = self.directory
        directory.remove(siteURL: siteURL)
        self.directory = directory
        forgetSite(siteURL: siteURL)
        if !deleteData { failQueuedWork(siteURL: siteURL, error: AssistantError.noForum) }
        if currentSiteURL == siteURL {
            currentSiteURL = (pageContext.siteURL.flatMap { self.directory.forum(siteURL: $0) }
                ?? Self.startForum(in: forums))?.siteURL
        }
        if browser.homeSiteURL == siteURL, (pageContext.siteURL != siteURL || browser.showsForumsHome) {
            browser.homeSiteURL = currentSiteURL
        }
        save()
        browser.refreshPageContext()
    }

    /// Forgets a site: its Home tile and its page history (pages, visits, search entries and, for a whole host,
    /// AI items), both derived from `siteURL` as the write path does. A forum with a base path only loses pages
    /// under that path. The one place that removes a site; callers never touch the stores themselves.
    func forgetSite(siteURL: String) {
        siteVisits.remove(siteURL: siteURL)
        guard let host = HistoryHost.of(siteURL) else { return }
        let path = URLComponents(string: siteURL)?.path
        clearRecentlyClosed(host: host, pathPrefix: path ?? "")
        let recorder = historyRecorder
        enqueueHistoryIndex { store in
            await recorder?.flush()
            await store.delete(host: host, pathPrefix: path)
        }
    }

    /// Clear all saved data: every page, visit, search entry and AI item, queued behind earlier index writes.
    func deleteAllHistory() {
        let recorder = historyRecorder
        enqueueHistoryIndex { store in
            await recorder?.flush()
            await store.deleteAll()
        }
    }

    /// Work still waiting for its turn on a forum that was just removed never
    /// starts: it ends in the explicit failed state (no spinner) and the person
    /// is asked to add the forum again.
    private func failQueuedWork(siteURL: String, error: Error) {
        for record in activities where record.siteURL == siteURL && record.status == .queued {
            progress.remove(record.id)
            mutateRecord(record.id) {
                $0.status = .failed
                $0.statusText = String(localized: "Failed", comment: "Status of AI work that failed")
                $0.error = error.localizedDescription
                $0.completedAt = Date()
            }
            if record.origin == .user { presentError(error.localizedDescription) }
        }
    }

    /// Opens a saved site: through its built-in reader when it has one, or directly
    /// in the browser for an ordinary `.web` favourite.
    func openForum(_ forum: Forum) {
        if let adapter = sites.adapter(for: forum.kind) {
            if suppressedAutoAddSiteURL == forum.siteURL { suppressedAutoAddSiteURL = nil }
            currentSiteURL = forum.siteURL
            browser.homeSiteURL = forum.siteURL
            browser.loadHome(adapter: adapter)
            panelRoute = .topic
            return
        }
        guard forum.kind == .web, let url = URL(string: forum.siteURL) else { return }
        siteVisits.noteVisit(siteURL: forum.siteURL, name: forum.displayName, isForum: false)
        browser.load(url)
        panelRoute = .topic
    }

    /// Opens an ordinary suggested site in the browser.
    func openSuggestedSite(_ suggested: SuggestedSite) {
        guard let url = suggested.url else { return }
        siteVisits.noteVisit(siteURL: suggested.siteURL, name: suggested.name, isForum: false)
        browser.load(url)
        panelRoute = .topic
    }

    // MARK: Saved answers

    /// The newest records kept in `agentRuns`, Research and Agent together. Kept answers are exempt and do not count.
    static let agentRunLimit = 50

    /// The most items one main-actor turn writes to the archive.
    static let evictionBatch = 25
    /// Evicts the next batch; nil when none is waiting.
    private(set) var evictionTask: Task<Void, Never>?

    /// Puts a new record first and applies the shared cap and its sync prune.
    private func insertAgentRun(_ run: AgentRun) {
        agentRuns.insert(run, at: 0)
        capAgentRuns()
    }

    private func capAgentRuns() {
        // The oldest finished runs go to the archive first; one whose file cannot be written stays until the next cap.
        let over = agentRuns.filter { !$0.kept }.dropFirst(Self.agentRunLimit)
        let evicted = Array(over.suffix(Self.evictionBatch))
        let archived = Set(archive(evicted.compactMap(HistoryArchive.Entry.init)).map(\.item.ref))
        let dropped = evicted.filter { !$0.isFinished || archived.contains($0.id.uuidString) }
        guard cloudSync.notePruned(kind: .run, ids: dropped.map(\.id.uuidString)) else { return }
        agentRuns.removeAll { run in dropped.contains { $0.id == run.id } }
        // No progress, no next batch: a write that keeps failing waits for the next cap.
        if over.count > evicted.count, !dropped.isEmpty { evictLater() }
    }

    /// The next batch in a turn of its own, so touches and frames get in between. It starts again from what is
    /// in memory then: an item deleted or kept in between stays that way.
    private func evictLater() {
        guard evictionTask == nil else { return }
        evictionTask = Task { [weak self] in
            // The index first. A new database takes archived rows from the folder, and an older save still listing
            // the next batch's items as live would then delete their files.
            await self?.flushHistoryIndex()
            guard let self else { return }
            evictionTask = nil
            capAgentRuns()
            pruneSessions()
            save()
        }
    }

    /// Whether an answer needs saving: it cites a source (a Markdown link; a
    /// plain-text URL is none), or is long enough to be worth coming back to.
    /// "Done, the page is dark now" is not.
    static let savedAnswerMinimumLength = 200

    static func shouldSaveAnswer(text: String, sourceCount: Int) -> Bool {
        sourceCount > 0 || text.trimmingCharacters(in: .whitespacesAndNewlines).count >= savedAnswerMinimumLength
    }

    /// The rule for a turn with these forum results: every Markdown link then cites a source, on whichever site it is.
    static func shouldSaveAnswer(text: String, shapes: [ForumShape]) -> Bool {
        let cited = shapes.isEmpty ? [] : AgentSources.extract(from: text, visits: [], parse: .init { _ in nil })
        return shouldSaveAnswer(text: text, sourceCount: cited.count)
    }

    /// For a run that has no record: whether History had its answer, so it was removed there (deleted, cleared or
    /// aged out) or moved to the archive. Either way it is not filed again.
    func wasDeletedFromHistory(_ run: BrowserAgentRun) -> Bool {
        if let saved = run.savedToHistory { return saved }
        // A conversation saved before this was noted: a finished answer that History saves had a record.
        guard case .completed = run.state else { return false }
        return Self.shouldSaveAnswer(text: run.assistantText, shapes: run.toolCalls.compactMap(\.shape))
    }

    /// A closed tab keeps its conversation for Reopen: note there that History has had these answers, also the ones
    /// the close itself filed.
    private func noteRemovedFromHistory(_ removed: [AgentRun]) {
        guard !removed.isEmpty else { return }
        finishLoadingRecentlyClosed()
        func isSameTime(_ record: AgentRun, _ run: BrowserAgentRun) -> Bool { abs(record.createdAt.timeIntervalSince(run.startedAt)) < 0.05 }
        // The goal can differ from the prompt shown, so it only decides between runs of the same time (after a quit
        // a time is a whole second).
        let closedRuns = recentlyClosed.flatMap(\.conversation.runs)
        let gone = removed.filter { record in closedRuns.contains { isSameTime(record, $0) } }
            .map { record in (record: record, isOnly: closedRuns.filter { isSameTime(record, $0) }.count == 1) }
        guard !gone.isEmpty else { return }
        for entry in recentlyClosed.indices {
            for index in recentlyClosed[entry].conversation.runs.indices {
                let run = recentlyClosed[entry].conversation.runs[index]
                if gone.contains(where: { isSameTime($0.record, run) && ($0.isOnly || $0.record.goal == run.prompt) }) {
                    recentlyClosedOnDisk.remove(recentlyClosed[entry].savedTab.conversationID) // written again
                    recentlyClosed[entry].conversation.runs[index].savedToHistory = true
                }
            }
        }
    }

    /// Saves one Agent turn's final answer as an `AgentRun` record (see
    /// design-one-loop "Agent answers in History"): the question, the answer
    /// and its sources, with the visited topics so retention keeps them. The
    /// tool log stays in the task record.
    @discardableResult
    func saveAgentAnswer(_ answer: BrowserAgentAnswer) -> AgentRun? {
        let text = answer.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }

        // Forum tools ran: the forum's site URL. Otherwise the page's origin.
        let sample = answer.shapes.lazy.compactMap { shape -> URL? in
            switch shape {
            case .thread(let thread): URL(string: thread.url)
            case .list(let list): list.items.first.flatMap { URL(string: $0.url) }
            }
        }.first
        let forumURL = sample.flatMap { siteURL(containing: $0) }
        let siteURL = forumURL ?? Self.origin(ofPage: answer.pageURL) ?? ""

        // Only cited Markdown links count; topics read but not linked are listed, not "sources".
        // A research cost pages and tokens: its report is kept however short.
        guard answer.research != nil || Self.shouldSaveAnswer(text: text, shapes: answer.shapes) else { return nil }

        var run = AgentRun(
            id: answer.runID, siteURL: siteURL, goal: answer.question, provider: answer.provider, model: answer.model, origin: answer.origin
        )
        run.loop = .agent
        run.result = .completed
        run.answer = text
        run.initialAnswer = text
        run.sources = savedSources(of: text, siteURL: siteURL, shapes: answer.shapes)
        if forumURL != nil {
            var seen = Set<String>()
            run.topicIDs = AgentSources.visits(of: answer.shapes).compactMap(\.topicID).filter { !$0.isEmpty && seen.insert($0).inserted }
            if let links = adapter(for: siteURL)?.links {
                var found: [(url: URL, topicID: String)] = []
                for shape in answer.shapes {
                    switch shape {
                    case .thread(let thread):
                        if let url = URL(string: thread.url), let id = thread.id, !id.isEmpty { found.append((url: url, topicID: id)) }
                    case .list(let list):
                        for item in list.items {
                            if let url = URL(string: item.url), let id = item.id, !id.isEmpty { found.append((url: url, topicID: id)) }
                        }
                    }
                }
                run.remember(found, links: links)
            }
        }
        run.research = answer.research
        run.createdAt = answer.startedAt
        run.completedAt = Date()
        insertAgentRun(run)
        save()
        return run
    }

    /// `scheme://host` of a page address.
    static func origin(ofPage pageURL: String) -> String? {
        guard let url = URL(string: pageURL), let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https", let host = url.host?.lowercased(), !host.isEmpty
        else { return nil }
        return "\(scheme)://\(host)"
    }

    /// Whether `run`'s `siteURL` is a forum (a Research run's always is). An
    /// Agent record from an ordinary page must not become a forum.
    func isForumRecord(_ run: AgentRun) -> Bool {
        run.loop == .research || forum(for: run.siteURL) != nil || adapter(for: run.siteURL) != nil
    }

    func setKept(_ kept: Bool, runID: UUID) {
        guard let index = agentRuns.firstIndex(where: { $0.id == runID }) else { return }
        agentRuns[index].kept = kept
        // The sync time of the change: a Keep made after another device's delete must win (a summary's Keep does too).
        agentRuns[index].updatedAt = Date()
        save()
    }

    /// What the read-only reader shows for an item the caps moved out of memory (nil: the file is gone or unreadable).
    func archivedEntry(key: String) -> HistoryArchive.Entry? { historyArchive.read(key: key) }

    func isArchived(key: String) -> Bool { FileManager.default.fileExists(atPath: historyArchive.fileURL(key: key).path) }

    /// Keep on an archived answer: it comes back live and Kept, so no cap takes it again. The next index diff finds
    /// the live record, deletes the file and clears the archived flag (HistoryStore.apply).
    func keepArchived(_ entry: HistoryArchive.Entry) {
        guard entry.item.kind == .answer, !agentRuns.contains(where: { $0.id.uuidString == entry.item.ref }) else { return }
        var run = AgentRun(archived: entry)
        run.kept = true
        run.completedAt = run.completedAt ?? run.updatedAt   // the History date stays where it was
        run.updatedAt = Date()
        agentRuns.insert(run, at: agentRuns.firstIndex { $0.createdAt < run.createdAt } ?? agentRuns.endIndex)
        save()
    }

    func deleteArchived(key: String) {
        if key.hasPrefix("s:") { aiService.summarySections.drop(job: String(key.dropFirst(2))) }
        if let run = archivedEntry(key: key)?.run { deleteTaskRecords(.init(answer: run)) }
        cloudSync.noteDeleted(itemKeys: [key])
        historyArchive.delete(key: key)
        enqueueHistoryIndex { await $0.delete(itemKey: key) }
    }

    /// A delete that arrived from iCloud takes the archived copy too.
    func dropArchived(key: String) {
        guard isArchived(key: key) else { return }
        historyArchive.delete(key: key)
        enqueueHistoryIndex { await $0.delete(itemKey: key) }
    }

    func deleteAgentRun(id: UUID) {
        guard let run = agentRuns.first(where: { $0.id == id }), run.isFinished else {
            return
        }
        noteRemovedFromHistory([run])
        deleteTaskRecords(.init(answer: run))
        agentRuns.removeAll { $0.id == id }
        historyArchive.delete(key: "a:" + id.uuidString)
        save()
    }

    /// Every saved answer, an old Research run or an Agent answer, opens
    /// read-only in History (`SavedAnswerView`).
    func openAgentRun(id: UUID) {
        guard agentRuns.contains(where: { $0.id == id }) else { return }
        savedAnswerRunID = id
        openPanelRoute(.history)
    }

    /// A source tapped in `SavedAnswerView`: the sources become the current
    /// list, History closes and the browser opens the page.
    func openSavedSource(_ source: AgentSources.Source, of sources: [AgentSources.Source], siteURL: String) {
        followSources(sources, selecting: source, siteURL: siteURL)
        savedAnswerRunID = nil
        dismissHistoryIfNeeded()
        assistantMode = .summary
        openLink(source.url)
        panelRoute = .topic
        stepDownDrawerIfShown()
    }

    /// Another link in a saved answer: History closes and the browser opens it.
    func openSavedLink(_ url: URL) {
        savedAnswerRunID = nil
        dismissHistoryIfNeeded()
        assistantMode = .summary
        openLink(url)
        panelRoute = .topic
        stepDownDrawerIfShown()
    }

    func showForumOverview() {
        guard currentTopic == nil, assistantPageState == .forumHome else { return }
        assistantMode = .summary
    }

    /// A saved run's outcome. Nothing runs them any more: one with no
    /// result was closed out at launch, so this is only a fallback.
    func status(of run: AgentRun) -> WorkStatus {
        run.result?.workStatus ?? .cancelled
    }

    // MARK: Watched topics

    func isWatched(topicKey: String) -> Bool {
        watchedTopics.contains { $0.topicKey == topicKey }
    }

    /// Watches or unwatches the current topic, fetching its post count when
    /// the app has not pulled it yet.
    func toggleWatchCurrentTopic() {
        guard let topic = currentTopic else { return }
        if isWatched(topicKey: topic.topicKey) {
            unwatch(topicKey: topic.topicKey)
            return
        }
        Task { [weak self] in
            guard let self else { return }
            var count = self.sessions[topic.topicKey]?.totalPosts
            if count == nil, let adapter = self.adapter(for: topic.siteURL) {
                count = try? await adapter.overview(
                    TopicRef(siteURL: topic.siteURL, topicID: topic.topicID),
                    net: await self.network(for: topic.siteURL, pace: self.settings.forumRequestPace)
                ).postCount
            }
            await self.watch(
                siteURL: topic.siteURL,
                topicID: topic.topicID,
                url: topic.url,
                title: topic.title,
                knownPostCount: count ?? 0
            )
        }
    }

    func watch(siteURL: String, topicID: String, url: URL, title: String, knownPostCount: Int) async {
        let watched = WatchedTopic(
            siteURL: siteURL,
            topicID: topicID,
            url: url,
            title: title,
            knownPostCount: knownPostCount
        )
        guard !isWatched(topicKey: watched.topicKey) else { return }
        watchedTopics.append(watched)
        save()
        if !notificationsAuthorized {
            notificationsAuthorized = await notifier.requestAuthorization()
        }
        WatchBackgroundRefresh.schedule()
    }

    func unwatch(topicKey: String) {
        watchedTopics.removeAll { $0.topicKey == topicKey }
        save()
    }

    func markWatchedSeen(topicKey: String) {
        guard let index = watchedTopics.firstIndex(where: { $0.topicKey == topicKey }) else { return }
        watchedTopics[index].markSeen()
        save()
    }

    func openWatched(_ watched: WatchedTopic) {
        dismissHistoryIfNeeded()
        dismissSettingsIfNeeded()
        markWatchedSeen(topicKey: watched.topicKey)
        browser.load(watched.url)
        panelRoute = .topic
        stepDownDrawerIfShown()
    }

    /// Checks every watched topic (on every forum) for new replies. In the
    /// foreground new replies can queue a summary refresh; in the background
    /// they post a notification.
    ///
    /// One check runs at a time (a timer, foreground, and background refresh
    /// can overlap; the later ones return at once). Topics unwatched while the
    /// check is fetching are skipped, and the auto-refresh setting is read
    /// when the replies arrive, so toggling it mid-check takes effect.
    ///
    /// Each topic is one paced request (`settings.forumRequestPace`). Topics
    /// checked longest ago go first, and a background check stops after
    /// `backgroundWatchCheckBudget`: the rest go first next time.
    func checkWatchedTopics(reason: WatchCheckReason) async {
        guard !watchedTopics.isEmpty, !isCheckingWatches else { return }
        isCheckingWatches = true
        defer { isCheckingWatches = false }
        lastWatchCheck = Date()
        var networks: [String: SiteNetwork] = [:]
        var arrivals: [(WatchedTopic, Int)] = []
        let pace = settings.forumRequestPace
        let isPaced = settings.forumRateLimitingEnabled
        let clock = forumService.pacer.clock
        let started = clock.now()

        for watched in Self.watchCheckOrder(watchedTopics) {
            if Task.isCancelled { break }
            if reason == .background,
               clock.now() - started + (isPaced ? pace.minimumInterval : 0) > Self.backgroundWatchCheckBudget {
                break
            }
            // A site without an adapter (its forum was removed) is skipped quietly.
            guard let adapter = adapter(for: watched.siteURL) else { continue }
            // The web view cannot run scripts while the app is in the background,
            // so background checks go straight to URLSession with each forum's cookies.
            let net: SiteNetwork
            if let known = networks[watched.siteURL] {
                net = known
            } else {
                net = await network(for: watched.siteURL, pace: pace, isPaced: isPaced, inPage: reason != .background)
                networks[watched.siteURL] = net
            }
            let result: Result<ForumTopicOverview, Error>
            do {
                result = .success(try await adapter.overview(
                    TopicRef(siteURL: watched.siteURL, topicID: watched.topicID),
                    net: net
                ))
            } catch {
                // Background time ran out: this topic stays due for next time.
                // (A URLSession request cancelled with the task throws
                // `URLError(.cancelled)`, not `CancellationError`.)
                if error is CancellationError || Task.isCancelled { break }
                result = .failure(error)
            }
            // The list may have changed during the fetch: find the topic again.
            guard let index = watchedTopics.firstIndex(where: { $0.topicKey == watched.topicKey })
            else { continue }
            switch result {
            case .success(let overview):
                let delta = watchedTopics[index].record(postCount: overview.postCount)
                if !overview.title.isEmpty { watchedTopics[index].title = overview.title }
                if var session = sessions[watched.topicKey] {
                    session.totalPosts = overview.postCount
                    session.lastCheckedAt = Date()
                    sessions[watched.topicKey] = session
                }
                if delta > 0 { arrivals.append((watchedTopics[index], delta)) }
            case .failure:
                watchedTopics[index].lastCheckedAt = Date()
            }
        }
        save()

        guard !arrivals.isEmpty else { return }
        let appIsActive = UIApplication.shared.applicationState == .active
        if reason == .background || !appIsActive {
            for (watched, delta) in arrivals where isWatched(topicKey: watched.topicKey) {
                await notifier.notifyNewReplies(topic: watched, count: delta)
            }
        }
        // Without a connected provider the refresh would only fail (and alert).
        if reason != .background, settings.watchAutoRefreshSummaries, canRunUnattended(.assistant) {
            for (watched, _) in arrivals
            where isWatched(topicKey: watched.topicKey) && sessions[watched.topicKey]?.hasSummary == true {
                enqueueSummary(
                    for: ForumTopic(
                        siteURL: watched.siteURL,
                        topicID: watched.topicID,
                        url: watched.url,
                        title: watched.title
                    ),
                    origin: .automatic
                )
            }
        }
    }

    /// Background App Refresh gives about 30 seconds; paced checks stop well
    /// before that.
    static var backgroundWatchCheckBudget: TimeInterval = 20

    /// Topics never checked first, then the ones checked longest ago, so a
    /// check cut short never starves the same topics.
    nonisolated static func watchCheckOrder(_ topics: [WatchedTopic]) -> [WatchedTopic] {
        topics.enumerated()
            .sorted { lhs, rhs in
                let left = lhs.element.lastCheckedAt ?? .distantPast
                let right = rhs.element.lastCheckedAt ?? .distantPast
                return left == right ? lhs.offset < rhs.offset : left < right
            }
            .map(\.element)
    }

    private func recordHistory(_ event: HistoryEvent) {
        guard !Self.loadsOnlySamplePage else { return }
        let recorder = historyRecorder ?? HistoryRecorder(store: historyStore())
        historyRecorder = recorder
        recorder.record(event)
        runHistoryRetentionIfDue()
    }

    /// The one store of this process (the recorder writes through it, the address bar reads from it); creating it
    /// opens nothing.
    func historyStore() -> HistoryStore {
        if let historyStoreInstance { return historyStoreInstance }
        var file = store.directoryURL.appendingPathComponent("history.sqlite")
        #if DEBUG
        // `-dc-history-file <path>`: a seeded file for the 100k-page launch measure (BrowsingPerfUITests).
        if let path = OnboardingDebug.value(after: "-dc-history-file") {
            file = URL(fileURLWithPath: path)
        } else if let pages = OnboardingDebug.value(after: "-dc-seed-history").flatMap(Int.init) {
            // `-dc-seed-history <pages>`: the same file built in the app's own temp directory (once), for a real device.
            file = FileManager.default.temporaryDirectory.appendingPathComponent("seeded-history-\(pages).sqlite")
            if !FileManager.default.fileExists(atPath: file.path) {
                // Moved into place when complete: a launch killed mid-build leaves no half file to reuse.
                let part = file.appendingPathExtension("partial")
                try? HistorySeedGenerator.build(at: part, seed: 42, pages: pages)
                try? FileManager.default.moveItem(at: part, to: file)
            }
        } else if Self.loadsOnlySamplePage {
            // A sample launch lists History from a throwaway file, never the real one.
            file = FileManager.default.temporaryDirectory.appendingPathComponent("history-sample.sqlite")
        }
        #endif
        let created = HistoryStore(url: file, archive: historyArchive)
        historyStoreInstance = created
        finishPendingHistoryClears(beside: file)
        return created
    }

    private var ownClearRecords: Set<String> = []

    /// The first use of the store finishes any Clear a kill cut short.
    private func finishPendingHistoryClears(beside file: URL) {
        // Listed off the main thread: this is on the way to the first page record and address-bar lookup.
        Task.detached(priority: .utility) { [weak self] in
            for pending in PendingHistoryClear.all(beside: file) {
                await self?.finish(pending.clear, record: pending.file)
            }
        }
    }

    private func finish(_ pending: PendingHistoryClear, record: URL) async {
        // The listing can come after this model's own clear wrote its record: that clear is still running.
        guard !ownClearRecords.contains(record.lastPathComponent) else { return }
        // Whatever is dated at or after the Clear's end was made after it (a topic summarized again has the same
        // key): the live records, and the index rows of those already archived.
        let to = pending.plan.to
        guard let rows = await historyStore().contents(from: to, to: .distantFuture) else { return }
        let live = sessions.values.filter { $0.historyDate >= to }.map { "s:" + $0.topicKey }
        await clearHistory(pending.plan.excluding(Set(rows.itemKeys + live)), compacting: pending.compacting, record: record)
    }

    /// Evicted summaries and answers, next to `state.json` (HistoryArchive.swift).
    private var historyArchive: HistoryArchive {
        HistoryArchive(directory: store.directoryURL.appendingPathComponent("HistoryArchive", isDirectory: true))
    }

    /// Writes `entries` to the archive and queues their index rows (`archived = 1`) behind earlier index work, so
    /// no older diff can take them back. Returns the entries that reached the disk: only those may leave memory.
    private func archive(_ entries: [HistoryArchive.Entry]) -> [HistoryArchive.Entry] {
        guard !entries.isEmpty else { return [] }
        let archive = historyArchive
        let written = entries.filter { archive.write($0) }
        let items = written.map(\.item)
        enqueueHistoryIndex { await $0.archive(items) }
        return written
    }

    /// The one bookmark store of this process; creating it opens nothing.
    func bookmarkStore() -> BookmarkStore {
        if let bookmarkStoreInstance { return bookmarkStoreInstance }
        var file = store.directoryURL.appendingPathComponent("bookmarks.json")
        #if DEBUG
        // `-dc-bookmarks-file <path>`: a seeded file for the 2,000-bookmark measures.
        if let path = OnboardingDebug.value(after: "-dc-bookmarks-file") { file = URL(fileURLWithPath: path) }
        // `-dc-seed-bookmarks <n>`: writes n bookmarks (host0 … host<n-1>.example.test) into the app's own temp directory, so
        // a real device can run the measure too (the test runner's files are not visible to the app there).
        if let count = OnboardingDebug.value(after: "-dc-seed-bookmarks").flatMap(Int.init) {
            file = FileManager.default.temporaryDirectory.appendingPathComponent("seeded-bookmarks.json")
            let seeded = (0..<count).map { Bookmark(url: "https://host\($0).example.test/page", title: "Saved page \($0)", addedAt: Date(timeIntervalSinceReferenceDate: Double($0))) }
            try? JSONEncoder().encode(seeded).write(to: file)
        }
        #endif
        let created = BookmarkStore(url: file)
        bookmarkStoreInstance = created
        return created
    }

    /// Queues `work` on the history store behind earlier index writes, off the main actor.
    private func enqueueHistoryIndex(_ work: @escaping @Sendable (HistoryStore) async -> Void) {
        let store = historyStore()
        let previous = historyIndexTail
        historyIndexTail = Task.detached(priority: .utility) {
            await previous?.value
            await work(store)
        }
    }

    /// The model of one History page. The first one after launch catches the index up with the live records
    /// (a launch whose `save()` has not run yet has no diff), so the list never opens on a stale index.
    func makeHistoryListModel() -> HistoryListModel {
        HistoryListModel(store: historyStore(), prepare: { [weak self] in
            guard let self else { return }
            runHistoryRetentionIfDue()
            await catchUpHistoryIndex()
        })
    }

    /// The first call after launch writes the diff of the live records (a launch whose `save()` has not run yet has
    /// none), then waits for the queue.
    private func catchUpHistoryIndex() async {
        if historyIndexTail == nil, !store.refusesSaves {
            enqueueHistoryIndex { [sessions = Array(sessions.values), runs = agentRuns, records = activities] in
                await $0.apply(HistoryIndex.items(sessions: sessions, runs: runs, activities: records))
            }
        }
        await flushHistoryIndex()
    }

    /// A history site by its host: the forum's name, else the host.
    func historySiteName(_ host: String) -> String {
        manageForums.first { HistoryHost.of($0.siteURL) == host }?.displayName ?? host
    }

    /// What Clear or the retention pass would delete in `from <= at < to`, counted on a current index: the recorder
    /// and the index queue are flushed first. Nil when the count failed.
    func historyClearPlan(from: Date, to: Date, kinds: HistoryClearPlan.Kinds = .all) async -> HistoryClearPlan? {
        await historyRecorder?.flush()
        await catchUpHistoryIndex()
        return await HistoryClearPlan.make(from: from, to: to, protected: protectedItemKeys(), kinds: kinds, store: historyStore())
    }

    /// Deletes what `plan` counted: the live records in memory (one `save()`), then the visits, item rows and archive
    /// files behind earlier index writes, so no older diff brings a row back. Kept, open, followed and running topics
    /// are checked again here. `pruning` (the retention pass) tells sync the records left this device rather than
    /// were deleted; `compacting` (Clear All) also vacuums the file. `record` is the one a killed clear left.
    func clearHistory(_ plan: HistoryClearPlan, compacting: Bool = false, pruning: Bool = false, record: URL? = nil) async {
        let plan = plan.excluding(protectedItemKeys().union(sessions.values.filter(\.kept).map { "s:" + $0.topicKey }))
        clearRecentlyClosed(with: plan, pruning: pruning, resumed: record != nil)
        // Also with nothing counted: most runs leave no item in History.
        let records = plan.kinds.contains(.ai) ? deleteTaskRecords(.range(from: plan.from, to: plan.to)) : nil
        // Nothing counted: no save, no index write.
        guard plan.count > 0 else {
            await records?.value
            record.map { try? FileManager.default.removeItem(at: $0) }
            return
        }
        let store = historyStore()
        // A retention pass needs no record: it runs again by itself.
        let record = record ?? (pruning ? nil : PendingHistoryClear(plan: plan, compacting: compacting).write(beside: store.url))
        if let record { ownClearRecords.insert(record.lastPathComponent) }
        let end = holdBackgroundTime(backgroundGrace, name: "clear history")
        defer { end() }
        var sessionIDs: [String] = []
        var doomedRuns = Set<UUID>(), doomedRecords = Set<UUID>()
        for key in plan.itemKeys {
            let id = String(key.dropFirst(2))
            switch key.prefix(2) {
            case "s:": sessionIDs.append(id)
            case "a:": UUID(uuidString: id).map { _ = doomedRuns.insert($0) }
            case "f:": UUID(uuidString: id).map { _ = doomedRecords.insert($0) }
            default: break
            }
        }
        let runs = agentRuns.filter { doomedRuns.contains($0.id) && $0.isFinished }
        // A retention pass that cannot record the eviction leaves everything for the next one.
        if pruning, !(cloudSync.notePruned(kind: .session, ids: sessionIDs.filter { sessions[$0] != nil })
            && cloudSync.notePruned(kind: .run, ids: runs.map(\.id.uuidString))) { return }
        if !pruning { cloudSync.noteDeleted(itemKeys: plan.itemKeys) }
        for id in sessionIDs {
            aiService.summarySections.drop(job: id)
            sessions.removeValue(forKey: id)
        }
        noteRemovedFromHistory(runs)
        agentRuns.removeAll { run in runs.contains { $0.id == run.id } }
        for record in activities where doomedRecords.contains(record.id) && record.type == .summary {
            aiService.summarySections.drop(job: record.topicKey)
        }
        activities.removeAll { doomedRecords.contains($0.id) && $0.status.isTerminal }
        save()
        // Only the item rows need the index queue's order; the visits go beside it, so opening History during a long
        // pass does not wait for them.
        enqueueHistoryIndex { await $0.deleteItems(keys: plan.itemKeys) }
        _ = await plan.deleteVisits(on: store)
        await flushHistoryIndex()
        await records?.value
        if compacting { await store.compact() }
        // A cancelled or failed pass keeps its record.
        let left = plan.kinds.contains(.pages) ? await store.contents(from: plan.from, to: plan.to)?.visits : 0
        historyClears += 1
        if left == 0, let record {
            // Not before state.json is without them: a kill would bring them back with nothing left to remove them.
            await self.store.flushed()
            try? FileManager.default.removeItem(at: record)
        }
    }

    /// Keep history: the retention pass, at most once a day and the first time the store is used after launch (a
    /// page record or History opening, never launch itself). Forever does nothing. Returns the pass it started.
    @discardableResult
    func runHistoryRetentionIfDue(now: Date = Date()) -> Task<Void, Never>? {
        if let last = lastHistoryRetentionPass, now.timeIntervalSince(last) < 86_400 { return nil }
        lastHistoryRetentionPass = now
        guard let cutoff = HistoryRetention.current().cutoff(now: now) else { return nil }
        // Background work: on a phone with few cores it must not compete with the main thread.
        return Task(priority: .utility) { [self] in
            if let plan = await historyClearPlan(from: .distantPast, to: cutoff) { await clearHistory(plan, pruning: true) }
        }
    }

    /// Settings › Keep history: stores the choice. With `deleting` (the person confirmed the alert) it also deletes
    /// what the limit covers: `counted` is the plan the alert showed, else (the count had failed) it is made again
    /// here. A failed or empty count says so; the choice is stored either way.
    func setHistoryRetention(_ retention: HistoryRetention, deleting: Bool = false, counted: HistoryClearPlan? = nil) async {
        UserDefaults.standard.set(retention.rawValue, forKey: HistoryRetention.defaultsKey)
        lastHistoryRetentionPass = Date()
        guard deleting, let cutoff = retention.cutoff(now: Date()) else { return }
        dropRecentlyClosed { $0.closedAt < cutoff }
        deleteTaskRecords(.range(from: .distantPast, to: cutoff))
        let fresh = counted == nil ? await historyClearPlan(from: .distantPast, to: cutoff) : nil
        guard let plan = counted ?? fresh else {
            presentError(String(localized: "History could not be read, so nothing was deleted."))
            return
        }
        if plan.count == 0 {
            presentError(String(localized: "Nothing is older than \(retention.rawValue) days, so nothing was deleted.", comment: "Keep history; the placeholder is the limit in days"))
            return
        }
        await clearHistory(plan, pruning: true)
    }

    /// Settings › Scripts › Keep old versions: stores the choice. `deleting` is the plan the alert counted: the person
    /// confirmed it, so exactly those versions go.
    func setScriptVersionRetention(_ retention: ScriptVersionRetention, deleting plan: ScriptVersionTrimPlan? = nil) {
        UserDefaults.standard.set(retention.rawValue, forKey: ScriptVersionRetention.defaultsKey)
        scriptStore.versionRetention = retention
        if let plan { scriptStore.trimVersions(plan) }
    }

    /// The index keys of topics Clear and retention never touch: the open topic, followed topics, and topics with
    /// queued or running work.
    /// An unfinished run or record is no history yet: its row is never counted or deleted.
    private func protectedItemKeys() -> Set<String> {
        Set(protectedTopicKeys().map { "s:" + $0 }
            + agentRuns.filter { !$0.isFinished }.map { "a:" + $0.id.uuidString }
            + activities.filter { !$0.status.isTerminal }.map { "f:" + $0.id.uuidString })
    }

    private func protectedTopicKeys() -> Set<String> {
        var protected = Set(watchedTopics.map(\.topicKey))
        for record in activities where !record.status.isTerminal { protected.insert(record.topicKey) }
        if let topicKey = currentTopic?.topicKey { protected.insert(topicKey) }
        return protected
    }

    /// Waits for the index writes queued so far (tests).
    func flushHistoryIndex() async {
        await historyIndexTail?.value
    }

    /// For the address bar's suggestions; nil when nothing is recorded (sample-page mode).
    fileprivate func historySuggestions() -> (any HistorySuggesting)? {
        Self.loadsOnlySamplePage ? nil : historyStore()
    }

    /// For the address bar's suggestions; nil in sample-page mode. Creating the store opens nothing.
    fileprivate func bookmarkSuggestions() -> (any BookmarkSuggesting)? {
        Self.loadsOnlySamplePage ? nil : bookmarkStore()
    }

    /// Asks for time to finish if the app leaves the foreground; call the result when done.
    private func holdBackgroundTime(_ grace: BackgroundGracing, name: String) -> @MainActor () -> Void {
        var task = UIBackgroundTaskIdentifier.invalid
        let end = { @MainActor in
            guard task != .invalid else { return }
            grace.end(task)
            task = .invalid
        }
        task = grace.begin(name: name) { MainActor.assumeIsolated(end) }
        return end
    }

    /// What is scheduled and the last visit must reach the disk before the app is suspended; the main thread
    /// only asks the system for the time. Writes are atomic: if it runs out, the old file stays whole.
    private func finishWritesInBackground() {
        let store = store, tabStateStore = tabStateStore, recentlyClosedStore = recentlyClosedStore, recorder = historyRecorder
        let end = holdBackgroundTime(saveGrace, name: "flush")
        Task {
            await recorder?.flush()
            await store.flushed()
            await tabStateStore.flushed()
            await recentlyClosedStore.flushed()
            end()
        }
    }

    /// The saved data could not be read before and can now: it wins whole, as a new model built from it, and this
    /// one stops. Nil otherwise (one comparison when nothing failed).
    func reloadedIfReadable() -> AppModel? {
        guard let reopened = store.reopenedIfReadable() else { return nil }
        pauseActiveWork()
        return AppModel(store: reopened)
    }

    /// At launch. Saved data that can't be read yet says nothing about who is new: the model built from it later asks again.
    func prepareRingTip() {
        guard store.loadFailure == nil else { return }
        router.prepareRingTip(isUpdate: settings.hasCompletedOnboarding)
    }

    func handleScenePhase(_ phase: ScenePhase) {
        if phase != .active { drafts.save() }
        switch phase {
        case .active:
            confirmationsReturned()
            refreshAppleIntelligenceStatus()
            voice.readRingFacts()
            drainSharedInbox()
            startWatchTimer()
            // API keys edited on another device arrive through iCloud
            // Keychain, which has no change notification on iOS (sync passes
            // re-read them too, but iCloud sync may be off).
            reloadProviderKeysFromKeychain()
            let stale = lastWatchCheck.map {
                Date().timeIntervalSince($0) >= Self.watchInterval
            } ?? true
            if stale {
                Task { [weak self] in await self?.checkWatchedTopics(reason: .foreground) }
            }
            Task { [weak self] in await self?.refreshNotificationAuthorization() }
            workEnteredForeground()
            runNoticesReturned()
            // After the inbox has started: where the launch lands.
            applyLaunchRuleIfNeeded()
            if !Self.loadsOnlySamplePage, !Self.isRunningTests {
                Task { [weak self] in
                    guard let self else { return }
                    await self.scriptImporter.checkForegroundUpdatesIfDue(
                        enabled: self.settings.checkScriptUpdatesEnabled
                    )
                }
            }
        case .inactive:
            confirmationsLeft()
            // Coalesced edits must not be lost if the app is closed next. Only scheduled: Control Center
            // and the app switcher must not wait for the disk.
            savePendingChanges()
        case .background:
            confirmationsLeft()
            savePendingChanges()
            finishWritesInBackground()
            // Live voice holds the microphone and WebSocket open; end it when leaving the foreground.
            voice.end()
            watchTimer?.cancel()
            watchTimer = nil
            if !watchedTopics.isEmpty { WatchBackgroundRefresh.schedule() }
            podcast.player.savePosition()
            // Summaries, chats and Ask the forum finish if they can in the
            // time the system gives, else pause until the app is back.
            runNoticesLeft()
            workEnteredBackground()
        @unknown default:
            break
        }
        cloudSync.handleScenePhase(phase)
    }

    func requestNotificationAuthorization() {
        Task { [weak self] in await self?.askForNotifications() }
    }

    func askForNotifications() async {
        notificationsAuthorized = await notifier.requestAuthorization()
    }

    private func refreshNotificationAuthorization() async {
        let authorized = await notifier.isAuthorized()
        if notificationsAuthorized != authorized {
            notificationsAuthorized = authorized
        }
    }

    private func startWatchTimer() {
        watchTimer?.cancel()
        watchTimer = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(Self.watchInterval))
                guard !Task.isCancelled else { return }
                await self?.checkWatchedTopics(reason: .foreground)
            }
        }
    }

    func setInstructions(_ instructions: String, topicKey: String) {
        guard var session = sessions[topicKey] else { return }
        session.instructions = instructions
        session.updatedAt = Date()
        sessions[topicKey] = session
        save()
    }

    /// Instructions for a topic: its own when set, otherwise the global ones.
    func effectiveInstructions(for topicKey: String) -> String {
        PromptBuilder.effectiveInstructions(
            topic: sessions[topicKey]?.instructions ?? "",
            global: settings.systemPrompt
        )
    }

    func pullTopic() {
        guard let topic = currentTopic else {
            presentError(AssistantError.noTopic.localizedDescription)
            return
        }
        if activities.contains(where: {
            $0.topicKey == topic.topicKey && $0.type == .pull && !$0.status.isTerminal
        }) {
            panelRoute = .history
            return
        }
        guard activeTaskCount < 50 else {
            presentError(String(localized: "The task queue is full. Cancel or wait for an existing task."))
            return
        }

        let selection = settings.assistantModel
        let record = WorkRecord(
            type: .pull,
            siteURL: topic.siteURL,
            topicID: topic.topicID,
            title: topic.title,
            url: topic.url,
            provider: selection.provider,
            model: selection.model
        )
        activities.insert(record, at: 0)
        save()
        launch(recordID: record.id)
    }

    func cancel(record: WorkRecord) {
        runningTasks[record.id]?.task.cancel()
        runningTasks.removeValue(forKey: record.id)
        summaryFeeds.removeValue(forKey: record.id)?.cancel()
        streams.remove(record.id)
        progress.remove(record.id)
        if record.type == .summary { aiService.summarySections.drop(job: record.topicKey) }
        Task {
            await limiter.cancel(workID: record.id)
        }
        mutateRecord(record.id) {
            $0.status = .cancelled
            $0.statusText = String(localized: "Cancelled", comment: "Status of AI work the user cancelled")
            $0.completedAt = Date()
        }
        resumeRecordWaiters(record.id, with: activities.first { $0.id == record.id })
        save()
    }

    /// Delete from History: a record in progress is cancelled first.
    func removeActivity(id: UUID) {
        if let record = activities.first(where: { $0.id == id }), !record.status.isTerminal {
            cancel(record: record)
        }
        deleteActivity(id: id)
    }

    func deleteActivity(id: UUID) {
        guard let record = activities.first(where: { $0.id == id }),
              record.status.isTerminal
        else {
            return
        }
        if record.type == .summary { aiService.summarySections.drop(job: record.topicKey) }
        activities.removeAll { $0.id == id }
        save()
    }

    func open(record: WorkRecord) {
        if record.type == .agent, let runID = agentRunID(for: record) {
            openAgentRun(id: runID)
            return
        }
        dismissHistoryIfNeeded()
        showDrawerSummary(topicKey: record.topicKey)
        assistantMode = .summary
        browser.load(record.url)
        panelRoute = .topic
        stepDownDrawerIfShown()
    }

    func open(session: TopicSession) {
        dismissHistoryIfNeeded()
        // Opening a saved summary from History asks for it: show it again (WUKO-134).
        showDrawerSummary(topicKey: session.topicKey)
        assistantMode = .summary
        browser.load(session.url)
        panelRoute = .topic
        stepDownDrawerIfShown()
    }

    func dismissHistoryIfNeeded() {
        if router.item == .expanded(.history) {
            router.item = nil
        }
    }

    private func dismissSettingsIfNeeded() {
        if requestedSettingsPage != nil { requestedSettingsPage = nil }
        if router.item == .expanded(.settings) { router.item = nil }
        #if DEBUG
        if case .debugSettings = router.item { router.item = nil }
        #endif
    }

    func stepDownDrawerIfShown() {
        if router.usesDrawer, router.drawerPhase.isPresented, router.drawerDetent == .large {
            router.drawerDetent = .medium
        }
    }

    func setKept(_ kept: Bool, topicKey: String) {
        guard var session = sessions[topicKey] else { return }
        session.kept = kept
        session.updatedAt = Date()
        sessions[topicKey] = session
        save()
    }

    func deleteSession(topicKey: String) {
        guard !activities.contains(where: {
            $0.topicKey == topicKey && !$0.status.isTerminal
        }) else {
            presentError(String(localized: "Cancel this topic’s active tasks before deleting it."))
            return
        }
        aiService.summarySections.drop(job: topicKey)
        sessions.removeValue(forKey: topicKey)
        historyArchive.delete(key: "s:" + topicKey)
        save()
    }

    /// Persists settings (API keys to the key store, the rest to the
    /// snapshot). Coalesced: views call this on every slider step, and every
    /// settings change schedules it anyway, so the write happens once the
    /// edits pause (`settingsSaveDelay`), when the app leaves the foreground,
    /// or with the next data save — whichever comes first.
    func saveSettings() {
        settingsSaveTask?.cancel()
        scheduleSave(after: settingsSaveDelay)
    }

    /// A page a read fetched: one write at most every `pageSaveDelay`. A pause, any other save and leaving
    /// the app write it sooner.
    private func saveFetchedPage() {
        if settingsSaveTask == nil { scheduleSave(after: pageSaveDelay) }
    }

    private func scheduleSave(after delay: Duration) {
        settingsSaveTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            self?.save()
        }
    }

    /// Writes coalesced settings edits and waits until the snapshot is on
    /// disk (background tasks, a settings form closing, tests).
    func flushPendingSaves() {
        savePendingChanges()
        store.flush()
        tabStateStore.flush()
        recentlyClosedStore.flush()
    }

    private func savePendingChanges() {
        if settingsSaveTask != nil || tabs.exportState() != lastPersistedTabsState { save() }
    }

    /// Writes API keys that changed since the last write; returns false (and
    /// reports) when the key store refuses one.
    @discardableResult
    private func persistChangedAPIKeys() -> Bool {
        #if DEBUG
        if suppressesPersistence { return true }
        #endif
        for provider in AIProvider.allCases {
            let key = settings.configuration(for: provider).apiKey
            guard persistedAPIKeys[provider] != key else { continue }
            do {
                try keyStore.set(key, for: provider)
                persistedAPIKeys[provider] = key
            } catch {
                presentError(error.localizedDescription)
                return false
            }
        }
        return true
    }

    /// Reacts to any settings edit (Settings, favorites, onboarding, reset).
    private func settingsDidChange(from old: AppSettings) {
        guard old != settings else { return }
        for provider in AIProvider.allCases {
            let oldConfiguration = old.configuration(for: provider)
            let newConfiguration = settings.configuration(for: provider)
            let endpointChanged = oldConfiguration.baseURL != newConfiguration.baseURL
            guard endpointChanged || oldConfiguration.apiKey != newConfiguration.apiKey else { continue }
            // Results of a test or model load for the old configuration are stale.
            connectionTestGeneration[provider, default: 0] &+= 1
            modelDiscoveryGeneration[provider, default: 0] &+= 1
            providerChecks[provider] = nil
            if discoveredModels[provider] != nil { discoveredModels[provider] = nil }
        }
        if let role = needsProviderSetup, isProviderReady(for: role) { needsProviderSetup = nil }
        contentBlockingSettingsDidChange(from: old)
        voiceLog.isRecording = settings.agentDeveloperMode
        voiceLog.holdsSound = settings.agentDeveloperMode && settings.keepsVoiceMissSound
        let currentLinkSettings = linkSettings
        for tab in tabs.tabs {
            tab.browser.linkSettings = currentLinkSettings
        }
        systemSettingsDidChange(from: old)
        let hadVoiceKey = !old.configuration(for: .gemini).apiKey.isEmpty || !old.configuration(for: .vertexAI).apiKey.isEmpty
        let hasVoiceKey = !settings.configuration(for: .gemini).apiKey.isEmpty || !settings.configuration(for: .vertexAI).apiKey.isEmpty
        if !hadVoiceKey, hasVoiceKey, !settings.voiceEnabled {
            settings.voiceEnabled = true
        }
        if old.voiceEnabled, !settings.voiceEnabled {
            voice.end()
            voice.endRest()
        }
        if old.browserScriptsEnabled != settings.browserScriptsEnabled,
           scriptStore.isGlobalEnabled != settings.browserScriptsEnabled {
            scriptStore.isGlobalEnabled = settings.browserScriptsEnabled
        }
        if old.agentPageToolsEnabled != settings.agentPageToolsEnabled {
            for tab in tabs.tabs where tab.pageToolBridge.isEnabled != settings.agentPageToolsEnabled {
                tab.pageToolBridge.isEnabled = settings.agentPageToolsEnabled
            }
        }
        refreshAppleIntelligenceStatus()
        saveSettings()
    }

    /// Resets preferences; onboarding progress is not a preference and stays.
    /// Work already running keeps the provider it started with; queued work
    /// starts with the defaults (and fails clearly without a key).
    ///
    /// "Sync API keys" stays as it is: it says where this device's keys live,
    /// and the reset deletes them there. (Switching it back on would adopt the
    /// iCloud Keychain keys again, so a reset with it off would bring keys
    /// back on the next pass or launch; switching it on first would delete
    /// the synced keys on every device.)
    func resetSettings() {
        var fresh = AppSettings()
        fresh.hasCompletedOnboarding = settings.hasCompletedOnboarding
        fresh.acceptedTermsVersion = settings.acceptedTermsVersion
        fresh.syncAPIKeys = settings.syncAPIKeys
        fresh.aiConsent = settings.aiConsent
        fresh.voiceConsent = settings.voiceConsent
        settings = fresh
        discoveredModels = [:]
        providerChecks = [:]
        save()
        // A clean start for Spotlight too: rebuilt from the saved topics.
        resetSpotlightIndex()
    }

    /// Ends the walkthrough (first run or replay). Browsing, the Assistant,
    /// and running work are left as they are.
    func completeOnboarding() {
        settings.hasCompletedOnboarding = true
        save()
    }

    /// Loads `provider`'s models into `discoveredModels[provider]`. A result
    /// that arrives after that provider's base URL or key changed (or after a
    /// newer load started) is dropped and reported as `.stale`.
    @discardableResult
    func discoverModels(provider: AIProvider) async -> ProviderCheckResult {
        modelDiscoveryGeneration[provider, default: 0] &+= 1
        let generation = modelDiscoveryGeneration[provider]
        let configuration = settings.configuration(for: provider)
        #if DEBUG
        if AssistantDebug.isActive,
           configuration.apiKey == "sample-key",
           configuration.baseURL == provider.defaultBaseURL {
            let models = AssistantDebug.sampleModels(for: provider)
            discoveredModels[provider] = models
            return .success
        }
        #endif
        do {
            let models = try await aiService.discoverModels(configuration: configuration, provider: provider)
            guard generation == modelDiscoveryGeneration[provider] else { return .stale }
            discoveredModels[provider] = models
            return .success
        } catch AssistantError.http(404, _) {
            guard generation == modelDiscoveryGeneration[provider] else { return .stale }
            discoveredModels[provider] = []
            return .success
        } catch {
            guard generation == modelDiscoveryGeneration[provider] else { return .stale }
            return .failure(Self.modelDiscoveryFailureMessage(for: error, provider: provider))
        }
    }

    private static func modelDiscoveryFailureMessage(for error: Error, provider: AIProvider) -> String {
        if let assistantError = error as? AssistantError,
           case .http(let status, let detail) = assistantError {
            if (status == 401 || status == 403) && provider.requiresAPIKey {
                return String(
                    localized: "The key was refused (\(status)). Check it above.",
                    comment: "Provider settings › Models: API key refused with HTTP 401 or 403; placeholder is the HTTP status code"
                )
            }
            if let extracted = extractedJSONErrorMessage(from: detail) {
                return AssistantError.http(status, extracted).localizedDescription
            }
        }
        return error.localizedDescription
    }

    private static func extractedJSONErrorMessage(from raw: String) -> String? {
        guard let data = raw.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return nil }
        if let nested = (json["error"] as? [String: Any])?["message"] as? String {
            let trimmed = nested.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        if let direct = json["message"] as? String {
            let trimmed = direct.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        return nil
    }

    /// Tests `provider` with its key and address. A result for a
    /// configuration the user has since changed (or superseded by a newer
    /// test of it) is `.stale` and leaves the status alone.
    @discardableResult
    func testConnection(provider: AIProvider) async -> ProviderCheckResult {
        var configuration = settings.configuration(for: provider)
        if provider != .vertexAI { configuration.model = "" }
        return await runConnectionTest(configuration: configuration, provider: provider)
    }

    /// Tests the provider and model a role uses. Stale also when the role's
    /// selection changed meanwhile.
    @discardableResult
    func testConnection(for role: ModelRole = .assistant) async -> ProviderCheckResult {
        let selection = settings.model(for: role)
        let configuration = settings.configuration(for: role)
        return await runConnectionTest(
            configuration: configuration,
            provider: selection.provider,
            role: (role, selection),
            isStillCurrent: { settings.model(for: role) == selection }
        )
    }

    func isTestingConnection(for provider: AIProvider) -> Bool {
        guard let active = activeConnectionTestGeneration[provider] else { return false }
        return active == connectionTestGeneration[provider]
    }

    func isTestingConnection(for role: ModelRole) -> Bool {
        guard let active = activeRoleConnectionTests[role] else { return false }
        return active.selection == settings.model(for: role)
            && active.generation == activeConnectionTestGeneration[active.provider]
            && isTestingConnection(for: active.provider)
    }

    private func runConnectionTest(
        configuration: ProviderConfiguration,
        provider: AIProvider,
        role: (ModelRole, ModelSelection)? = nil,
        isStillCurrent: () -> Bool = { true }
    ) async -> ProviderCheckResult {
        connectionTestGeneration[provider, default: 0] &+= 1
        let generation = connectionTestGeneration[provider, default: 0]
        activeConnectionTestGeneration[provider] = generation
        if let (targetRole, selection) = role {
            activeRoleConnectionTests[targetRole] = (provider, generation, selection)
        }
        defer {
            if activeConnectionTestGeneration[provider] == generation {
                activeConnectionTestGeneration[provider] = nil
            }
            if let (targetRole, _) = role, let active = activeRoleConnectionTests[targetRole],
               active.provider == provider, active.generation == generation {
                activeRoleConnectionTests[targetRole] = nil
            }
        }
        do {
            try await aiService.testConnection(configuration: configuration, provider: provider)
            guard generation == connectionTestGeneration[provider], isStillCurrent() else { return .stale }
            return .success
        } catch {
            guard generation == connectionTestGeneration[provider], isStillCurrent() else { return .stale }
            return .failure(error.localizedDescription)
        }
    }

    func configurationBinding(for provider: AIProvider) -> ProviderConfiguration {
        settings.configuration(for: provider)
    }

    func setConfiguration(_ configuration: ProviderConfiguration, for provider: AIProvider) {
        settings.setConfiguration(configuration, for: provider)
    }

    #if DEBUG
    /// The forum the UI-test seeds belong to.
    private static let uiTestSiteURL = "https://meta.discourse.org"
    private static let uiTestForumName = "Discourse Meta"

    private func seedUITestSession() {
        guard let url = URL(
            string: "https://meta.discourse.org/t/ui-test-topic/999999"
        ) else {
            return
        }
        let topic = ForumTopic(
            siteURL: Self.uiTestSiteURL,
            topicID: "999999",
            url: url,
            title: "Responsive UI test topic"
        )
        var session = TopicSession(
            siteURL: topic.siteURL,
            topicID: topic.topicID,
            url: topic.url,
            title: topic.title
        )
        session.seedSource("Sample forum source for UI verification.")
        session.summary = """
        # Card Strategy

        The discussion recommends **comparing annual fees** before applying.

        ## Key points

        - Review the welcome offer.
        - Confirm the spending requirement.

        > Keep screenshots of the offer terms.

        | Option | Reward |
        | --- | --- |
        | Sample card | 4x points |

        ```text
        Verify before applying
        ```
        """
        session.history = [
            ChatMessage(role: .user, content: "What is the main recommendation?"),
            ChatMessage(
                role: .assistant,
                content: "Compare the **full offer terms** before applying."
            )
        ]
        session.totalPosts = 12
        session.summaryPostCount = 12
        session.summaryUpdatedAt = Date()
        session.chatUpdatedAt = Date()
        currentTopic = topic
        seededPageContext = PageContext(
            url: topic.url,
            site: .discourse,
            siteURL: topic.siteURL,
            forumName: Self.uiTestForumName,
            topic: topic,
            state: .topic
        )
        sessions[topic.topicKey] = session
    }

    /// Replaces the in-memory data with a DEBUG seed (screenshots; see
    /// AppModel+Assistant.swift). Nothing is saved unless the user acts.
    func applyDebugSeed(_ seed: AssistantDebugSeed) {
        forums = seed.forums
        sessions = Dictionary(
            seed.sessions.map { ($0.topicKey, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        activities = seed.activities
        agentRuns = seed.agentRuns
        watchedTopics = seed.watchedTopics
        currentTopic = seed.currentTopic
        currentSiteURL = seed.currentForum?.siteURL
        seededPageContext = seed.pageContext
        // No automatic watch check (network, summary refresh) for the seed.
        lastWatchCheck = Date()
    }

    /// Advances a seeded running record (DEBUG sample only), the way a real
    /// job would: progress moves forward only.
    func debugAdvanceSample(recordID: UUID, progress: Double, statusText: String? = nil) {
        guard let current = activities.first(where: { $0.id == recordID }),
              current.status == .running
        else { return }
        self.progress.advance(recordID, to: progress)
        if let statusText, statusText != current.statusText {
            mutateRecord(recordID) { $0.statusText = statusText }
        }
    }

    private func seedUITestManageSession() {
        guard let deleteURL = URL(
            string: "https://meta.discourse.org/t/ui-test-delete/999997"
        ),
        let keepURL = URL(
            string: "https://meta.discourse.org/t/ui-test-keep/999998"
        ) else {
            return
        }

        let now = Date()
        var deleteSession = TopicSession(
            siteURL: Self.uiTestSiteURL,
            topicID: "999997",
            url: deleteURL,
            title: "Swipe test delete summary"
        )
        deleteSession.summary = "# Summary\n\nDelete this saved summary."
        deleteSession.totalPosts = 1
        deleteSession.summaryPostCount = 1
        deleteSession.summaryUpdatedAt = now

        var keepSession = TopicSession(
            siteURL: Self.uiTestSiteURL,
            topicID: "999998",
            url: keepURL,
            title: "Swipe test keep summary"
        )
        keepSession.summary = "# Summary\n\nKeep this saved summary."
        keepSession.totalPosts = 1
        keepSession.summaryPostCount = 1
        keepSession.summaryUpdatedAt = now

        var recent = WorkRecord(
            type: .summary,
            siteURL: Self.uiTestSiteURL,
            topicID: "999997",
            title: "Swipe test recent activity",
            url: deleteURL,
            provider: .openAI,
            model: "test-model"
        )
        // A failed record is what History lists of finished work (completed ones are not history).
        recent.status = .failed
        recent.statusText = "Failed"
        recent.error = "The model did not answer"
        recent.completedAt = now

        sessions = [
            deleteSession.topicKey: deleteSession,
            keepSession.topicKey: keepSession
        ]
        activities = [recent]
        currentTopic = nil
    }
    #endif

    private func launch(recordID: UUID) {
        guard runningTasks[recordID] == nil else { return }
        let token = UUID()
        let task = Task { [weak self] in
            guard let self else { return }
            defer { self.jobEnded(recordID: recordID, token: token) }
            guard let record = self.activities.first(where: { $0.id == recordID }) else {
                return
            }
            guard await self.limiter.acquire(
                topicID: record.topicKey,
                workID: record.id
            ) else {
                return
            }
            defer {
                Task { await self.limiter.release(workID: record.id) }
            }
            guard !Task.isCancelled else { return }
            await self.run(recordID: recordID, token: token)
        }
        runningTasks[recordID] = (token, task)
    }

    /// The task `token` launched is still the record's: not cancelled or
    /// paused (and maybe launched again since).
    private func isCurrentLaunch(_ recordID: UUID, token: UUID) -> Bool {
        runningTasks[recordID]?.token == token
    }

    /// A job's task is done (finished, failed, cancelled or paused).
    private func jobEnded(recordID: UUID, token: UUID) {
        // A paused job launched again has a new task: leave that one.
        if isCurrentLaunch(recordID, token: token) { runningTasks.removeValue(forKey: recordID) }
        // Nothing runs any more (finished or paused): the grace period is
        // not needed.
        endBackgroundWorkIfIdle()
        let current = activities.first { $0.id == recordID }
        if current == nil || current?.status.isTerminal == true {
            resumeRecordWaiters(recordID, with: current)
        }
    }

    // MARK: Background

    /// The app left the foreground: running work and Agent runs go on for the
    /// grace period the system gives, then queued work pauses (`pauseActiveWork`)
    /// and a run's cut request is sent again on return.
    private func workEnteredBackground() {
        guard !runningTasks.isEmpty || !tabs.runningTabIDs.isEmpty, backgroundWork == nil else { return }
        let id = backgroundGrace.begin(name: "WukongMind work") { [weak self] in
            // On the main thread; the task must end before the handler returns.
            MainActor.assumeIsolated {
                self?.pauseActiveWork()
                self?.runsPaused()
                self?.endBackgroundWork()
            }
        }
        if id == .invalid {
            pauseActiveWork()
            runsPaused()
        } else {
            backgroundWork = id
        }
    }

    /// Back in the foreground: paused work starts again.
    private func workEnteredForeground() {
        endBackgroundWork()
        // At launch, `restorePendingTasksIfNeeded` (once the UI is up) does it.
        guard didRestoreTasks else { return }
        for record in activities where record.status == .queued && runningTasks[record.id] == nil {
            mutateRecord(record.id) { $0.statusText = WorkRecord.waitingStatusText }
            launch(recordID: record.id)
        }
    }

    private func endBackgroundWorkIfIdle() {
        if runningTasks.isEmpty, tabs.runningTabIDs.isEmpty { endBackgroundWork() }
    }

    private func endBackgroundWork() {
        guard let id = backgroundWork else { return }
        backgroundWork = nil
        backgroundGrace.end(id)
    }

    /// Puts every queued or running job back in the queue, as a relaunch
    /// would (the pages it read are kept): the grace period ended, or a
    /// job's request failed because the app is in the background. On disk
    /// before the app is suspended.
    func pauseActiveWork() {
        for record in activities where !record.status.isTerminal {
            pause(recordID: record.id)
        }
        save()
        store.flush()
    }

    private func pause(recordID: UUID) {
        runningTasks[recordID]?.task.cancel()
        runningTasks.removeValue(forKey: recordID)
        summaryFeeds.removeValue(forKey: recordID)?.cancel()
        streams.remove(recordID)
        progress.remove(recordID)
        Task { await limiter.cancel(workID: recordID) }
        mutateRecord(recordID) {
            $0.status = .queued
            $0.statusText = String(localized: "Paused until WukongMind is open again", comment: "Status of AI work stopped because the app went to the background; it continues when the app is opened")
        }
    }

    /// The settings a job runs with, taken when it starts (not when it was
    /// queued): the provider, model and key selected at that moment, and the
    /// limits and instructions then. Edits made while it runs apply to the
    /// next job. Agent step and topic budgets can still be lowered mid-run.
    ///
    /// Queued work (summaries and pulls) runs with the assistant model.
    private func runSettings(for record: WorkRecord) -> RunSettings {
        runSettings(
            role: .assistant,
            topicKey: record.topicKey,
            batchLimit: record.batchLimit
        )
    }

    /// The same snapshot for work outside the queue.
    func runSettings(role: ModelRole, topicKey: String, batchLimit: Int? = nil) -> RunSettings {
        let resolved = { (role: ModelRole) -> RunSettings.Model in
            let provider = self.selection(for: role).provider
            return RunSettings.Model(
                provider: provider,
                configuration: RunSettings.resolvingAppleIntelligence(
                    self.settings.configuration(for: role),
                    provider: provider,
                    status: self.appleIntelligenceStatus
                )
            )
        }
        let main = resolved(role)
        return RunSettings(
            provider: main.provider,
            configuration: main.configuration,
            summarizer: role == .assistant ? main : resolved(.assistant),
            batchLimit: batchLimit ?? settings.summaryBatchLimit,
            contextLimit: settings.forumContextLimit,
            topicInstructions: effectiveInstructions(for: topicKey),
            globalInstructions: settings.systemPrompt,
            forumRequestPace: settings.forumRequestPace,
            forumRateLimitingEnabled: settings.forumRateLimitingEnabled
        )
    }

    /// The job is still wanted: not cancelled, and its record was not
    /// cancelled or deleted (cancel, clear data, remove forum) meanwhile.
    private func isLive(_ recordID: UUID) -> Bool {
        !Task.isCancelled && activities.first(where: { $0.id == recordID })?.status == .running
    }

    /// Call after every await, before writing results back.
    private func ensureLive(_ recordID: UUID) throws {
        guard isLive(recordID) else { throw CancellationError() }
    }

    /// Runs a job. `token`: its launch; a task of a paused job still
    /// unwinding must not touch the record a newer launch is running.
    private func run(recordID: UUID, token: UUID) async {
        guard var record = activities.first(where: { $0.id == recordID }),
              record.status == .queued
        else {
            return
        }
        // Topic chat and the old Research loop are gone: a chat or Research
        // record saved by an older version never runs.
        if record.type == .chat || record.type == .agent {
            mutateRecord(recordID) {
                $0.status = .cancelled
                $0.statusText = String(localized: "Cancelled", comment: "Status of AI work the user cancelled")
                $0.completedAt = Date()
            }
            save()
            return
        }
        let context = runSettings(for: record)
        // Recorded so Manage and the saved summary show what actually ran.
        record.provider = context.provider
        record.model = context.configuration.model
        // A restored record starts over; progress then only moves forward.
        progress.remove(recordID)
        mutateRecord(recordID) {
            $0.status = .running
            $0.statusText = String(localized: "Reading responses…", comment: "Status while downloading a topic's replies")
            $0.startedAt = Date()
            $0.provider = context.provider
            $0.model = context.configuration.model
        }
        save()

        do {
            if record.type != .pull {
                try context.requireReadyProvider()
                let authorize = AIConsentAuthorization.authorize ?? { [weak self] provider, baseURL in
                    guard let self else { throw AssistantError.aiConsentRequired(provider) }
                    try await self.authorizeSending(
                        to: provider,
                        baseURL: baseURL,
                        mayAsk: record.origin == .user,
                        whileAsking: {
                            self.mutateRecord(recordID) {
                                $0.statusText = AIConsentAuthorization.waitingStatusText(for: provider)
                            }
                        }
                    )
                }
                try await authorize(context.provider, context.configuration.baseURL)
            }
            switch record.type {
            case .summary:
                try await runSummary(recordID: recordID, record: record, context: context)
            case .pull:
                try await runPull(recordID: recordID, record: record, context: context)
            case .chat, .agent:
                break
            }
            // Finished after it was cancelled (a provider that ignores
            // cancellation): it stays cancelled.
            try ensureLive(recordID)
            mutateRecord(recordID) {
                $0.status = .completed
                $0.statusText = String(localized: "Completed", comment: "Status of finished AI work")
                $0.completedAt = Date()
            }
            if record.type == .summary { aiService.summarySections.drop(job: record.topicKey) }
        } catch is CancellationError {
            // A paused job is back in the queue (or already running again):
            // it stays there. `cancel(record:)` wrote its own status.
            if isCurrentLaunch(recordID, token: token),
               activities.first(where: { $0.id == recordID })?.status == .running {
                mutateRecord(recordID) {
                    $0.status = .cancelled
                    $0.statusText = String(localized: "Cancelled", comment: "Status of AI work the user cancelled")
                    $0.completedAt = Date()
                }
            }
        } catch where backgroundWork != nil && isLive(recordID) && NetworkFailure.isUnreachable(error) {
            // The system cut the connection in the background: it waits for
            // the app to come back instead of failing.
            pause(recordID: recordID)
        } catch where !isLive(recordID) {
            // Cancelled or deleted meanwhile; its request failing is expected.
            if isCurrentLaunch(recordID, token: token),
               activities.first(where: { $0.id == recordID })?.status == .running {
                mutateRecord(recordID) {
                    $0.status = .cancelled
                    $0.statusText = String(localized: "Cancelled", comment: "Status of AI work the user cancelled")
                    $0.completedAt = Date()
                }
            }
        } catch {
            mutateRecord(recordID) {
                $0.status = .failed
                $0.statusText = String(localized: "Failed", comment: "Status of AI work that failed")
                $0.error = error.localizedDescription
                $0.completedAt = Date()
            }
            // Work the app started by itself shows its failure in Activity.
            if record.origin == .user, !error.isAIConsentError { presentError(error.localizedDescription) }
        }
        if isCurrentLaunch(recordID, token: token) {
            streams.remove(recordID)
            progress.remove(recordID)
        }
        capActivities()
        pruneSessions()
        save()
    }

    /// Keeps the newest 100 work records. A failed record that leaves keeps its row in the AI item index, archived.
    func capActivities() {
        let newestFirst = activities.sorted { $0.createdAt > $1.createdAt }
        let evicted = newestFirst.dropFirst(100).compactMap(HistoryIndex.item)
        if !evicted.isEmpty { enqueueHistoryIndex { await $0.archive(evicted) } }
        activities = Array(newestFirst.prefix(100))
    }

    private func runPull(recordID: UUID, record: WorkRecord, context: RunSettings) async throws {
        guard let adapter = adapter(for: record.siteURL) else { throw AssistantError.noForum }
        var session = sessions[record.topicKey] ?? TopicSession(
            siteURL: record.siteURL,
            topicID: record.topicID,
            url: record.url,
            title: record.title
        )
        let fetch = try await fetchTopicPages(of: session, adapter: adapter, recordID: recordID, pace: context.forumRequestPace, isPaced: context.forumRateLimitingEnabled) { progress in
            await self.updateFetchProgress(recordID: recordID, progress: progress)
        }

        // Cancelled (or its forum's data deleted) while the page fetch was
        // finishing: do not write the session back.
        try ensureLive(recordID)
        session = sessions[record.topicKey] ?? session
        let now = Date()
        session.apply(fetch, at: now)
        session.updatedAt = now
        sessions[record.topicKey] = session
        save()
        progress.advance(recordID, to: 1)
    }

    #if DEBUG
    private var fakeSummaryRuns = 0
    #endif

    private func runSummary(recordID: UUID, record: WorkRecord, context: RunSettings) async throws {
        #if DEBUG
        if AssistantDebug.has("-dc-fake-summary") {
            // `-dc-fake-summary-fails`: fails until Retry (`regenerate`).
            if AssistantDebug.has("-dc-fake-summary-fails"), record.regenerate != true {
                throw AssistantError.missingConfiguration("The sample summary failed on purpose.")
            }
            // `-dc-fake-summary-slow`: holds at 7% with the first sentence streamed until Cancel.
            // `-dc-fake-summary-slow-rerun`: only from the second run on (the first one finishes a card).
            fakeSummaryRuns += 1
            if AssistantDebug.has("-dc-fake-summary-slow") || (AssistantDebug.has("-dc-fake-summary-slow-rerun") && fakeSummaryRuns > 1) {
                streams.start(recordID)
                streams.append("## Summary\n\nThe sample thread is being summarized.", to: recordID)
                progress.advance(recordID, to: 0.07)
                try await Task.sleep(for: .seconds(3600))
                return
            }
            try await runFakeSummary(recordID: recordID, record: record)
            return
        }
        #endif
        guard let adapter = adapter(for: record.siteURL) else { throw AssistantError.noForum }
        var session = sessions[record.topicKey] ?? TopicSession(
            siteURL: record.siteURL,
            topicID: record.topicID,
            url: record.url,
            title: record.title
        )
        let tracker = SummaryProgressTracker(
            cachedPages: session.rawPages.count,
            inputCharacters: session.source.count,
            previousSummaryCharacters: session.hasSummary ? session.summary.count : nil
        )
        let feed = startSummaryFeed(recordID: recordID, tracker: tracker)
        defer { stopSummaryFeed(recordID, feed) }
        let fetch = try await fetchTopicPages(of: session, adapter: adapter, recordID: recordID, pace: context.forumRequestPace, isPaced: context.forumRateLimitingEnabled) { progress in
            await self.updateFetchProgress(recordID: recordID, progress: progress)
        }

        // Cancelled (or its forum's data deleted) while the page fetch was
        // finishing: do not write the session back.
        try ensureLive(recordID)
        session = sessions[record.topicKey] ?? session
        let now = Date()
        session.apply(fetch, at: now)
        session.updatedAt = now
        sessions[record.topicKey] = session
        save()

        if fetch.unchanged,
           record.regenerate != true,
           session.hasSummary,
           session.summaryPostCount == fetch.totalPosts {
            mutateRecord(recordID) {
                $0.statusText = String(localized: "Saved summary already includes every reply.")
            }
            feed.finish()
            return
        }

        mutateRecord(recordID) {
            $0.statusText = fetch.newPosts > 0 && session.hasSummary
                ? String(localized: "Updating summary with \(fetch.newPosts) new posts…", comment: "Status while a saved summary is updated with the topic's new replies")
                : String(localized: "Generating summary…")
        }
        let content = fetch.content
        feed.setInputCharacters(content.count)
        streams.start(recordID)
        let summary = try await SummarySectionCache.$job.withValue(record.topicKey) {
            try await aiService.generateSummary(
                content: content,
                configuration: context.configuration,
                provider: context.provider,
                customPrompt: context.topicInstructions,
                discussion: adapter.discussion,
                batchLimit: context.batchLimit,
                onDelta: { delta in
                    // Deltas of a cancelled job must not recreate its stream.
                    guard self.isLive(recordID) else { return }
                    self.streams.append(delta, to: recordID)
                },
                onProgress: { feed.handle($0) }
            )
        }

        try ensureLive(recordID)
        feed.finish()
        session = sessions[record.topicKey] ?? session
        session.summary = summary
        session.summaryPostCount = fetch.totalPosts
        session.provider = context.provider
        session.model = context.configuration.model
        let finishedAt = Date()
        session.summaryUpdatedAt = finishedAt
        session.updatedAt = finishedAt
        sessions[record.topicKey] = session
    }

    #if DEBUG
    /// `-dc-fake-summary`: a summary run that reads nothing and calls no AI.
    /// It streams the sample summary (with `#N` citations) one section at a
    /// time, then saves it as the open topic's summary.
    private func runFakeSummary(recordID: UUID, record: WorkRecord) async throws {
        let text = SampleContent.current.tipsSummary
        let sections = text.components(separatedBy: "\n\n## ")
        streams.start(recordID)
        try await Task.sleep(for: .seconds(1.2))
        for (index, section) in sections.enumerated() {
            guard activities.contains(where: { $0.id == recordID && !$0.status.isTerminal }) else { return }
            streams.append(index == 0 ? section : "\n\n## " + section, to: recordID)
            try await Task.sleep(for: .milliseconds(500))
        }
        var session = sessions[record.topicKey] ?? TopicSession(
            siteURL: record.siteURL, topicID: record.topicID, url: record.url, title: record.title
        )
        if session.source.isEmpty { session.seedSource("Sample post and replies for \(record.title).") }
        session.summary = text
        session.totalPosts = max(session.totalPosts ?? 0, 68)
        session.summaryPostCount = session.totalPosts
        session.provider = record.provider
        session.model = record.model
        session.summaryUpdatedAt = Date()
        session.updatedAt = Date()
        sessions[record.topicKey] = session
    }
    #endif

    // MARK: Forum tools

    /// The saved run an old Research work record belongs to.
    func agentRunID(for record: WorkRecord) -> UUID? {
        guard record.topicID.hasPrefix(Self.agentTopicPrefix) else { return nil }
        return UUID(uuidString: String(record.topicID.dropFirst(Self.agentTopicPrefix.count)))
    }

    var forumToolService: ForumToolService {
        forumToolService(for: nil)
    }

    func forumToolService(for targetBrowser: ForumBrowserModel?) -> ForumToolService {
        ForumToolService(
            sessionLookup: { [unowned self] key in self.sessions[key] },
            sessionWrite: { [unowned self] key, session in self.sessions[key] = session },
            persist: { [unowned self] in self.save() },
            persistPage: { [unowned self] in self.saveFetchedPage() },
            makeNetwork: { [unowned self, weak targetBrowser] siteURL, pace, isPaced in
                await self.network(for: siteURL, pace: pace, isPaced: isPaced, browser: targetBrowser)
            },
            watchTopic: { [unowned self] siteURL, topicID, url, title, count in
                await self.watch(siteURL: siteURL, topicID: topicID, url: url, title: title, knownPostCount: count)
            }
        )
    }

    /// Builds per-run forum tool context when the browser is on a recognized
    /// forum home or topic page (`.maybe`, `.notForum`, and `.loading` do not count).
    func makeForumToolContext(for targetBrowser: ForumBrowserModel? = nil) -> ForumToolContext? {
        let page = targetBrowser?.pageContext ?? pageContext
        guard page.isForum,
              let kind = page.site,
              let siteURL = page.siteURL, !siteURL.isEmpty,
              let adapter = sites.adapter(for: kind),
              adapter.supportsAgent
        else {
            return nil
        }
        let rawName = page.forumName.isEmpty ? forum(for: siteURL)?.name : page.forumName
        let forumName = ForumSite.displayName(siteURL: siteURL, name: rawName)
        let scope = ForumRunScope(
            adapter: adapter,
            siteURL: siteURL,
            readBudget: { [weak self] in self?.settings.agentMaxTopicReads ?? AgentLimits.defaultMaxTopicReads },
            readLimit: settings.agentReadLimit,
            pace: settings.forumRequestPace,
            isPaced: settings.forumRateLimitingEnabled
        )
        let basePath = page.basePath.isEmpty ? (ForumSite.parse(siteURL: siteURL)?.basePath ?? "") : page.basePath
        let openTopicID = page.state == .topic
            ? (page.topic?.topicID ?? page.url.flatMap { adapter.recognizer.topicID(fromURL: $0, basePath: basePath) ?? adapter.recognizer.looseTopicID(in: $0) })
            : nil
        let openTopicURL = page.state == .topic ? (page.topic?.url ?? page.url)?.absoluteString : nil
        return ForumToolContext(
            service: forumToolService(for: targetBrowser),
            scope: scope,
            forumName: forumName,
            openTopicID: openTopicID,
            openTopicURL: openTopicURL
        )
    }

    /// Builds per-run learned-site context when Page tools is enabled and the open page has no built-in adapter.
    func makeLearnedSiteContext(
        for targetBrowser: ForumBrowserModel? = nil,
        pageToolBridge: PageToolBridge? = nil
    ) -> LearnedSiteContext? {
        guard settings.agentPageToolsEnabled, makeForumToolContext(for: targetBrowser) == nil else { return nil }
        let bridge = pageToolBridge
            ?? tabs.tabs.first(where: { $0.browser === targetBrowser })?.pageToolBridge
            ?? self.pageToolBridge
        guard bridge.isEnabled else { return nil }
        let page = targetBrowser?.pageContext ?? pageContext
        let candidateURL = page.url ?? targetBrowser?.webView.url ?? browser.webView.url
        guard let url = candidateURL,
              let host = SiteToolState.normalizedHost(from: url) else { return nil }
        var state = siteToolStateStore.state(forHost: host) ?? SiteToolState(host: host)
        if state.adoptSyncedReaders(from: scriptStore.allScripts()) { try? siteToolStateStore.save(state) }
        let scope = LearnedRunScope(
            readBudget: { [weak self] in self?.settings.agentMaxTopicReads ?? AgentLimits.defaultMaxTopicReads },
            readLimit: settings.agentReadLimit
        )
        return LearnedSiteContext(
            host: host, state: state, pageToolBridge: bridge,
            scriptStore: scriptStore, scope: scope, stateStore: siteToolStateStore
        )
    }

    /// Reads a job's topic, cached pages reused. Every new page goes into
    /// the topic's session as it arrives, so a read that fails, is paused or
    /// is killed keeps what it fetched; a later read fetches only the rest.
    private func fetchTopicPages(
        of session: TopicSession,
        adapter siteAdapter: any SiteAdapter,
        recordID: UUID,
        pace: ForumRequestPace,
        isPaced: Bool,
        progress: @escaping @Sendable (ForumFetchProgress) async -> Void
    ) async throws -> ForumFetchResult {
        let net = await network(for: session.siteURL, pace: pace, isPaced: isPaced)
        let template = session
        let result = try await siteAdapter.readTopic(
            TopicReadRequest(
                topic: TopicRef(siteURL: session.siteURL, topicID: session.topicID),
                cachedPages: session.rawPages,
                knownTotalPosts: session.totalPosts
            ),
            net: net,
            progress: progress,
            onPage: { page in await self.keepFetchedPage(page, recordID: recordID, into: template) }
        )
        return result
    }

    /// A page a job fetched, into its topic's session (made from `template`
    /// for a topic read for the first time). Not once the job ended (a
    /// cancel) or its record is gone (its forum's data was deleted).
    private func keepFetchedPage(_ page: RawForumPage, recordID: UUID, into template: TopicSession) {
        guard activities.contains(where: { $0.id == recordID && !$0.status.isTerminal }) else { return }
        var session = sessions[template.topicKey] ?? template
        session.apply(page: page)
        sessions[template.topicKey] = session
        saveFetchedPage()
    }

    private func updateFetchProgress(recordID: UUID, progress: ForumFetchProgress) {
        // A late page report of a cancelled job must not touch its record.
        guard isLive(recordID),
              let record = activities.first(where: { $0.id == recordID })
        else { return }
        if let feed = summaryFeeds[recordID] {
            feed.handle(.fetched(completedPages: progress.completedPages, totalPages: progress.totalPages))
        } else {
            self.progress.advance(recordID, to: WorkProgress.fetch(progress.fraction, type: record.type))
        }
        if record.statusText != progress.message {
            mutateRecord(recordID) { $0.statusText = progress.message }
        }
    }

    /// Starts a clock-driven summary feed; ticks go only through `ProgressStore`.
    private func startSummaryFeed(
        recordID: UUID,
        tracker: SummaryProgressTracker,
        keepsStatusText: Bool = false,
        map: @escaping (Double) -> Double = { $0 }
    ) -> SummaryProgressFeed {
        summaryFeeds.removeValue(forKey: recordID)?.cancel()
        let token = runningTasks[recordID]?.token
        let output = ThrottledProgress { [weak self] fraction, statusText in
            guard let self, let token, self.isCurrentLaunch(recordID, token: token), self.isLive(recordID) else { return }
            self.progress.advance(recordID, to: fraction)
            if let statusText, !keepsStatusText,
               self.activities.first(where: { $0.id == recordID })?.statusText != statusText {
                self.mutateRecord(recordID) { $0.statusText = statusText }
            }
        }
        let feed = SummaryProgressFeed(tracker: tracker, output: output, map: map)
        summaryFeeds[recordID] = feed
        return feed
    }

    private func stopSummaryFeed(_ recordID: UUID, _ feed: SummaryProgressFeed) {
        feed.cancel()
        if summaryFeeds[recordID] === feed { summaryFeeds.removeValue(forKey: recordID) }
    }

    private func mutateRecord(_ id: UUID, mutation: (inout WorkRecord) -> Void) {
        guard let index = activities.firstIndex(where: { $0.id == id }) else { return }
        mutation(&activities[index])
        activities[index].updatedAt = Date()
    }

    /// Drops old sessions and agent-read pages (SessionRetention.swift).
    /// `archiving: false` (launch) leaves summaries past the cap for the first prune after a job: archive writes
    /// are not launch work.
    func pruneSessions(now: Date = Date(), archiving: Bool = true) {
        let plan = SessionRetention.plan(
            sessions: sessions,
            protected: protectedTopicKeys(),
            citedByRuns: SessionRetention.topicKeys(citedBy: agentRuns),
            retention: HistoryRetention.current(),
            now: now
        )
        let toArchive = archiving ? Array(plan.archive.prefix(Self.evictionBatch)) : []
        guard !plan.remove.isEmpty || !toArchive.isEmpty || !plan.dropPages.isEmpty else { return }
        // Past the cap, a summary is written to the archive first; one whose file cannot be written stays until the next prune.
        let archived = archive(toArchive.compactMap { sessions[$0] }.compactMap(HistoryArchive.Entry.init)).map(\.item.ref)
        // Pruned, not deleted: other devices keep their copies.
        var gone = plan.remove + archived
        if !cloudSync.notePruned(kind: .session, ids: gone) { gone = [] }
        var kept = sessions
        for key in gone { kept.removeValue(forKey: key) }
        for key in plan.dropPages {
            kept[key]?.dropFetchedText()
        }
        sessions = kept
        if archiving, plan.archive.count > toArchive.count, !gone.isEmpty { evictLater() }
    }

    /// Saves the snapshot (and any changed API keys). Data changes save at
    /// once; settings edits are coalesced through `saveSettings()`. The file
    /// is written in the background (`PersistentStore.scheduleSave`);
    /// `flushPendingSaves()` waits for it.
    func save() {
        settingsSaveTask?.cancel()
        settingsSaveTask = nil
        #if DEBUG
        // Sample and fixture launches never write over the real snapshot,
        // and their placeholder or blanked keys stay in memory.
        if suppressesPersistence { return }
        #endif
        // The saved data could not be read: what is in memory is not it, so neither the index nor the keys follow.
        if store.refusesSaves { return }
        cloudSync.localDataDidChange()
        persistChangedAPIKeys()
        let tabsState = tabs.exportState()
        lastPersistedTabsState = tabsState
        let snapshot = AppSnapshot(
            settings: settings.persistable,
            sessions: Array(sessions.values),
            activities: activities,
            agentRuns: agentRuns,
            watchedTopics: watchedTopics,
            forums: forums,
            browserTabs: tabsState
        )
        // The AI item index follows the records (design-history-page.md section 4): the arrays are copies of
        // references here, the rows are built and compared off the main actor.
        enqueueHistoryIndex { [sessions = snapshot.sessions, runs = agentRuns, records = activities] store in
            await store.apply(HistoryIndex.items(sessions: sessions, runs: runs, activities: records))
        }
        // Encoded and written off the main actor; rapid saves coalesce.
        store.scheduleSave(snapshot) { [weak self] error in
            self?.presentError(String(localized: "Unable to save app data: \(error.localizedDescription)", comment: "Error; the placeholder is the system's reason"))
        }
    }

    private var activeTaskCount: Int {
        activities.lazy.filter { !$0.status.isTerminal }.count
    }

    // MARK: Sync hooks (AppModel+CloudSync.swift)

    /// Replaces the synced collections with merged ones and saves.
    func replaceSyncedData(
        sessions: [String: TopicSession],
        agentRuns: [AgentRun],
        watchedTopics: [WatchedTopic],
        forums: [Forum]
    ) {
        if self.sessions != sessions {
            self.sessions = sessions
        }
        if self.agentRuns != agentRuns {
            self.agentRuns = agentRuns
        }
        if self.watchedTopics != watchedTopics { self.watchedTopics = watchedTopics }
        if self.forums != forums {
            let removed = Set(self.forums.map(\.siteURL)).subtracting(forums.map(\.siteURL))
            self.forums = forums
            // Like `removeForum`: its open page must not add it straight back,
            // and a current forum removed elsewhere falls back.
            if let page = pageContext.siteURL, removed.contains(page) { suppressedAutoAddSiteURL = page }
            if let current = currentSiteURL, forum(for: current) == nil {
                currentSiteURL = (pageContext.siteURL.flatMap { forum(for: $0) } ?? Self.startForum(in: forums))?.siteURL
                if browser.homeSiteURL == current, (pageContext.siteURL != current || browser.showsForumsHome) {
                    browser.homeSiteURL = currentSiteURL
                }
            }
        }
        save()
    }

    /// Why the saved state did not load at launch (nil: it did).
    var stateLoadFailure: PersistentStore.LoadFailure? { store.loadFailure }

    /// Waits for state.json; false when the last write of it failed.
    func stateIsSaved() async -> Bool { await store.flushed() }

    /// Every synced record the app holds, as "kind/id" (to notice deletes).
    /// `waitingForScripts: false` is for launch: the script keys come from `CloudSyncController.noteScriptsLoaded`
    /// when the background scan lands.
    func syncRecordKeys(waitingForScripts: Bool = true) -> Set<String> {
        let scripts = waitingForScripts ? scriptStore.allScripts() : scriptStore.scripts
        var keys = Set<String>(
            minimumCapacity: sessions.count + agentRuns.count + watchedTopics.count
                + forums.count + scripts.count + 1
        )
        for key in sessions.keys { keys.insert(SyncRecord.recordKey(kind: .session, id: key)) }
        for run in agentRuns { keys.insert(SyncRecord.recordKey(kind: .run, id: run.id.uuidString)) }
        for watched in watchedTopics { keys.insert(SyncRecord.recordKey(kind: .watched, id: watched.topicKey)) }
        for forum in forums { keys.insert(SyncRecord.recordKey(kind: .forum, id: forum.siteURL)) }
        for script in scripts { keys.insert(SyncRecord.recordKey(kind: .script, id: script.id)) }
        return keys
    }

    /// Adopts API keys that changed in the key store behind the app's back
    /// (iCloud Keychain delivered them). A key with an unsaved edit here is
    /// left alone. Called at the start of every sync pass.
    func reloadProviderKeysFromKeychain() {
        var updated = settings
        for provider in AIProvider.allCases {
            let stored = keyStore.value(for: provider)
            let persisted = persistedAPIKeys[provider] ?? ""
            guard stored != persisted, updated.configuration(for: provider).apiKey == persisted else { continue }
            var configuration = updated.configuration(for: provider)
            configuration.apiKey = stored
            updated.setConfiguration(configuration, for: provider)
            persistedAPIKeys[provider] = stored
        }
        if updated != settings { settings = updated }
    }

    // MARK: Capability Tools

    private func resumeRecordWaiters(_ recordID: UUID, with record: WorkRecord?) {
        recordWaiters.removeValue(forKey: recordID)?.values.forEach { $0.resume(returning: record) }
    }

    private func cancelRecordWaiter(recordID: UUID, waiterID: UUID) {
        guard let continuation = recordWaiters[recordID]?.removeValue(forKey: waiterID) else { return }
        if recordWaiters[recordID]?.isEmpty == true { recordWaiters.removeValue(forKey: recordID) }
        continuation.resume(returning: nil)
    }

    private func awaitRecord(id recordID: UUID) async throws -> WorkRecord {
        let waiterID = UUID()
        let finished = await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<WorkRecord?, Never>) in
                if Task.isCancelled { continuation.resume(returning: nil); return }
                guard let current = activities.first(where: { $0.id == recordID }), !current.status.isTerminal else {
                    continuation.resume(returning: activities.first(where: { $0.id == recordID })); return
                }
                recordWaiters[recordID, default: [:]][waiterID] = continuation
            }
        } onCancel: {
            Task { @MainActor [weak self] in self?.cancelRecordWaiter(recordID: recordID, waiterID: waiterID) }
        }
        try Task.checkCancellation()
        guard let finished else { throw CancellationError() }
        return finished
    }

    /// Runs or joins a thread summary job and awaits its completion without cancelling it on Stop.
    func summarizeForTool(_ topic: ForumTopic) async throws -> TopicSession {
        // Asking again (a card, a voice turn, Read it) shows the summary that New conversation hid.
        showDrawerSummary(topicKey: topic.topicKey)
        let recordID: UUID
        if let active = activities.first(where: { $0.topicKey == topic.topicKey && $0.type == .summary && !$0.status.isTerminal }) {
            recordID = active.id
        } else {
            guard enqueueSummary(for: topic, origin: .automatic),
                  let created = activities.first(where: { $0.topicKey == topic.topicKey && $0.type == .summary }) else {
                throw AssistantError.missingConfiguration(String(localized: "The task queue is full. Cancel or wait for an existing task."))
            }
            recordID = created.id
        }
        let finished = try await awaitRecord(id: recordID)
        switch finished.status {
        case .completed:
            guard let session = sessions[topic.topicKey], session.hasSummary else { throw AssistantError.emptyResponse }
            return session
        case .failed:
            throw CapabilityToolError(finished.error.isEmpty ? String(localized: "Failed") : finished.error)
        case .cancelled, .queued, .running:
            throw CancellationError()
        }
    }

    var capabilityToolContext: CapabilityToolContext {
        capabilityToolContext(for: nil)
    }

    func capabilityToolContext(
        for targetBrowser: ForumBrowserModel?, learnedSummaries: LearnedSummaryCache = LearnedSummaryCache()
    ) -> CapabilityToolContext {
        CapabilityToolContext(
            resolveTopicID: { [weak self, weak targetBrowser] id in
                guard let self else { throw CancellationError() }
                return try await self.resolveCapabilityTopic(topicID: id, for: targetBrowser)
            },
            resolveTopicURL: { [weak self, weak targetBrowser] url in
                guard let self else { throw CancellationError() }
                return try await self.resolveCapabilityTopic(urlString: url, for: targetBrowser)
            },
            summarizeThread: { [weak self] topic in guard let self else { throw CancellationError() }; return try await self.summarizeForTool(topic) },
            summarizeText: { [weak self] text in guard let self else { throw CancellationError() }; return try await self.summarizePlainText(text) },
            openPageTopicID: { [weak self, weak targetBrowser] url in
                guard let page = targetBrowser?.pageContext ?? self?.pageContext, let open = page.url,
                      let requested = URL(string: url), SiteToolState.isSameDocument(requested, openURLString: open.absoluteString)
                else { return nil }
                return page.topic?.topicID
            },
            openThreadID: { [weak self, weak targetBrowser] in
                guard let self else { return nil }
                return targetBrowser == nil ? self.currentTopic?.topicID : targetBrowser?.pageContext.topic?.topicID
            },
            isLearnedThread: { [weak self, weak targetBrowser] url in
                await MainActor.run {
                    guard let self else { return false }
                    return LearnedThreadReader.isLearnedThread(
                        url, learned: self.makeLearnedSiteContext(for: targetBrowser), scriptStore: self.scriptStore
                    )
                }
            },
            summarizeLearnedThread: { [weak self, weak targetBrowser] url in
                guard let self else { throw CancellationError() }
                return try await self.summarizeLearnedThread(url: url, for: targetBrowser, cache: learnedSummaries)
            },
            existingThreadSummary: { [weak self] key in
                guard let self, let s = self.sessions[key], s.hasSummary, !self.hasActiveWork(topicKey: key, type: .summary) else { return nil }
                return s
            },
            readAloud: { [weak self] id, title, text in guard let self else { throw CancellationError() }; return try self.startReadAloud(id: id, title: title, text: text) },
            followThread: { [weak self] r in await self?.watch(siteURL: r.topic.siteURL, topicID: r.topic.topicID, url: r.topic.url, title: r.topic.title, knownPostCount: r.knownPostCount) },
            notify: { [notifier] title, body in try await notifier.notify(title: title, body: body) }
        )
    }

    func session(forThreadShape thread: ThreadShape) -> TopicSession? {
        if let id = thread.id, let url = URL(string: thread.url), let siteURL = ForumSite.siteURL(fromPage: url),
           let key = ForumSite.topicKey(siteURL: siteURL, topicID: id), let exact = sessions[key] {
            return exact
        }
        return sessions.values.first { $0.url.absoluteString == thread.url && (thread.id == nil || $0.topicID == thread.id) }
    }

    /// Reads a learned thread through its site's reader and summarizes it as text with the thread profile.
    /// No disk cache, no "new replies only" and no post chips: those belong to the adapters (design "Capabilities on a learned thread").
    private func summarizeLearnedThread(
        url: String, for targetBrowser: ForumBrowserModel?, cache: LearnedSummaryCache
    ) async throws -> LearnedThreadSummary {
        guard let learned = makeLearnedSiteContext(for: targetBrowser) else {
            throw CapabilityToolError("No reading tool for this site yet.")
        }
        let openURL = (targetBrowser ?? browser).webView.url?.absoluteString ?? ""
        let thread = try await LearnedThreadReader.read(url: url, learned: learned, scriptStore: scriptStore, openPageURL: openURL)
        if let kept = cache.summary(for: thread.cacheKey) {
            return LearnedThreadSummary(title: thread.title, url: thread.url, postCount: thread.postCount, summary: kept)
        }
        let summary = try await summarizePlainText(thread.text, discussion: .learnedThread)
        cache.store(summary, for: thread.cacheKey)
        return LearnedThreadSummary(title: thread.title, url: thread.url, postCount: thread.postCount, summary: summary)
    }

    private func summarizePlainText(_ text: String, discussion: DiscussionProfile = .genericText) async throws -> String {
        let context = runSettings(role: .assistant, topicKey: "")
        try RunSettings.requireReady(provider: context.summarizer.provider, configuration: context.summarizer.configuration)
        return try await aiService.generateSummary(
            content: text, configuration: context.summarizer.configuration, provider: context.summarizer.provider,
            customPrompt: context.globalInstructions, discussion: discussion, batchLimit: context.batchLimit, onDelta: { _ in }
        )
    }

    private func startReadAloud(id: String, title: String, text: String) throws -> Int {
        let stripped = PostCitations.stripped(text).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !PodcastController.readAloudChunks(PodcastSpeechCheck.speakable(stripped)).isEmpty else {
            throw CapabilityToolError("Nothing speakable to read aloud.")
        }
        if podcast.engineSelection() == .needsKey {
            throw CapabilityToolError("Google voices need a Google Gemini or Vertex AI key in Settings.")
        }
        let playlistID = PodcastController.readAloudPlaylistID(id)
        if podcast.player.playlist?.id == playlistID {
            if !podcast.player.isActive { podcast.player.play() }
        } else {
            podcast.readAloud(id: id, title: title, text: stripped)
        }
        guard podcast.player.playlist?.id == playlistID else { throw CapabilityToolError("Could not start audio playback.") }
        return CapabilityReadAloud.estimatedMinutes(for: stripped)
    }

    private func resolveCapabilityTopic(topicID rawID: String, for targetBrowser: ForumBrowserModel? = nil) async throws -> CapabilityResolvedThread {
        let id = try ForumToolService.requiredTopicID(["topic_id": rawID])
        let page = targetBrowser?.pageContext ?? pageContext
        let fallbackTopicSite = targetBrowser == nil ? currentTopic?.siteURL : page.topic?.siteURL
        guard let siteURL = page.siteURL ?? fallbackTopicSite, let adapter = adapter(for: siteURL) else {
            throw CapabilityToolError("No forum is open right now; pass a thread 'url' instead of 'topic_id'.")
        }
        return try await buildCapabilityThread(siteURL: siteURL, topicID: id, adapter: adapter, browser: targetBrowser)
    }

    private func resolveCapabilityTopic(urlString rawURL: String, for targetBrowser: ForumBrowserModel? = nil) async throws -> CapabilityResolvedThread {
        let trimmed = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed), ForumSite.origin(of: url) != nil else {
            throw CapabilityToolError("Invalid or unsupported thread URL '\(trimmed)'.")
        }
        if let host = url.host, let claimed = sites.claimedSite(forHost: host) {
            guard let id = claimed.adapter.recognizer.looseTopicID(in: url) else {
                throw CapabilityToolError("'\(trimmed)' is not a thread URL on \(claimed.adapter.recognizer.platformName).")
            }
            return try await buildCapabilityThread(siteURL: claimed.siteURL, topicID: id, adapter: claimed.adapter, browser: targetBrowser)
        }
        let pageSiteURL = targetBrowser?.pageContext.siteURL ?? pageContext.siteURL
        let knownSites = Array(Set(forums.map(\.siteURL) + [pageSiteURL].compactMap { $0 })).sorted { $0.count > $1.count }
        for knownSite in knownSites {
            guard let parsed = ForumSite.parse(siteURL: knownSite),
                  ForumSite.siteURL(fromPage: url, basePath: parsed.basePath) == parsed.siteURL,
                  let matched = adapter(for: parsed.siteURL) else { continue }
            guard let id = matched.recognizer.topicID(fromURL: url, basePath: parsed.basePath) ?? matched.recognizer.looseTopicID(in: url) else {
                throw CapabilityToolError("'\(trimmed)' is not a thread URL.")
            }
            return try await buildCapabilityThread(siteURL: parsed.siteURL, topicID: id, adapter: matched, browser: targetBrowser)
        }
        for candidateAdapter in sites.adapters {
            for candidate in candidateAdapter.siteURLCandidates(fromAddress: trimmed) {
                guard let parsed = ForumSite.parse(siteURL: candidate),
                      let id = candidateAdapter.recognizer.topicID(fromURL: url, basePath: parsed.basePath) ?? candidateAdapter.recognizer.looseTopicID(in: url) else { continue }
                let net = await network(for: parsed.siteURL, pace: settings.forumRequestPace, inPage: false, browser: targetBrowser)
                guard let info = try? await candidateAdapter.siteInfo(siteURL: parsed.siteURL, net: net) else { continue }
                var dir = self.directory
                if dir.upsert(siteURL: parsed.siteURL, kind: candidateAdapter.kind, name: info.name, iconURL: info.iconURL, visitedAt: nil) != nil {
                    self.directory = dir; save()
                }
                return try await buildCapabilityThread(siteURL: parsed.siteURL, topicID: id, adapter: candidateAdapter, browser: targetBrowser)
            }
        }
        throw CapabilityToolError("Could not recognize a supported forum thread at '\(trimmed)'.")
    }

    private func buildCapabilityThread(
        siteURL: String,
        topicID: String,
        adapter: any SiteAdapter,
        browser targetBrowser: ForumBrowserModel? = nil
    ) async throws -> CapabilityResolvedThread {
        let topicKey = TopicIdentity.key(siteURL: siteURL, topicID: topicID)
        if let active = activities.first(where: { $0.topicKey == topicKey && $0.type == .summary && !$0.status.isTerminal }) {
            return CapabilityResolvedThread(topic: ForumTopic(siteURL: siteURL, topicID: topicID, url: active.url, title: active.title), knownPostCount: sessions[topicKey]?.totalPosts ?? 0)
        }
        if let cached = sessions[topicKey] {
            return CapabilityResolvedThread(topic: ForumTopic(siteURL: siteURL, topicID: topicID, url: cached.url, title: cached.title), knownPostCount: cached.totalPosts ?? 0)
        }
        let info = try await adapter.overview(
            TopicRef(siteURL: siteURL, topicID: topicID),
            net: await network(for: siteURL, pace: settings.forumRequestPace, browser: targetBrowser)
        )
        let fallbackName = ForumSite.displayName(siteURL: siteURL, name: forum(for: siteURL)?.name)
        let title = info.title.trimmingCharacters(in: .whitespacesAndNewlines)
        return CapabilityResolvedThread(
            topic: ForumTopic(siteURL: siteURL, topicID: topicID, url: info.url, title: title.isEmpty ? "\(fallbackName) topic \(topicID)" : title),
            knownPostCount: info.postCount
        )
    }
}

/// What a job runs with, captured when it starts (see `AppModel.runSettings`).
/// In memory only: the key is never written into a record.
struct RunSettings {
    /// A provider and its settings with the model to run.
    struct Model {
        var provider: AIProvider
        var configuration: ProviderConfiguration
    }

    /// The job's own model: the agent model for Ask the forum, else the
    /// assistant model.
    var provider: AIProvider
    var configuration: ProviderConfiguration
    /// The assistant model, for the agent's `summarize_topic` tool.
    var summarizer: Model
    var batchLimit: Int
    var contextLimit: Int
    /// The topic's own instructions, else the global ones.
    var topicInstructions: String
    var globalInstructions: String
    /// How quickly this job's requests go to the forum (taken at the start).
    var forumRequestPace: ForumRequestPace = .default
    var forumRateLimitingEnabled = true

    /// Fails with a clear message when the provider was disconnected (key
    /// deleted, settings reset) between queueing and starting.
    func requireReadyProvider() throws {
        try Self.requireReady(provider: provider, configuration: configuration)
    }

    static func requireReady(provider: AIProvider, configuration: ProviderConfiguration) throws {
        if configuration.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw AssistantError.missingConfiguration(String(localized: "Choose a model in Settings › AI models.", comment: "Error; Settings › AI models names the app's own Settings page"))
        }
        if provider.requiresAPIKey,
           configuration.apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw AssistantError.missingConfiguration(
                String(localized: "\(provider.displayName) isn’t connected. Add an API key in Settings › AI models.", comment: "Error; the placeholder is the AI provider's name. Settings › AI models names the app's own Settings page.")
            )
        }
    }
}

/// A shared link waiting for its page to be detected.
private struct PendingShare {
    enum Action: String {
        case open, summary, chat, agent
    }

    var url: URL
    var action: Action
    /// Topic id in the shared URL (base path unknown until the probe).
    var topicID: String?
    /// Start the summary / pull once the topic is detected (false for deep
    /// links that the share extension did not queue).
    var autoRun = true
    /// The browser has reported the shared page itself (loading or loaded).
    var sawSharedPage = false
}

/// Extra time to run after the app leaves the foreground
/// (`UIApplication.beginBackgroundTask`); tests fake it.
@MainActor
protocol BackgroundGracing {
    /// `.invalid` when the system gives no time.
    func begin(name: String, expiration: @escaping () -> Void) -> UIBackgroundTaskIdentifier
    func end(_ id: UIBackgroundTaskIdentifier)
}

struct ApplicationBackgroundGrace: BackgroundGracing {
    func begin(name: String, expiration: @escaping () -> Void) -> UIBackgroundTaskIdentifier {
        UIApplication.shared.beginBackgroundTask(withName: name, expirationHandler: expiration)
    }

    func end(_ id: UIBackgroundTaskIdentifier) {
        UIApplication.shared.endBackgroundTask(id)
    }
}
