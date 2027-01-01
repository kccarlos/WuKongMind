import SwiftUI
import UIKit
import UserNotifications

/// Settings › Agent: the switch for notices about runs, and what to do when iOS does not allow them.
struct RunNoticesSetting: View {
    @ObservedObject var app: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var status = UNAuthorizationStatus.notDetermined

    private var isOn: Binding<Bool> {
        Binding(
            get: { app.settings.agentRunNotices },
            set: { on in
                if on {
                    Task {
                        await app.turnOnRunNotices()
                        await readStatus()
                    }
                } else {
                    app.settings.agentRunNotices = false
                    app.saveSettings()
                }
            }
        )
    }

    var body: some View {
        Section {
            Toggle(isOn: isOn) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Tell me when a task ends", comment: "Settings › Agent switch: a notification when an Agent run ends while the app is not open")
                    Text("Also when it needs you or pauses, while you are in another app", comment: "Settings › Agent subtitle of the switch Tell me when a task ends")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .accessibilityIdentifier("agentRunNotices")
            if app.settings.agentRunNotices, status == .denied {
                VStack(alignment: .leading, spacing: DCTheme.spacingS) {
                    Label {
                        Text("iOS does not allow notifications from WukongMind.", comment: "Settings › Agent, under the switch Tell me when a task ends, when the person turned notifications off for the app")
                    } icon: {
                        Image(systemName: "bell.slash")
                    }
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    Button("Open the Settings app") {
                        if let url = URL(string: UIApplication.openNotificationSettingsURLString) { UIApplication.shared.open(url) }
                    }
                    .accessibilityIdentifier("agentRunNoticesOpenSettings")
                }
            }
        } footer: {
            Text("A notice names the site, never your question or the answer.", comment: "Settings › Agent footer under the switch Tell me when a task ends")
        }
        // Also after a trip to iOS Settings.
        .task(id: scenePhase) { await readStatus() }
    }

    private func readStatus() async {
        status = await app.notifier.backend.authorizationStatus()
    }
}
