import Foundation
import LocalAuthentication
import UIKit

// App lock (Settings › Data & privacy), off by default. While it is on, a plain cover hides the app whenever it is not
// in use (so the app switcher shows nothing), and coming back after the chosen time asks for Face ID, Touch ID or
// Optic ID, with the device passcode as the way out. Only the screen is covered: runs and read aloud go on. What
// arrives from outside while locked waits (`whenOpen`). Stored on this device only: not synced, not reset.

enum AppLockMethod: Equatable {
    case faceID, touchID, opticID, passcode
    /// No passcode on the device: nothing can ask.
    case none
}

enum AppLockAnswer: Equatable {
    case yes, no
    /// The device has no passcode any more.
    case unavailable
}

@MainActor
protocol AppLockAuthenticating {
    func method() -> AppLockMethod
    func authenticate(reason: String) async -> AppLockAnswer
}

struct DeviceAuthenticator: AppLockAuthenticating {
    func method() -> AppLockMethod {
        let context = LAContext()
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else { return .none }
        var error: NSError?
        let biometrics = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
        // Locked out after failed tries: still that sensor's device, and the passcode opens it again.
        guard biometrics || error?.code == LAError.biometryLockout.rawValue else { return .passcode }
        switch context.biometryType {
        case .faceID: return .faceID
        case .touchID: return .touchID
        case .opticID: return .opticID
        default: return .passcode
        }
    }

    func authenticate(reason: String) async -> AppLockAnswer {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            return error?.code == LAError.passcodeNotSet.rawValue ? .unavailable : .no
        }
        let passed = try? await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
        return passed == true ? .yes : .no
    }
}

/// How long the app may be away before it asks again.
enum AppLockDelay: Int, CaseIterable, Identifiable {
    case atOnce = 0
    case oneMinute = 60
    case fifteenMinutes = 900

    var id: Int { rawValue }
}

@MainActor
final class AppLock: ObservableObject {
    static let onKey = "dc.appLock"
    static let delayKey = "dc.appLockDelay"

    static let shared: AppLock = {
        #if DEBUG
        if let debug = AppLockDebug.make() { return debug }
        #endif
        return AppLock(defaults: .standard, authenticator: DeviceAuthenticator())
    }()

    @Published private(set) var isOn: Bool { didSet { defaults.set(isOn, forKey: Self.onKey) } }
    @Published var delay: AppLockDelay { didSet { defaults.set(delay.rawValue, forKey: Self.delayKey) } }
    /// Needs Face ID or the passcode.
    @Published private(set) var isLocked: Bool { didSet { coverChanged() } }
    /// Covered only because the app is not in use.
    @Published private(set) var isShielded = false { didSet { coverChanged() } }
    /// The system's question is up.
    @Published private(set) var isAsking = false

    /// Called at once on each change, so the cover is up before the system takes its picture.
    var onCoverChange: (() -> Void)?

    let authenticator: any AppLockAuthenticating
    private let defaults: UserDefaults
    private let now: () -> ContinuousClock.Instant
    private var leftAt: ContinuousClock.Instant?
    /// Ask without a tap, once for each return.
    private var asksByItself: Bool
    private var waiting: [() -> Void] = []
    private var observers: [NSObjectProtocol] = []

    init(
        defaults: UserDefaults,
        authenticator: any AppLockAuthenticating,
        now: @escaping () -> ContinuousClock.Instant = { .now }
    ) {
        self.defaults = defaults
        self.authenticator = authenticator
        self.now = now
        let on = defaults.bool(forKey: Self.onKey)
        isOn = on
        delay = AppLockDelay(rawValue: defaults.integer(forKey: Self.delayKey)) ?? .atOnce
        // A launch always asks.
        isLocked = on
        asksByItself = on
    }

    /// For tests that say nothing about the lock.
    static func off() -> AppLock {
        AppLock(defaults: UserDefaults(suiteName: "dc.appLock.off") ?? .standard, authenticator: DeviceAuthenticator())
    }

    var isCovering: Bool { isLocked || isShielded }

    /// False while locked, also between the time running out and the screen saying so.
    var isOpen: Bool { !isLocked && !timeIsUp }

    /// Runs `action` now, or after the next unlock.
    func whenOpen(_ action: @escaping () -> Void) {
        if isOpen {
            action()
        } else {
            waiting.append(action)
        }
    }

    // MARK: The app's life

    /// The app's own notifications (not SwiftUI's scene phase: the cover must be up before the system's picture).
    func watch(_ center: NotificationCenter = .default) {
        guard observers.isEmpty else { return }
        let events: [(Notification.Name, @MainActor (AppLock) -> Void)] = [
            (UIApplication.willResignActiveNotification, { $0.resignActive() }),
            (UIApplication.didEnterBackgroundNotification, { $0.enterBackground() }),
            (UIApplication.willEnterForegroundNotification, { $0.comeBack() }),
            (UIApplication.didBecomeActiveNotification, { $0.becomeActive() })
        ]
        observers = events.map { name, event in
            center.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
                MainActor.assumeIsolated {
                    if let self { event(self) }
                }
            }
        }
    }

    func resignActive() {
        // The system's own question also makes the app inactive.
        guard isOn, !isAsking else { return }
        isShielded = true
    }

    func enterBackground() {
        guard isOn else { return }
        isShielded = true
        if leftAt == nil { leftAt = now() }
        if isLocked { asksByItself = true }
    }

    func comeBack() {
        if timeIsUp {
            asksByItself = true
            isLocked = true
        }
        leftAt = nil
        runWaiting()
    }

    func becomeActive() {
        comeBack()
        isShielded = false
        guard isLocked, asksByItself else { return }
        asksByItself = false
        Task { await unlock() }
    }

    // MARK: Asking

    func unlock() async {
        guard isLocked, !isAsking else { return }
        let answer = await ask(String(localized: "Unlock WukongMind", comment: "App lock: why Face ID or the passcode is asked for"))
        switch answer {
        case .no:
            return
        case .unavailable:
            // Without a passcode nothing could ever open it. Removing the passcode took the passcode.
            isOn = false
        case .yes:
            break
        }
        isLocked = false
        runWaiting()
    }

    /// The switch, on or off, asks first.
    func setOn(_ on: Bool) async {
        guard on != isOn, !isAsking else { return }
        let reason = on
            ? String(localized: "Turn on the app lock", comment: "App lock: why Face ID or the passcode is asked for")
            : String(localized: "Turn off the app lock", comment: "App lock: why Face ID or the passcode is asked for")
        switch await ask(reason) {
        case .yes: isOn = on
        case .unavailable: isOn = false
        case .no: break
        }
    }

    private func ask(_ reason: String) async -> AppLockAnswer {
        isAsking = true
        defer { isAsking = false }
        return await authenticator.authenticate(reason: reason)
    }

    private var timeIsUp: Bool {
        guard isOn, let leftAt else { return false }
        return leftAt.duration(to: now()) >= .seconds(delay.rawValue)
    }

    private func runWaiting() {
        guard isOpen, !waiting.isEmpty else { return }
        let actions = waiting
        waiting = []
        actions.forEach { $0() }
    }

    private func coverChanged() {
        onCoverChange?()
    }
}

#if DEBUG
/// `-dc-app-lock on|off`: the lock with its own settings and a fake in place of Face ID, for UI tests.
/// `-dc-app-lock-auth pass,cancel,…`: what the fake answers, in turn; the last one repeats (default: pass).
private enum AppLockDebug {
    @MainActor
    static func make() -> AppLock? {
        guard let value = AssistantDebug.value("-dc-app-lock") else { return nil }
        let suite = "dc.appLock.uiTest"
        guard let defaults = UserDefaults(suiteName: suite) else { return nil }
        defaults.removePersistentDomain(forName: suite)
        defaults.set(value == "on", forKey: AppLock.onKey)
        let answers = (AssistantDebug.value("-dc-app-lock-auth") ?? "pass").split(separator: ",")
        return AppLock(defaults: defaults, authenticator: Fake(answers: answers.map { $0 == "pass" ? .yes : .no }))
    }

    private final class Fake: AppLockAuthenticating {
        private var answers: [AppLockAnswer]

        init(answers: [AppLockAnswer]) {
            self.answers = answers
        }

        func method() -> AppLockMethod { .faceID }

        func authenticate(reason: String) async -> AppLockAnswer {
            answers.count > 1 ? answers.removeFirst() : answers.first ?? .yes
        }
    }
}
#endif
