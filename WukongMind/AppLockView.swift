import SwiftUI
import UIKit

// The app lock's cover and its switch (AppLock.swift).

/// The cover is its own window above sheets, covers and alerts.
@MainActor
final class AppLockCover {
    static let shared = AppLockCover()

    private var windows: [ObjectIdentifier: UIWindow] = [:]
    /// The app's windows this hid from VoiceOver, and the one that had the keyboard.
    private var hidden: [UIWindow] = []
    private weak var keyBefore: UIWindow?

    func update(_ lock: AppLock) {
        guard lock.isCovering else { return remove() }
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        for scene in scenes {
            let cover = windows[ObjectIdentifier(scene)] ?? makeWindow(in: scene, lock: lock)
            for window in scene.windows where window !== cover && window.windowLevel < cover.windowLevel {
                // Only a lock and leaving take the keyboard away, not a look at Control Center.
                if lock.isLocked || UIApplication.shared.applicationState == .background {
                    window.endEditing(true)
                }
                if !window.accessibilityElementsHidden {
                    window.accessibilityElementsHidden = true
                    hidden.append(window)
                }
            }
            // Keys of a hardware keyboard go to the cover.
            if lock.isLocked, !cover.isKeyWindow {
                if keyBefore == nil { keyBefore = scene.keyWindow }
                cover.makeKeyAndVisible()
                UIAccessibility.post(notification: .screenChanged, argument: nil)
            }
        }
    }

    private func makeWindow(in scene: UIWindowScene, lock: AppLock) -> UIWindow {
        let window = UIWindow(windowScene: scene)
        window.windowLevel = .alert + 1
        window.rootViewController = UIHostingController(rootView: AppLockCoverView(lock: lock))
        window.rootViewController?.view.accessibilityViewIsModal = true
        window.isHidden = false
        windows[ObjectIdentifier(scene)] = window
        return window
    }

    private func remove() {
        guard !windows.isEmpty else { return }
        windows.values.forEach { $0.isHidden = true }
        windows = [:]
        hidden.forEach { $0.accessibilityElementsHidden = false }
        hidden = []
        (keyBefore ?? UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.windows.first { $0.windowLevel == .normal } }.first)?
            .makeKey()
        keyBefore = nil
        UIAccessibility.post(notification: .screenChanged, argument: nil)
    }
}

/// In the root view: the cover goes up with the first frame, before anything of the app is seen.
struct AppLockCoverInstaller: UIViewRepresentable {
    let lock: AppLock

    func makeUIView(context: Context) -> UIView {
        let view = Probe()
        view.lock = lock
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {}

    private final class Probe: UIView {
        var lock: AppLock?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard window != nil, let lock else { return }
            lock.onCoverChange = { [weak lock] in
                if let lock { AppLockCover.shared.update(lock) }
            }
            AppLockCover.shared.update(lock)
        }
    }
}

/// The seal on a plain ground; the button only while locked.
struct AppLockCoverView: View {
    @ObservedObject var lock: AppLock

    var body: some View {
        ZStack {
            DCTheme.ground.ignoresSafeArea()
            VStack(spacing: DCTheme.spacingL) {
                BrandMark(size: 96)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(Text("WukongMind is locked", comment: "App lock: VoiceOver label of the logo on the cover"))
                    .accessibilityIdentifier("appLockSeal")
                if lock.isLocked {
                    Button {
                        Task { await lock.unlock() }
                    } label: {
                        Text("Unlock", comment: "App lock: button on the cover")
                    }
                    .buttonStyle(DCButtonStyle())
                    .disabled(lock.isAsking)
                    .accessibilityIdentifier("appLockUnlock")
                }
            }
            .padding(DCTheme.spacingL)
        }
    }
}

/// Settings › Data & privacy.
struct AppLockSection: View {
    @ObservedObject var lock: AppLock
    /// Read once: asking the system is not free.
    @State private var method: AppLockMethod?

    var body: some View {
        Section {
            Toggle(isOn: Binding(get: { lock.isOn }, set: { on in Task { await lock.setOn(on) } })) {
                title
            }
            .disabled(lock.isAsking || (method == AppLockMethod.none && !lock.isOn))
            .accessibilityIdentifier("appLockSwitch")
            if lock.isOn {
                Picker(selection: $lock.delay) {
                    ForEach(AppLockDelay.allCases) { delay in
                        label(delay).tag(delay)
                    }
                } label: {
                    Text("Lock", comment: "App lock: how soon after leaving the app it locks")
                }
                .accessibilityIdentifier("appLockDelay")
            }
        } header: {
            Text("App lock", comment: "Settings: section header")
        } footer: {
            if method == AppLockMethod.none {
                Text("Set a passcode on this device to use the app lock.", comment: "Settings: app lock footer")
            } else {
                Text("Hides WukongMind in the app switcher and asks when you come back. Your device passcode always works. Tasks and read aloud go on.", comment: "Settings: app lock footer")
            }
        }
        .onAppear { method = lock.authenticator.method() }
    }

    private var title: Text {
        switch method {
        case .faceID: Text("Require Face ID", comment: "Settings: app lock switch")
        case .touchID: Text("Require Touch ID", comment: "Settings: app lock switch")
        case .opticID: Text("Require Optic ID", comment: "Settings: app lock switch")
        default: Text("Require Passcode", comment: "Settings: app lock switch")
        }
    }

    private func label(_ delay: AppLockDelay) -> Text {
        switch delay {
        case .atOnce: Text("At once", comment: "App lock: locks as soon as the app is left")
        case .oneMinute: Text("After 1 minute", comment: "App lock: how soon it locks")
        case .fifteenMinutes: Text("After 15 minutes", comment: "App lock: how soon it locks")
        }
    }
}
