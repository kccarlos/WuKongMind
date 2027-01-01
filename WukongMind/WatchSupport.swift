import BackgroundTasks
import Foundation
import UserNotifications

/// Local notifications for watched topics, the Agent's `notify` tool and Agent runs (RunNotices.swift).
/// Tapping a watched topic's opens it in the embedded browser via `openURLNotification`.
final class WatchNotifier: NSObject, UNUserNotificationCenterDelegate, @unchecked Sendable {
    struct NotificationBackend: Sendable {
        var authorizationStatus: @Sendable () async -> UNAuthorizationStatus
        var requestAuthorization: @Sendable () async throws -> Bool
        var add: @Sendable (UNNotificationRequest) async throws -> Void
        /// Takes back the delivered ones whose identifier starts with this.
        var removeDelivered: @Sendable (_ prefix: String) -> Void = { _ in }

        static let system = NotificationBackend(
            authorizationStatus: {
                if AppModel.notificationsGrantedForUITests { return .authorized }
                guard !AppModel.isRunningTests else { return .denied }
                return (await UNUserNotificationCenter.current().notificationSettings()).authorizationStatus
            },
            requestAuthorization: {
                if AppModel.notificationsGrantedForUITests { return true }
                guard !AppModel.isRunningTests else { return false }
                return try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
            },
            add: { request in
                if AppModel.notificationsGrantedForUITests { return }
                guard !AppModel.isRunningTests else { return }
                try await UNUserNotificationCenter.current().add(request)
            },
            removeDelivered: { prefix in
                guard !AppModel.isRunningTests else { return }
                UNUserNotificationCenter.current().getDeliveredNotifications { delivered in
                    let identifiers = delivered.map(\.request.identifier).filter { $0.hasPrefix(prefix) }
                    guard !identifiers.isEmpty else { return }
                    UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: identifiers)
                }
            }
        )
    }

    enum NotifyError: LocalizedError, Equatable {
        case permissionDenied
        var errorDescription: String? {
            String(localized: "Notifications are turned off for WukongMind. Turn them on in Settings to receive alerts.")
        }
    }

    static let shared = WatchNotifier()
    static let openURLNotification = Notification.Name(AppIdentity.identifier("openURL"))
    static let urlKey = "url"
    let backend: NotificationBackend

    init(backend: NotificationBackend = .system) {
        self.backend = backend
        super.init()
    }

    func isAuthorized() async -> Bool {
        let status = await backend.authorizationStatus()
        return status == .authorized || status == .provisional || status == .ephemeral
    }

    func requestAuthorization() async -> Bool { (try? await backend.requestAuthorization()) ?? false }

    func notify(title: String, body: String) async throws {
        guard await isAuthorized() else { throw NotifyError.permissionDenied }
        let content = UNMutableNotificationContent()
        content.title = title; content.body = body; content.sound = .default
        try await backend.add(UNNotificationRequest(identifier: "agent-\(UUID().uuidString)", content: content, trigger: nil))
    }

    func notifyNewReplies(topic: WatchedTopic, count: Int) async {
        guard await isAuthorized() else { return }
        let content = UNMutableNotificationContent()
        content.title = topic.title
        content.body = String(
            localized: "\(count) new replies in a watched topic.",
            comment: "Notification body; the title is the topic's title"
        )
        content.sound = .default
        content.userInfo = [Self.urlKey: topic.url.absoluteString]
        content.threadIdentifier = topic.topicKey
        let request = UNNotificationRequest(
            identifier: "watch-\(topic.topicKey)",
            content: content,
            trigger: nil
        )
        try? await backend.add(request)
    }

    // MARK: UNUserNotificationCenterDelegate

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        // One about a run that arrives as the app opens: the app itself shows it.
        notification.request.identifier.hasPrefix(RunNotices.identifierPrefix) ? [] : [.banner, .sound]
    }

    // Not the `async` form: its generated thunk calls the system's completion
    // handler off the main thread, and UIKit aborts on that.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        Self.open(userInfo: response.notification.request.content.userInfo, then: completionHandler)
    }

    /// Routes a tapped notification, then calls `done` on the main thread.
    static func open(userInfo: [AnyHashable: Any], then done: @escaping () -> Void) {
        let url = (userInfo[urlKey] as? String).flatMap(URL.init(string:))
        let runTab = userInfo[RunNotices.tabKey] as? String
        Task { @MainActor in
            // Waits for the UI when the tap launched the app.
            if let runTab { SystemEntry.send(.openRun(tabID: runTab)) }
            if let url {
                NotificationCenter.default.post(name: openURLNotification, object: url)
            }
            done()
        }
    }
}

/// System-scheduled background refresh of watched topics (best effort; iOS
/// decides when it runs). Registration must happen before launch finishes.
enum WatchBackgroundRefresh {
    /// Matches `BGTaskSchedulerPermittedIdentifiers` in Info.plist.
    static let identifier = AppIdentity.identifier("watchRefresh")
    static var perform: (() async -> Void)?
    private static let minimumInterval: TimeInterval = 30 * 60

    static func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: nil) { task in
            handle(task)
        }
    }

    static func schedule() {
        let request = BGAppRefreshTaskRequest(identifier: identifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: minimumInterval)
        // Submitting fails on the simulator and when Background App Refresh is
        // off; foreground checks still cover those cases.
        try? BGTaskScheduler.shared.submit(request)
    }

    private static func handle(_ task: BGTask) {
        schedule()
        let work = Task {
            await perform?()
            task.setTaskCompleted(success: true)
        }
        task.expirationHandler = {
            work.cancel()
            task.setTaskCompleted(success: false)
        }
    }
}
