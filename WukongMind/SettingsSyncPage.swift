import SwiftUI

// Settings › iCloud Sync, and the status text shared by Settings and the
// onboarding sync step. The engine is `CloudSyncController`
// (`app.cloudSync`); see docs/SYNC.md.

/// What the UI says about a sync status (pure; unit-tested).
struct SyncStatusPresentation: Equatable {
    enum Action: Equatable {
        case syncNow
    }

    var title: String
    var detail: String?
    var symbol: String
    var tint: Color
    var action: Action?
    /// Short value for the Settings root row.
    var shortLabel: String
    var isBusy = false

    var actionTitle: String? {
        switch action {
        case .syncNow: String(localized: "Sync now")
        case nil: nil
        }
    }

    init(
        title: String,
        detail: String? = nil,
        symbol: String,
        tint: Color,
        action: Action? = nil,
        shortLabel: String,
        isBusy: Bool = false
    ) {
        self.title = title
        self.detail = detail
        self.symbol = symbol
        self.tint = tint
        self.action = action
        self.shortLabel = shortLabel
        self.isBusy = isBusy
    }

    init(_ status: CloudSyncController.Status) {
        switch status {
        case .off:
            self.init(
                title: String(localized: "Sync is off"),
                detail: String(localized: "Turn on Sync with iCloud to keep your sites, summaries and chats on your iPhone and iPad."),
                symbol: "icloud.slash",
                tint: .secondary,
                shortLabel: String(localized: "Off", comment: "Sync status, short value in the Settings row: sync is off")
            )
        case .noAccount:
            self.init(
                title: String(localized: "Not signed in to iCloud"),
                detail: String(localized: "Sign in to iCloud in the Settings app to sync across your devices."),
                symbol: "person.crop.circle.badge.exclamationmark",
                tint: DCTheme.warning,
                shortLabel: String(localized: "Not signed in", comment: "Sync status, short value in the Settings row: no iCloud account")
            )
        case .restricted:
            self.init(
                title: String(localized: "iCloud isn’t available to WukongMind"),
                detail: String(localized: "iCloud is turned off for WukongMind in Settings › [your name] › iCloud."),
                symbol: "exclamationmark.icloud",
                tint: DCTheme.warning,
                shortLabel: String(localized: "Unavailable", comment: "Sync status, short value in the Settings row")
            )
        case .unavailable(let reason):
            self.init(
                title: String(localized: "iCloud is unavailable"),
                detail: reason,
                symbol: "icloud.slash",
                tint: DCTheme.warning,
                shortLabel: String(localized: "Unavailable", comment: "Sync status, short value in the Settings row")
            )
        case .syncing:
            self.init(
                title: String(localized: "Syncing…"),
                symbol: "arrow.triangle.2.circlepath.icloud",
                tint: DCTheme.goldInk,
                shortLabel: String(localized: "Syncing", comment: "Sync status, short value in the Settings row"),
                isBusy: true
            )
        case .upToDate:
            self.init(
                title: String(localized: "Up to date"),
                symbol: "checkmark.icloud.fill",
                tint: DCTheme.success,
                shortLabel: String(localized: "On", comment: "Sync status, short value in the Settings row: sync is on and up to date")
            )
        case .error(let message):
            self.init(
                title: String(localized: "Sync didn’t finish"),
                detail: message,
                symbol: "xmark.icloud",
                tint: DCTheme.danger,
                action: .syncNow,
                shortLabel: String(localized: "Error", comment: "Sync status, short value in the Settings row: the last sync failed")
            )
        }
    }
}

// MARK: - Settings root row

/// Settings root row with the sync status as its value.
struct SettingsSyncRow: View {
    @ObservedObject private var sync: CloudSyncController

    init(app: AppModel) {
        self.sync = app.cloudSync
    }

    var body: some View {
        NavigationLink(value: SettingsPage.sync) {
            SettingsRowLabel(
                page: .sync,
                value: SyncStatusPresentation(SyncDebug.status(actual: sync.status)).shortLabel
            )
        }
        .accessibilityIdentifier("settingsRow-sync")
    }
}

// MARK: - Settings › iCloud Sync

struct SettingsSyncPage: View {
    @ObservedObject var app: AppModel
    @ObservedObject private var sync: CloudSyncController
    @State private var confirmingDelete = false
    @State private var deleteError: String?
    @State private var deleting = false

    init(app: AppModel) {
        self.app = app
        self.sync = app.cloudSync
    }

    private var status: CloudSyncController.Status { SyncDebug.status(actual: sync.status) }
    /// This build has no CloudKit transport: the switch shows off and is
    /// disabled (the stored preference is kept for a CloudKit build). A DEBUG
    /// `-dc-sync-status` override wins so screenshots can show every state.
    private var lacksICloud: Bool { !SyncDebug.isOverridden && sync.transport == nil }
    private var isEnabled: Bool { SyncPageState.switchIsOn(sync: sync) }
    private var presentation: SyncStatusPresentation { SyncStatusPresentation(status) }
    private var lastSyncedAt: Date? { SyncDebug.lastSyncedAt(actual: sync.lastSyncedAt) }
    /// On, with an account that can sync (Last synced and Sync now apply).
    private var canSync: Bool {
        switch status {
        case .syncing, .upToDate, .error: isEnabled
        case .off, .noAccount, .restricted, .unavailable: false
        }
    }

    var body: some View {
        Form {
            Section {
                Toggle("Sync with iCloud", isOn: Binding(
                    get: { isEnabled },
                    set: { sync.setEnabled($0) }
                ))
                .disabled(lacksICloud)
                .accessibilityIdentifier("syncEnabled")
                SyncStatusRow(presentation: presentation) { sync.syncNow() }
                if canSync {
                    LabeledContent("Last synced") {
                        if let lastSyncedAt {
                            TimelineView(.periodic(from: .now, by: 30)) { _ in
                                Text(lastSyncedAt, format: .relative(presentation: .named))
                            }
                        } else {
                            Text("Not yet")
                        }
                    }
                    .accessibilityIdentifier("syncLastSynced")
                    if presentation.action != .syncNow {
                        Button {
                            sync.syncNow()
                        } label: {
                            // The status row says "Syncing…", once a sync has taken a moment.
                            Label("Sync now", systemImage: "arrow.triangle.2.circlepath")
                        }
                        .disabled(status == .syncing)
                        .accessibilityIdentifier("syncNow")
                    }
                }
            } footer: {
                Text("End-to-end encrypted in your own iCloud account. No server of ours in between.")
            }

            Section {
                Toggle("Sync API keys", isOn: syncAPIKeysBinding)
                    .accessibilityIdentifier("syncAPIKeys")
            } header: {
                Text("Keys")
            } footer: {
                Text(app.settings.syncAPIKeys
                    ? "Through iCloud Keychain, so you paste a key once for all your devices. Deleting a key in the app deletes it on your other devices too."
                    : "Keys stay in this device’s Keychain. Keys already in iCloud Keychain are left there for your other devices; turning this off doesn’t delete them.")
            }

            Section("What syncs") {
                Text("Sites and pins · summaries and kept chats · Ask this site answers · followed discussions · scripts · most settings")
                    .font(.subheadline)
            }
            Section("Stays on this device") {
                Text("Voice minutes · browser bar position")
                    .font(.subheadline)
            }

            Section {
                Button(role: .destructive) {
                    confirmingDelete = true
                } label: {
                    HStack {
                        Text("Delete iCloud Data…")
                        if deleting {
                            Spacer()
                            ProgressView()
                        }
                    }
                }
                .disabled(deleting)
                .accessibilityIdentifier("syncDeleteCloudData")
                // On the button: where it opens as a popover, it points here and leaves the rest of the page clear.
                .confirmationDialog(
                    "Delete iCloud data?",
                    isPresented: $confirmingDelete,
                    titleVisibility: .visible
                ) {
                    Button("Delete iCloud data", role: .destructive) {
                        deleting = true
                        Task {
                            do {
                                try await sync.deleteCloudData()
                                DCHaptics.success()
                            } catch {
                                deleteError = error.localizedDescription
                            }
                            deleting = false
                        }
                    }
                    Button("Cancel", role: .cancel) {}
                } message: {
                    Text("Removes WukongMind’s data from iCloud on all your devices. Data on this device is kept, and sync turns off here.")
                }
            } footer: {
                Text("Removes WukongMind’s data from iCloud. What’s on this device stays.")
            }
        }
        .formStyle(.grouped)
        .accessibilityIdentifier("syncPage")
        .alert(
            "Couldn’t delete iCloud data",
            isPresented: Binding(get: { deleteError != nil }, set: { if !$0 { deleteError = nil } })
        ) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(deleteError ?? "")
        }
    }

    private var syncAPIKeysBinding: Binding<Bool> {
        Binding(
            get: { app.settings.syncAPIKeys },
            set: { on in
                // The key store follows through `RootView`'s onChange.
                app.settings.syncAPIKeys = on
                app.saveSettings()
            }
        )
    }
}

/// The "Status" row: the status as its value (coloured), its explanation
/// below, and "Sync now" after an error.
struct SyncStatusRow: View {
    let presentation: SyncStatusPresentation
    let perform: () -> Void
    /// A sync shows "Syncing…" only once it has taken this long.
    static let delay = Duration.milliseconds(400)
    /// The last status that was not a sync in progress: it stays up while a sync has only just started.
    @State private var settled: SyncStatusPresentation?

    var body: some View {
        DelayedProgressView(isLoading: presentation.isBusy, delay: SyncStatusRow.delay) { phase in
            switch phase {
            case .waiting: row(settled ?? presentation).opacity(settled == nil ? 0 : 1)
            case .spinner: row(SyncStatusPresentation(.syncing))
            case .done: row(presentation)
            }
        }
        .onChange(of: presentation, initial: true) { _, new in
            if !new.isBusy { settled = new }
        }
    }

    private func row(_ presentation: SyncStatusPresentation) -> some View {
        VStack(alignment: .leading, spacing: DCTheme.spacingS) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: DCTheme.spacingS) {
                    Text("Status")
                    Spacer(minLength: DCTheme.spacingS)
                    if presentation.isBusy { ProgressView().controlSize(.small) }
                    Text(presentation.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(presentation.tint)
                        .multilineTextAlignment(.trailing)
                }
                if let detail = presentation.detail {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("syncStatus")
            if presentation.action != nil, let title = presentation.actionTitle {
                Button(title, action: perform)
                    .accessibilityIdentifier("syncStatusAction")
            }
        }
    }
}

/// What the "Sync with iCloud" switch shows (unit-tested).
enum SyncPageState {
    @MainActor static func switchIsOn(sync: CloudSyncController) -> Bool {
        (SyncDebug.isOverridden || sync.transport != nil) && SyncDebug.isEnabled(actual: sync.isEnabled)
    }

    @MainActor static func switchIsEnabled(sync: CloudSyncController) -> Bool {
        SyncDebug.isOverridden || sync.transport != nil
    }
}

// MARK: - DEBUG screenshots

/// DEBUG `-dc-sync-status <off|noAccount|restricted|unavailable|syncing|upToDate|error>`
/// overrides the status shown by the sync UI (screenshots only; the engine
/// is untouched). The toggle and a last-synced time follow it.
enum SyncDebug {
    private static var override: CloudSyncController.Status? {
        #if DEBUG
        if let value = OnboardingDebug.value(after: "-dc-sync-status") { return parse(value) }
        #endif
        return nil
    }

    static var isOverridden: Bool { override != nil }

    static func status(actual: CloudSyncController.Status) -> CloudSyncController.Status {
        override ?? actual
    }

    static func isEnabled(actual: Bool) -> Bool {
        guard let override else { return actual }
        return override != .off
    }

    static func lastSyncedAt(actual: Date?) -> Date? {
        guard let override else { return actual }
        switch override {
        case .upToDate, .syncing, .error: return Date().addingTimeInterval(-4 * 60)
        default: return nil
        }
    }

    static func parse(_ value: String) -> CloudSyncController.Status? {
        switch value.lowercased().replacingOccurrences(of: "-", with: "") {
        case "off": .off
        case "noaccount": .noAccount
        case "restricted": .restricted
        case "unavailable": .unavailable(String(localized: "iCloud is temporarily unavailable. WukongMind will try again automatically."))
        case "syncing": .syncing
        case "uptodate", "on": .upToDate
        case "error": .error(String(localized: "Couldn’t reach iCloud. Check your connection and try again."))
        default: nil
        }
    }
}
