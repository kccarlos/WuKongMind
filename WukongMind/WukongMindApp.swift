//
//  WukongMindApp.swift
//  WukongMind
//
//

import CoreSpotlight
import SwiftUI
import UserNotifications
import WebKit

/// Registers the watched-topic background refresh and receives notification
/// taps; both must be wired before launch finishes. In CloudKit builds it
/// also registers for the silent pushes that announce iCloud changes.
final class AppDelegate: UIResponder, UIApplicationDelegate {
    /// Called for each remote (CloudKit) notification. The sync engine sets
    /// it; without a handler the push is acknowledged with `.noData`.
    @MainActor static var remoteNotificationHandler: (([AnyHashable: Any]) async -> UIBackgroundFetchResult)?

    override var keyCommands: [UIKeyCommand]? {
        guard !AppModel.isRunningTests else { return nil }
        let openLocation = UIKeyCommand(
            input: "l",
            modifierFlags: .command,
            action: #selector(handleOpenLocationKeyCommand)
        )
        openLocation.wantsPriorityOverSystemBehavior = true
        return [openLocation]
    }

    @objc private func handleOpenLocationKeyCommand() {
        WorkspaceCommand.focusAddress.post()
    }

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        DCTheme.applyAppearance()
        WatchBackgroundRefresh.register()
        guard !AppModel.isRunningTests else { return true }
        AppLock.shared.watch()
        UNUserNotificationCenter.current().delegate = WatchNotifier.shared
        #if CLOUDKIT_ENABLED
        // Silent pushes only: no permission prompt.
        application.registerForRemoteNotifications()
        #endif
        return true
    }

    #if CLOUDKIT_ENABLED
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {}

    /// Simulators without push support and devices offline end up here; sync
    /// still runs on launch, foreground, and local changes.
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {}

    @MainActor
    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any]
    ) async -> UIBackgroundFetchResult {
        guard let handler = Self.remoteNotificationHandler else { return .noData }
        return await handler(userInfo)
    }
    #endif
}

@MainActor
private final class LiveAppHolder: ObservableObject {
    private(set) lazy var model: AppModel = {
        #if DEBUG
        let model = AppModel(
            websiteDataStore: Self.uiTestWebsiteDataStore(),
            podcastDirectory: VoiceBench.podcastDirectory(),
            podcastPlayer: VoiceBench.podcastPlayer()
        )
        model.applyOnboardingDebugArguments()
        VoiceBench.startIfAsked(model)
        #else
        let model = AppModel()
        #endif
        model.prepareRingTip()
        return model
    }()

    /// Each time the app becomes active (see `AppModel.reloadedIfReadable`).
    func reloadSavedDataIfReadable() {
        guard let reloaded = model.reloadedIfReadable() else { return }
        reloaded.prepareRingTip()
        objectWillChange.send()
        model = reloaded
    }

    #if DEBUG
    /// `-ui-test-website-data`: a non-persistent store holding one cookie for seeded.example. The voice bench gets an
    /// empty one.
    private static func uiTestWebsiteDataStore() -> WKWebsiteDataStore? {
        if ProcessInfo.processInfo.arguments.contains(VoiceBench.argument) { return .nonPersistent() }
        guard ProcessInfo.processInfo.arguments.contains("-ui-test-website-data") else { return nil }
        let store = WKWebsiteDataStore.nonPersistent()
        if let cookie = HTTPCookie(properties: [
            .domain: "seeded.example", .path: "/", .name: "sid", .value: "1",
            .expires: Date().addingTimeInterval(3600),
        ]) {
            store.httpCookieStore.setCookie(cookie)
        }
        return store
    }
    #endif
}

@main
struct WukongMindApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var holder = LiveAppHolder()

    var body: some Scene {
        WindowGroup {
            if AppModel.isRunningTests {
                Color.clear
            } else {
                RootView(app: holder.model)
                    .id(ObjectIdentifier(holder.model))
            }
        }
        .onChange(of: scenePhase) {
            guard !AppModel.isRunningTests else { return }
            if scenePhase == .active { holder.reloadSavedDataIfReadable() }
            holder.model.handleScenePhase(scenePhase)
        }
        .commands {
            if !AppModel.isRunningTests {
                // Hardware keyboard: menu bar and the ⌘-hold overlay on iPad.
                WorkspaceCommands(availability: holder.model.reopenAvailability)
            }
        }
    }
}

/// ContentView plus the app-level hooks. The walkthrough, provider setup and
/// Settings presentations go through the presentation router
/// (PresentationRouter.swift), which ContentView hosts.
private struct RootView: View {
    @ObservedObject var app: AppModel
    @ObservedObject var router: PresentationRouter

    init(app: AppModel) {
        self.app = app
        router = app.router
    }

    #if DEBUG
    private var debugColorScheme: ColorScheme? {
        switch AssistantDebug.value("-AppleInterfaceStyle")?.lowercased() {
        case "dark": .dark
        case "light": .light
        default: nil
        }
    }
    #endif

    var body: some View {
        ContentView(app: app)
            .background { AppLockCoverInstaller(lock: app.appLock) }
            .overlay {
                LaunchLogoOverlay(
                    settingEnabled: app.settings.launchLogoAnimationEnabled,
                    needsTermsAcceptance: app.needsTermsAcceptance
                )
            }
            #if DEBUG
            .preferredColorScheme(debugColorScheme)
            #endif
            .environment(\.replayOnboarding, ReplayOnboardingAction { app.replayOnboarding() })
            .onChange(of: app.settings.hasCompletedOnboarding) {
                app.presentProviderSetupIfNeeded()
            }
            .onChange(of: app.needsProviderSetup) { app.presentProviderSetupIfNeeded() }
            // App Intents (Siri, Shortcuts, the Action button) wait for the
            // UI, so their sheets and panes can show.
            .task {
                #if DEBUG
                await EntryPoint.performDebugLaunchArgument()
                #endif
                SystemEntry.attach(app)
                // Siri learns the forum names for "Ask … in WukongMind".
                app.forumsDidChangeForShortcuts()
            }
            // A Spotlight result or a Siri suggestion: open the bookmark or the topic.
            .onContinueUserActivity(CSSearchableItemActionType) { activity in
                guard let identifier = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String else { return }
                if SpotlightCatalog.isBookmark(identifier: identifier) {
                    app.openFromOutside { app in Task { await app.openBookmark(spotlightIdentifier: identifier) } }
                } else if let topicKey = SpotlightCatalog.topicKey(fromIdentifier: identifier) {
                    app.openFromOutside { $0.openTopic(topicKey: topicKey) }
                }
            }
            .onContinueUserActivity(TopicActivity.type) { activity in
                if let topicKey = TopicActivity.topicKey(from: activity) {
                    app.openFromOutside { $0.openTopic(topicKey: topicKey) }
                }
            }
            // A request that arrived during the walkthrough is shown after it.
            .onChange(of: router.onboardingReplay) { app.presentProviderSetupIfNeeded() }
            // "Sync API keys" (Settings › iCloud Sync, reset, or a synced
            // settings change): move keys between iCloud Keychain and local.
            .onChange(of: app.settings.syncAPIKeys) { _, synchronizes in
                let keys = Dictionary(uniqueKeysWithValues: AIProvider.allCases.map {
                    ($0, app.settings.configuration(for: $0).apiKey)
                })
                KeychainProviderKeyStore.shared.setSynchronizes(synchronizes, keys: keys)
            }
            #if DEBUG
            .task {
                if KeychainSyncProbe.isRequested {
                    app.router.keychainProbeResult = KeychainSyncProbe.run().summary
                }
                if OnboardingDebug.arguments.contains("-dc-panel-settings") {
                    try? await Task.sleep(for: .seconds(1))
                    // Once the page is up: the AI view going away (Home at
                    // launch) sends it back to the topic.
                    for _ in 0..<40 where app.browser.showsForumsHome {
                        try? await Task.sleep(for: .milliseconds(250))
                    }
                    app.openPanelRoute(.settings)
                }
                if let value = OnboardingDebug.settingsPage {
                    app.router.item = .debugSettings(SettingsPage.parse(value))
                }
            }
            #endif
    }
}
