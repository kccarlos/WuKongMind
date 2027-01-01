import Foundation
import UIKit
import UserNotifications

// Notices about Agent runs while the app is in the background. iOS gives a run a short time there; then it
// pauses until the app is open again. A notice names the site and the state, never the question, the answer or anything
// from the page: it shows on the lock screen.

/// What a notice says.
enum RunNotice: Equatable {
    case done
    case failed
    case stepLimit(Int)
    /// A card, a Your step, a script review or the consent page waits for an answer.
    case needsYou
    /// The time in the background ran out.
    case paused

    /// How a run ended; nil when the person stopped it.
    init?(ending state: BrowserAgentRunState) {
        switch state {
        case .completed: self = .done
        case .failed: self = .failed
        case .stepLimitReached(let limit): self = .stepLimit(limit)
        case .idle, .running, .stopped: return nil
        }
    }

    var text: String {
        switch self {
        case .done: String(localized: "Task done. The answer is ready.", comment: "Notification about an Agent run; its title is the site, or Your task")
        case .failed: String(localized: "The task stopped with an error.", comment: "Notification about an Agent run; its title is the site, or Your task")
        case .stepLimit(let limit): String(localized: "The task reached its limit of steps: \(limit). You can let it continue.", comment: "Notification about an Agent run that reached the step limit; its title is the site, or Your task")
        case .needsYou: String(localized: "The task needs you before it can go on.", comment: "Notification about an Agent run that waits for an approval or for a step the person does; its title is the site, or Your task")
        case .paused: String(localized: "The task is paused. Open WukongMind to continue.", comment: "Notification about an Agent run that paused because the app is in the background; its title is the site, or Your task")
        }
    }
}

/// Posts them: only while the app is away, one per run and state, and a later one of the same run in the place of the
/// earlier one. They go when the app is back.
@MainActor
final class RunNotices {
    nonisolated static let identifierPrefix = "run-"
    nonisolated static let tabKey = "runTab"

    private let notifier: WatchNotifier
    /// The time to hand a notice to the system: the end of a run also ends the app's time in the background.
    var grace: BackgroundGracing = ApplicationBackgroundGrace()
    private var openGraces: Set<UIBackgroundTaskIdentifier> = []
    private(set) var isAway = false
    private var told: Set<String> = []
    /// Runs that began to wait for the person since the app was left.
    private var waiting: Set<UUID> = []
    /// Notices are posted one after the other.
    private(set) var posting: Task<Void, Never>?

    init(notifier: WatchNotifier) {
        self.notifier = notifier
    }

    func left() {
        isAway = true
        waiting = []
    }

    func returned() {
        isAway = false
        notifier.backend.removeDelivered(Self.identifierPrefix)
    }

    func tell(_ notice: RunNotice, run: UUID, tabID: String, site: String?) {
        guard isAway else { return }
        if notice == .paused, waiting.contains(run) { return }
        if notice == .needsYou { waiting.insert(run) }
        guard told.insert("\(run) \(notice)").inserted else { return }

        let content = UNMutableNotificationContent()
        content.title = site ?? String(localized: "Your task", comment: "Notification title: the Agent run the person started, when its tab has no site")
        content.body = notice.text
        content.userInfo = [Self.tabKey: tabID]
        content.threadIdentifier = Self.identifierPrefix
        if notice == .paused { content.interruptionLevel = .passive } else { content.sound = .default }
        let request = UNNotificationRequest(identifier: Self.identifierPrefix + run.uuidString, content: content, trigger: nil)

        let time = beginGrace()
        let previous = posting
        posting = Task { [weak self, notifier] in
            await previous?.value
            if await notifier.isAuthorized(), self?.isAway == true {
                try? await notifier.backend.add(request)
                // The person came back meanwhile.
                if self?.isAway == false { notifier.backend.removeDelivered(Self.identifierPrefix) }
            }
            self?.endGrace(time)
        }
    }

    private func beginGrace() -> UIBackgroundTaskIdentifier {
        var id = UIBackgroundTaskIdentifier.invalid
        id = grace.begin(name: "WukongMind notice") { [weak self] in
            MainActor.assumeIsolated { self?.endGrace(id) }
        }
        if id != .invalid { openGraces.insert(id) }
        return id
    }

    private func endGrace(_ id: UIBackgroundTaskIdentifier) {
        guard openGraces.remove(id) != nil else { return }
        grace.end(id)
    }
}

// MARK: - The app's side

extension AppModel {
    /// Asked once (`RootAlert.runNotices`).
    static let runNoticesOfferedKey = "dc.runNoticesOffered"

    func runEnded(_ run: BrowserAgentRun, inTab tabID: String) {
        guard let notice = RunNotice(ending: run.state) else { return }
        tell(notice, run: run.id, tabID: tabID)
    }

    /// The run in this tab waits for an answer.
    func runNeedsPerson(inTab tabID: String) {
        guard let run = tabs.tab(id: tabID)?.agentSession.runs.last, run.state.isRunning else { return }
        tell(.needsYou, run: run.id, tabID: tabID)
    }

    /// The time in the background is over. A card that was up when the person left is no news.
    func runsPaused() {
        for tab in tabs.tabs where tabs.runningTabIDs.contains(tab.id) {
            guard let run = tab.agentSession.runs.last, !waitsForPerson(tab) else { continue }
            tell(.paused, run: run.id, tabID: tab.id)
        }
    }

    private func tell(_ notice: RunNotice, run: UUID, tabID: String) {
        guard settings.agentRunNotices else { return }
        let browser = tabs.tab(id: tabID)?.browser
        let page = browser?.currentURL ?? browser?.pageContext.url
        runNotices.tell(notice, run: run, tabID: tabID, site: page.flatMap { HistoryHost.of($0.absoluteString) })
    }

    func runNoticesLeft() {
        runNotices.left()
        leftDuringRun = !tabs.runningTabIDs.isEmpty
    }

    func runNoticesReturned() {
        runNotices.returned()
        guard leftDuringRun else { return }
        leftDuringRun = false
        Task { await offerRunNotices() }
    }

    /// The first return to a run that was going when the person left: would they like a notice? iOS's own question comes
    /// only after a yes. Not over a card that waits or another page: the next return asks.
    func offerRunNotices(defaults: UserDefaults = .standard) async {
        guard !settings.agentRunNotices, !defaults.bool(forKey: Self.runNoticesOfferedKey),
              await notifier.backend.authorizationStatus() != .denied,
              rootPresentation == nil, !waitsForPerson(tabs.currentTab) else { return }
        defaults.set(true, forKey: Self.runNoticesOfferedKey)
        offersRunNotices = true
    }

    /// The offer's Turn on, and the switch in Settings › Agent. iOS asks the person once; after a no only its Settings help.
    func turnOnRunNotices() async {
        settings.agentRunNotices = true
        saveSettings()
        if await notifier.backend.authorizationStatus() == .notDetermined {
            await askForNotifications()
        }
    }

    /// A tap on a notice: its tab, with the chat.
    func openRun(inTab tabID: String) {
        guard let tab = tabs.tab(id: tabID) else { return }
        router.item = nil
        requestedSettingsPage = nil
        selectTabFromOverview(id: tabID)
        // An empty tab with a chat has no page: its chat opens over Home.
        if tab.browser.currentURL != nil { tab.browser.hideForumsHome() }
        assistantMode = .browserAgent
        panelRoute = .topic
        // The card of a waiting request comes up by itself.
        if tab.confirmations.current?.risesOverPage != true { requestAssistant() }
    }

    /// A card, the consent page or a script review of this tab's run is up.
    private func waitsForPerson(_ tab: BrowserTab) -> Bool {
        !tab.confirmations.pending.isEmpty || tab.agentSession.awaitingConsentProvider != nil
            || scriptImporter.agentApprovalTabID == tab.id
    }
}
