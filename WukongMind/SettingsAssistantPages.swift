import SwiftUI
import UniformTypeIdentifiers

// Settings › Agent, Audit log, Sites, Following, and Browser.

/// "55k characters" (shared with the summary batch label, so both read and
/// translate the same way).
private func characters(_ value: Int) -> String {
    SummaryBatchLimit.label(value)
}

/// Plain-language explanation shown above a control.
private struct SettingExplanation: View {
    let title: LocalizedStringKey
    let value: String
    let detail: LocalizedStringKey

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(title)
                Spacer()
                Text(value)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
            Text(detail)
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

// MARK: - Sites

struct SettingsSitesPage: View {
    @ObservedObject var app: AppModel

    var body: some View {
        Form {
            Section {
                NavigationLink(value: SettingsPage.forums) {
                    SettingsIconRow {
                        SettingsIcon(page: .forums)
                    } title: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(SettingsPage.forums.title)
                            Text("Pinned and visited sites", comment: "Settings › Sites › Pinned sites row subtitle")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    } trailing: {
                        Text("\(app.forums.count)")
                            .foregroundStyle(.secondary)
                            .monospacedDigit()
                    }
                }
                .accessibilityIdentifier("settingsRow-forums")

                NavigationLink(value: SettingsPage.watched) {
                    SettingsIconRow {
                        SettingsIcon(page: .watched)
                    } title: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(SettingsPage.watched.title)
                            Text("Check for new replies", comment: "Settings › Sites › Following row subtitle")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    } trailing: {
                        if !app.watchedTopics.isEmpty {
                            Text("\(app.watchedTopics.count)")
                                .foregroundStyle(.secondary)
                                .monospacedDigit()
                        }
                    }
                }
                .accessibilityIdentifier("settingsRow-watched")
            } header: {
                Text("Saved", comment: "Settings › Sites section header for pinned sites and followed discussions")
            }

            ForumRequestPaceSection(app: app)

            ContentBlockingSettingsSections(app: app, rules: app.contentRules)
            LinkSettingsSections(app: app)
        }
        .formStyle(.grouped)
        .accessibilityIdentifier("sitesSettingsPage")
    }
}

/// Settings › Sites › Reading pace: how quickly topics are read.
private struct ForumRequestPaceSection: View {
    @ObservedObject var app: AppModel

    var body: some View {
        Section {
            Toggle("Limit request rate", isOn: $app.settings.forumRateLimitingEnabled)
                .tint(DCTheme.goldInk)
                .accessibilityIdentifier("forumRateLimitingEnabled")
            if app.settings.forumRateLimitingEnabled {
                Picker(selection: $app.settings.forumRequestPace) {
                    ForEach(ForumRequestPace.allCases) { pace in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(pace.title)
                            Text(pace.detail)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .tag(pace)
                        .accessibilityIdentifier("forumRequestPace-\(pace.rawValue)")
                    }
                } label: {
                    Text("Reading pace")
                }
                .pickerStyle(.inline)
                .labelsHidden()
                .accessibilityIdentifier("forumRequestPace")
            }
        } header: {
            Text("Reading pace")
        } footer: {
            Text(footer)
        }
        .onChange(of: app.settings.forumRateLimitingEnabled) { app.saveSettings() }
        .onChange(of: app.settings.forumRequestPace) { app.saveSettings() }
    }

    private var footer: String {
        guard app.settings.forumRateLimitingEnabled else {
            return String(localized: "Requests are sent immediately without per-site spacing or concurrency limits. Work that’s already running keeps its pace.", comment: "Settings › Sites › Reading pace footer when rate limiting is off")
        }
        var sentences = [
            String(localized: "Sites are run by people who pay for their servers. Reading a long thread one page at a time keeps WukongMind a polite visitor and avoids being rate limited.", comment: "Settings › Sites › Reading pace footer")
        ]
        switch app.settings.forumRequestPace {
        case .gentle:
            sentences.append(String(localized: "Long pages take longer to read: a page of 2,000 posts takes about 20 seconds.", comment: "Reading pace footer for the Gentle pace (20 pages of 100 posts at 1 per second)"))
        case .standard:
            sentences.append(String(localized: "A page of 2,000 posts takes about 10 seconds.", comment: "Reading pace footer for the Standard pace"))
        case .fast:
            sentences.append(String(localized: "Fast reads long threads quickest but puts the most load on the site. Use it on sites you run or where you know it’s welcome.", comment: "Reading pace footer for the Fast pace"))
        }
        sentences.append(String(localized: "Work that’s already running keeps its pace.", comment: "Reading pace footer"))
        return sentences.joined(separator: " ")
    }
}

// MARK: - Agent

struct SettingsAgentPage: View {
    @ObservedObject var app: AppModel

    @State private var auditStepCount = 0

    private var headerTitle: String {
        app.hasConfiguredModel(for: .browserAgent)
            ? app.modelLabel(for: .browserAgent)
            : app.providerSummary(for: .browserAgent)
    }

    private var headerSubtitle: String {
        let roleSubtitle = String(localized: "Agent model", comment: "Settings › Agent header subtitle under the selected model name")
        guard app.hasConfiguredModel(for: .browserAgent) else { return roleSubtitle }
        return "\(app.selection(for: .browserAgent).provider.displayName) · \(roleSubtitle)"
    }

    var body: some View {
        Form {
            Section {
                NavigationLink {
                    ModelRolePage(app: app, role: .browserAgent)
                } label: {
                    SettingsIconRow {
                        DCListIconTile(kind: .agent, size: 44)
                    } title: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(headerTitle)
                                .font(.subheadline.weight(.semibold))
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Text(headerSubtitle)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    } trailing: {
                        Text("Change", comment: "Settings › Agent header link to change the Agent model")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(DCTheme.goldInk)
                    }
                    .padding(.vertical, DCTheme.spacingXS)
                }
                .accessibilityIdentifier("browserAgentModelRow")
            }

            Section {
                Stepper(
                    "Step limit: \(app.settings.browserAgentMaxSteps)",
                    value: Binding(
                        get: { app.settings.browserAgentMaxSteps },
                        set: { app.settings.browserAgentMaxSteps = BrowserAgentLimits.clampSteps($0) }
                    ),
                    in: BrowserAgentLimits.stepRange
                )
                .accessibilityIdentifier("browserAgentMaxSteps")

                VStack(alignment: .leading, spacing: DCTheme.spacingS) {
                    SettingExplanation(
                        title: "Result size",
                        value: characters(app.settings.browserAgentTruncationLimit),
                        detail: "Maximum size of each page read or JavaScript result sent back to the model."
                    )
                    Slider(
                        value: Binding(
                            get: { Double(app.settings.browserAgentTruncationLimit) },
                            set: { app.settings.browserAgentTruncationLimit = BrowserAgentLimits.clampTruncationLimit(Int($0)) }
                        ),
                        in: Double(BrowserAgentLimits.truncationRange.lowerBound)...Double(BrowserAgentLimits.truncationRange.upperBound),
                        step: 1_000
                    )
                    .tint(DCTheme.goldInk)
                    .accessibilityLabel("Result size")
                    .accessibilityValue(characters(app.settings.browserAgentTruncationLimit))
                    .accessibilityIdentifier("browserAgentTruncationLimit")
                }
            } header: {
                Text("Runs", comment: "Settings › Agent section header for step and result limits")
            } footer: {
                Text("Defaults: \(BrowserAgentLimits.defaultMaxSteps) steps, \(characters(BrowserAgentLimits.defaultTruncationLimit)) per tool result.")
            }

            RunNoticesSetting(app: app)

            Section {
                Toggle("Confirm before writes", isOn: $app.settings.agentConfirmBeforeWrites)
                    .accessibilityIdentifier("agentConfirmBeforeWrites")
                Toggle(isOn: $app.settings.agentShareCookieValues) {
                    Text("Give cookie values to the model", comment: "Settings › Agent switch allowing cookie values to be sent to the AI model")
                }
                .accessibilityIdentifier("agentShareCookieValues")
                Toggle(isOn: $app.settings.agentSaveScriptsWithoutAsking) {
                    Text("Save scripts without asking", comment: "Settings › Agent switch allowing the Agent to save scripts without an approval sheet")
                }
                .accessibilityIdentifier("agentSaveScriptsWithoutAsking")
            } header: {
                Text("Safety", comment: "Settings › Agent section header for confirmation settings")
            } footer: {
                Text(
                    "Confirm before writes asks before the Agent clicks, types or chooses on a page, sends a network request, posts a notification, or runs a script tool that can make changes (it does not prompt for JavaScript on the open page). Reading cookies, and sending your login to another site, always ask; cookie values stay hidden unless Give cookie values to the model is on. Saving or updating a script asks for approval unless Save scripts without asking is on.",
                    comment: "Settings › Agent › Safety footer explaining the safety switches"
                )
            }

            Section {
                NavigationLink {
                    SettingsSuggestionsPage(app: app)
                } label: {
                    SettingsIconRow {
                        SettingsIcon(symbol: "text.bubble", tint: DCTheme.ink)
                    } title: {
                        Text("Suggestions", comment: "Accessibility label of the suggestion row above the Agent composer")
                    } trailing: {
                        EmptyView()
                    }
                }
                .accessibilityIdentifier("settingsRow-suggestions")
            }

            Section {
                Toggle(isOn: $app.settings.agentPageToolsEnabled) {
                    Text("Page tools", comment: "Settings › Agent switch enabling learned site readers and tools pages register")
                }
                .accessibilityIdentifier("agentPageToolsEnabled")
            } footer: {
                Text(
                    "Let the Agent learn to read unfamiliar sites and use tools a page or script offers. A site's own tools always ask first.",
                    comment: "Settings › Agent footer explaining the Page tools switch"
                )
            }

            Section {
                NavigationLink {
                    SettingsAuditLogPage(app: app)
                } label: {
                    SettingsIconRow {
                        SettingsIcon(symbol: "list.bullet.clipboard", tint: DCTheme.ink)
                    } title: {
                        Text("Audit log", comment: "Settings › Agent › Records row opening the tool-call audit log")
                    } trailing: {
                        Text("\(auditStepCount)")
                            .foregroundStyle(.secondary)
                            .monospacedDigit()
                    }
                }
                .accessibilityIdentifier("settingsRow-auditLog")
                SettingsWorkspaceRow()
            } header: {
                Text("Records", comment: "Settings › Agent section header for the audit log")
            }

            Section {
                Toggle(isOn: $app.settings.agentDeveloperMode) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Developer mode", comment: "Settings › Agent switch showing raw tool payloads")
                        Text("Show raw requests, tokens per step, what the voice model does, and task export", comment: "Settings › Agent subtitle for Developer mode")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .accessibilityIdentifier("agentDeveloperMode")
                Toggle(isOn: $app.settings.saveFailedTasksForFeedback) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Save failed tasks for feedback", comment: "Settings › Agent › Developer switch: save the export of a task that ends in an error")
                        Text("A task that ends in an error is saved for TestFlight feedback", comment: "Settings › Agent subtitle for Save failed tasks for feedback")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .accessibilityIdentifier("saveFailedTasksForFeedback")
                if app.settings.agentDeveloperMode {
                    AppStateDigestView(app: app)
                    StateStorageReadoutView(app: app)
                }
            } header: {
                Text("Developer", comment: "Settings › Agent section header for developer diagnostics")
            }

            Section {
                Stepper(
                    "Pages to read: \(app.settings.agentMaxTopicReads)",
                    value: Binding(
                        get: { app.settings.agentMaxTopicReads },
                        set: { app.settings.agentMaxTopicReads = AgentLimits.clampTopicReads($0) }
                    ),
                    in: AgentLimits.topicReadRange
                )
                .accessibilityIdentifier("agentMaxTopicReads")

                VStack(alignment: .leading, spacing: DCTheme.spacingS) {
                    SettingExplanation(
                        title: "Read size",
                        value: characters(app.settings.agentReadLimit),
                        detail: "How much of each page it reads. Larger reads catch more detail in long discussions."
                    )
                    Slider(
                        value: Binding(
                            get: { Double(app.settings.agentReadLimit) },
                            set: { app.settings.agentReadLimit = AgentLimits.clampReadLimit(Int($0)) }
                        ),
                        in: Double(AgentLimits.readLimitRange.lowerBound)...Double(AgentLimits.readLimitRange.upperBound),
                        step: 5_000
                    )
                    .tint(DCTheme.goldInk)
                    .accessibilityLabel("Context per page read")
                    .accessibilityValue(characters(app.settings.agentReadLimit))
                    .accessibilityIdentifier("agentReadLimit")
                }
            } header: {
                Text("Site tools", comment: "Settings › Agent section header for the limits the site tools read")
            } footer: {
                Text("Used when the Agent searches and reads a site. Defaults: \(AgentLimits.defaultMaxTopicReads) pages, \(characters(AgentLimits.defaultReadLimit)) per page.")
            }

            if app.settings.agentMaxTopicReads != AgentLimits.defaultMaxTopicReads
                || app.settings.agentReadLimit != AgentLimits.defaultReadLimit
                || app.settings.browserAgentMaxSteps != BrowserAgentLimits.defaultMaxSteps
                || app.settings.browserAgentTruncationLimit != BrowserAgentLimits.defaultTruncationLimit {
                Section {
                    Button("Restore defaults") {
                        app.settings.agentMaxTopicReads = AgentLimits.defaultMaxTopicReads
                        app.settings.agentReadLimit = AgentLimits.defaultReadLimit
                        app.settings.browserAgentMaxSteps = BrowserAgentLimits.defaultMaxSteps
                        app.settings.browserAgentTruncationLimit = BrowserAgentLimits.defaultTruncationLimit
                    }
                    .accessibilityIdentifier("restoreAgentDefaults")
                }
            }
        }
        .formStyle(.grouped)
        .accessibilityIdentifier("agentSettingsPage")
        .task {
            let log = app.auditLog
            auditStepCount = await Task.detached { log.stepCount }.value
        }
        .onChange(of: app.settings.agentConfirmBeforeWrites) { app.saveSettings() }
        .onChange(of: app.settings.agentShareCookieValues) { app.saveSettings() }
        .onChange(of: app.settings.agentSaveScriptsWithoutAsking) { app.saveSettings() }
        .onChange(of: app.settings.agentPageToolsEnabled) { app.saveSettings() }
        .onChange(of: app.settings.agentDeveloperMode) { app.saveSettings() }
        .onChange(of: app.settings.saveFailedTasksForFeedback) { app.saveSettings() }
        .onChange(of: app.settings.agentMaxTopicReads) { app.saveSettings() }
        .onChange(of: app.settings.agentReadLimit) { app.saveSettings() }
        .onChange(of: app.settings.browserAgentMaxSteps) { app.saveSettings() }
        .onChange(of: app.settings.browserAgentTruncationLimit) { app.saveSettings() }
    }
}

private struct StateStorageReadoutView: View {
    @ObservedObject var app: AppModel
    @State private var stats: StateStorageStats?

    var body: some View {
        Text(verbatim: stats?.formattedLine ?? "state.json: …")
            .font(DCType.code)
            .foregroundStyle(.secondary)
            .textSelection(.enabled)
            .accessibilityIdentifier("devStateStorageReadout")
            .task {
                stats = await app.measureStateStorageStats()
            }
    }
}

/// The on-disk audit log: one section per day, each task a row that pushes its steps.
struct SettingsAuditLogPage: View {
    @ObservedObject var app: AppModel
    var focus: AuditLogRequest?
    @State private var days: [AuditDay] = []
    @State private var openTask: AuditTask?
    @State private var focusHandled = false
    @State private var confirmingClear = false

    var body: some View {
        Form {
            if days.isEmpty {
                Section {
                    Text("No tool calls recorded yet.", comment: "Settings › Agent › Audit log empty state")
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("auditLogEmptyState")
                } footer: {
                    Text("Every tool call's time, arguments and result summary appear here as the Agent works.")
                }
            } else {
                ForEach(days) { day in
                    Section {
                        ForEach(day.tasks) { task in
                            Button {
                                openTask = task
                            } label: {
                                AuditTaskRow(task: task)
                            }
                            .foregroundStyle(.primary)
                            .accessibilityIdentifier("auditTaskRow-\(task.id)")
                        }
                    } header: {
                        Text(verbatim: day.id)
                    }
                }
                Section {
                    Button(role: .destructive) {
                        confirmingClear = true
                    } label: {
                        Text("Clear audit log", comment: "Settings › Agent › Audit log destructive button")
                    }
                    .accessibilityIdentifier("auditClear")
                } footer: {
                    Text("Removes every recorded task from this device. It can't be undone.")
                }
            }
        }
        .formStyle(.grouped)
        .dcGroupedBackground()
        .tint(DCTheme.goldInk)
        .navigationTitle(Text("Audit log", comment: "Navigation bar title of the Agent audit log screen"))
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(item: $openTask) { task in
            AuditTaskPage(app: app, task: task, focusStep: focus?.taskID == task.id ? focus?.step : nil)
        }
        .confirmationDialog(
            String(localized: "Clear the audit log?", comment: "Confirmation title for clearing the audit log"),
            isPresented: $confirmingClear,
            titleVisibility: .visible
        ) {
            Button(String(localized: "Clear audit log", comment: "Confirm clearing the audit log"), role: .destructive) {
                app.auditLog.clear()
                days = []
            }
        }
        .onAppear {
            days = app.auditLog.days()
            if !focusHandled, let taskID = focus?.taskID {
                focusHandled = true
                openTask = days.flatMap(\.tasks).first { $0.id == taskID }
            }
        }
        .accessibilityIdentifier("auditLogPage")
    }
}

private struct AuditTaskRow: View {
    let task: AuditTask

    var body: some View {
        HStack(spacing: DCTheme.spacingM) {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: task.prompt.split(separator: "\n").first.map(String.init) ?? "")
                    .lineLimit(2)
                Text(verbatim: detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: DCTheme.spacingS)
            if task.hasError {
                DCSeal(text: String(localized: "Error", comment: "Audit log badge for a failed tool call"), variant: .state(.error))
            }
            Image(systemName: "chevron.right")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.tertiary)
        }
        .contentShape(Rectangle())
    }

    private var detail: String {
        let count = task.steps.count
        let time = task.start.formatted(date: .omitted, time: .shortened)
        let steps = String(localized: "\(count) steps", comment: "Audit log task row: number of steps")
        return [task.host, steps, time].compactMap { $0 }.joined(separator: " · ")
    }
}

/// One task's steps, in order. Opens at `focusStep` when set ("View in audit log").
struct AuditTaskPage: View {
    @ObservedObject var app: AppModel
    let task: AuditTask
    var focusStep: Int?
    @State private var exportTaskID: String?

    var body: some View {
        ScrollViewReader { proxy in
            Form {
                Section {
                    ForEach(Array(task.steps.enumerated()), id: \.element.id) { index, step in
                        let rowNumber = step.step ?? (index + 1)
                        stepRow(step)
                            .id(rowNumber)
                            .accessibilityIdentifier("auditStepRow-\(rowNumber)")
                    }
                } header: {
                    Text(verbatim: task.start.formatted(date: .abbreviated, time: .shortened))
                } footer: {
                    if let model = task.model {
                        Text(verbatim: [model, task.provider].compactMap { $0 }.joined(separator: " · "))
                    }
                }
                if app.settings.agentDeveloperMode {
                    let states = task.lines.filter { $0.kind == .state }
                    if !states.isEmpty {
                        Section {
                            ForEach(states) { entry in
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(verbatim: entry.state?.description ?? "")
                                        .font(DCType.code)
                                    Text(verbatim: entry.time.formatted(date: .omitted, time: .standard))
                                        .font(.caption2)
                                        .foregroundStyle(.tertiary)
                                }
                            }
                        } header: {
                            Text(verbatim: "State")
                        }
                    }
                }
            }
            .onAppear {
                if let focusStep { proxy.scrollTo(focusStep, anchor: .top) }
            }
        }
        .formStyle(.grouped)
        .dcGroupedBackground()
        .tint(DCTheme.goldInk)
        .navigationTitle(Text(verbatim: task.prompt.split(separator: "\n").first.map(String.init) ?? ""))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if app.settings.agentDeveloperMode, !task.id.hasPrefix("script:"), !task.id.hasPrefix("trial:") {
                ToolbarItem(placement: .primaryAction) {
                    Button(String(localized: "Export", comment: "Audit log task page: export this task as a file (developer mode)")) {
                        exportTaskID = task.id
                    }
                    .accessibilityIdentifier("auditExportTask")
                }
            }
        }
        .taskExportPrompt(app: app, taskID: $exportTaskID)
    }

    private func stepRow(_ step: AuditLine) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(verbatim: DCToolLabel.browser(step.tool ?? "", argumentsJSON: step.arguments, running: false))
                    .font(.body.weight(.medium))
                Spacer()
                if step.isError == true {
                    DCSeal(text: String(localized: "Error", comment: "Audit log badge for a failed tool call"), variant: .state(.error))
                } else if let status = step.status {
                    DCSeal(text: "\(status)", variant: .outline)
                } else {
                    DCSeal(text: "#\(step.step ?? 0)", variant: .outline)
                }
            }
            if let url = step.url {
                Text(verbatim: "\(step.method ?? "GET") \(url)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(step.kind == .scriptRequest ? nil : 3)
            } else if let arguments = step.arguments, !arguments.isEmpty, arguments != "{}" {
                Text(verbatim: AuditLine.clip(arguments, 120))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            if (step.kind == .scriptRequest || step.kind == .scriptAI), let pageURL = step.pageURL {
                Text(verbatim: pageURL)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            if let summary = step.resultSummary {
                Text(verbatim: summary)
                    .font(.caption)
                    .foregroundStyle(step.isError == true ? DCTheme.danger : .secondary)
                    .lineLimit(3)
            }
            if let warning = step.warning {
                Text(verbatim: warning)
                    .font(.caption)
                    .foregroundStyle(DCTheme.warning)
            }
            Text(verbatim: timing(step))
                .font(.caption2)
                .foregroundStyle(.tertiary)
            if app.settings.agentDeveloperMode {
                Text(verbatim: step.tool ?? "")
                    .font(DCType.code)
                    .foregroundStyle(.secondary)
                if let arguments = step.arguments {
                    Text(verbatim: arguments)
                        .font(DCType.code)
                        .foregroundStyle(.secondary)
                        .lineLimit(6)
                }
            }
        }
        .padding(.vertical, 2)
    }

    private func timing(_ step: AuditLine) -> String {
        let time = step.time.formatted(date: .omitted, time: .standard)
        guard let ms = step.durationMs else { return time }
        return "\(time) · " + BrowserAgentPanelView.formatDuration(Double(ms) / 1000)
    }
}

/// Opens the system document picker at a workspace folder using public UIKit API.
struct WorkspaceFilesPicker: UIViewControllerRepresentable {
    let directoryURL: URL
    var onDismiss: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onDismiss: onDismiss)
    }

    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item, .folder])
        picker.directoryURL = directoryURL
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIDocumentPickerViewController, context: Context) {}

    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        let onDismiss: () -> Void

        init(onDismiss: @escaping () -> Void) {
            self.onDismiss = onDismiss
        }

        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
            onDismiss()
        }

        func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
            onDismiss()
        }
    }
}

/// Settings › Agent › Records › Workspace: the folder's size, opening the Files picker at it.
struct SettingsWorkspaceRow: View {
    @State private var size: Int64 = 0
    @State private var showingPicker = false
    @State private var openFailed = false

    private var folder: URL? {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
    }

    var body: some View {
        Button {
            guard folder != nil else {
                openFailed = true
                return
            }
            showingPicker = true
        } label: {
            SettingsIconRow {
                SettingsIcon(symbol: "folder", tint: DCTheme.ink)
            } title: {
                Text("Workspace", comment: "Settings › Agent › Records row opening the Agent's files in the Files app")
                    .foregroundStyle(Color.primary)
            } trailing: {
                Text(verbatim: ByteCountFormatter.string(fromByteCount: size, countStyle: .file))
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
        }
        .accessibilityIdentifier("settingsRow-workspace")
        .task { size = Self.folderSize(folder) }
        .sheet(isPresented: $showingPicker) {
            if let folder {
                WorkspaceFilesPicker(directoryURL: folder) {
                    showingPicker = false
                }
            }
        }
        if openFailed {
            Text("In the Files app: On My iPhone › WukongMind", comment: "Settings › Agent › Workspace footer when the Files app can't be opened")
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
    }

    static func folderSize(_ url: URL?) -> Int64 {
        url.map(AgentWorkspace.treeSize) ?? 0
    }
}

// MARK: - Following

struct SettingsWatchedPage: View {
    @ObservedObject var app: AppModel

    var body: some View {
        Form {
            Section {
                HStack(spacing: DCTheme.spacingM) {
                    Text("Notifications")
                    Spacer()
                    if app.notificationsAuthorized {
                        Label("On", systemImage: "checkmark.circle.fill")
                            .foregroundStyle(DCTheme.success)
                            .font(.subheadline.weight(.semibold))
                    } else {
                        Button("Turn on") { app.requestNotificationAuthorization() }
                            .fontWeight(.semibold)
                            .accessibilityIdentifier("enableNotifications")
                    }
                }
                Toggle(isOn: $app.settings.watchAutoRefreshSummaries) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Refresh their summaries")
                        Text("When new replies arrive, with your Summaries model", comment: "Settings › Sites › Following toggle subtitle")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .tint(DCTheme.goldInk)
                .accessibilityIdentifier("watchAutoRefresh")
            } footer: {
                Text("Checked when you open WukongMind, every 30 minutes while it’s open, and now and then in the background.")
            }

            Section {
                if app.watchedTopics.isEmpty {
                    Text("You’re not following any discussions yet.")
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(app.watchedTopics) { watched in
                        Button {
                            DCHaptics.tap()
                            app.openWatched(watched)
                        } label: {
                            HStack(spacing: DCTheme.spacingM) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(watched.title)
                                        .foregroundStyle(.primary)
                                        .lineLimit(2)
                                    Text(app.forum(for: watched.siteURL)?.displayName ?? ForumSite.host(of: watched.siteURL))
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer(minLength: DCTheme.spacingS)
                                if watched.newReplies > 0 {
                                    DCSeal(
                                        text: String(localized: "\(watched.newReplies) new", comment: "Badge: number of new replies in a watched topic"),
                                        variant: .gold
                                    )
                                }
                                Image(systemName: "arrow.up.right")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.tertiary)
                            }
                            .contentShape(Rectangle())
                        }
                        .accessibilityIdentifier("settingsWatchedRow-\(watched.topicID)")
                        .swipeActions {
                            Button("Unfollow", role: .destructive) {
                                withDCAnimation { app.unwatch(topicKey: watched.topicKey) }
                            }
                        }
                    }
                }
            } header: {
                HStack {
                    Text("Following · \(app.watchedTopics.count)", comment: "Settings › Watched topics section header with the number of watched topics")
                    Spacer()
                    if !app.watchedTopics.isEmpty {
                        if app.isCheckingWatches {
                            ProgressView()
                                .controlSize(.small)
                                .accessibilityIdentifier("checkingWatchedTopics")
                        } else {
                            Button("Check now") {
                                DCHaptics.tap()
                                Task { await app.checkWatchedTopics(reason: .manual) }
                            }
                            .font(.footnote.weight(.semibold))
                            .textCase(nil)
                            .accessibilityIdentifier("checkWatchedTopics")
                        }
                    }
                }
            } footer: {
                Text("Swipe left to stop following. Follow a discussion from the Assistant menu.")
            }
        }
        .formStyle(.grouped)
        .onChange(of: app.settings.watchAutoRefreshSummaries) { app.saveSettings() }
    }
}

// MARK: - Browser

struct SettingsBrowserPage: View {
    @ObservedObject var app: AppModel

    var body: some View {
        Form {
            Section {
                Picker("Search engine", selection: $app.settings.searchEngine) {
                    ForEach(SearchEngine.allCases) { engine in
                        Text(verbatim: engine.displayName).tag(engine)
                    }
                }
                .accessibilityIdentifier("searchEnginePicker")
            } header: {
                Text("Search", comment: "Settings › Browser section header for the web search engine picker")
            }

            Section {
                HStack(spacing: DCTheme.spacingXL) {
                    ForEach(BrowserBarPosition.allCases) { position in
                        BrowserBarPreview(
                            position: position,
                            selected: app.settings.browserBarPosition == position
                        ) {
                            withDCAnimation(DCMotion.quick) { app.settings.browserBarPosition = position }
                        }
                    }
                }
                .sensoryFeedback(.selection, trigger: app.settings.browserBarPosition)
                .frame(maxWidth: .infinity)
                .padding(.vertical, DCTheme.spacingS)
                .listRowSeparator(.hidden)

                Picker("Browser bar", selection: $app.settings.browserBarPosition) {
                    ForEach(BrowserBarPosition.allCases) { position in
                        Text(position.displayName).tag(position)
                    }
                }
                .pickerStyle(.segmented)
                .accessibilityIdentifier("browserBarPosition")
            } header: {
                Text("Browser bar")
            } footer: {
                VStack(alignment: .leading, spacing: DCTheme.spacingXS) {
                    Text("The bar shrinks while you scroll down a page and comes back when you scroll up or tap it. Bottom keeps it within reach of your thumb.")
                    Text("Automatic puts it at the bottom on iPhone and in narrow windows, and at the top when the assistant is beside the page.")
                    if UIDevice.current.userInterfaceIdiom == .pad {
                        Text("With the assistant beside the page, the bar is always at the top: Top and Bottom apply to the single-column layout.", comment: "Settings › Browser footer on iPad: the bar position setting has no effect in the side-by-side layout")
                            .accessibilityIdentifier("browserBarSplitNote")
                    }
                }
            }

            Section {
                Picker("When WukongMind opens", selection: $app.settings.launchDestination) {
                    ForEach(LaunchDestination.allCases) { destination in
                        Text(destination.displayName).tag(destination)
                    }
                }
                .accessibilityIdentifier("launchDestination")
                Toggle(isOn: $app.settings.launchLogoAnimationEnabled) {
                    Text("Logo animation at launch", comment: "Settings › Browser toggle for the cold-start logo assembly animation")
                }
                .accessibilityIdentifier("launchLogoAnimationToggle")
            } footer: {
                Text("Automatic opens Home the first time each day, and otherwise the site you read last. Links, notifications, Siri and shared pages always open what they point to.")
            }
        }
        .formStyle(.grouped)
        .onChange(of: app.settings.searchEngine) { app.saveSettings() }
        .onChange(of: app.settings.browserBarPosition) { app.saveSettings() }
        .onChange(of: app.settings.launchDestination) { app.saveSettings() }
        .onChange(of: app.settings.launchLogoAnimationEnabled) { app.saveSettings() }
    }
}

/// Block ads / Block trackers and the sites allowed to show ads.
private struct ContentBlockingSettingsSections: View {
    @ObservedObject var app: AppModel
    @ObservedObject var rules: ContentRuleLibrary

    var body: some View {
        Section {
            Toggle(isOn: $app.settings.contentBlockingEnabled) {
                Label {
                    Text("Block ads")
                } icon: {
                    SettingsIcon(symbol: "shield.lefthalf.filled", tint: DCTheme.ink)
                }
            }
            .accessibilityIdentifier("blockAdsToggle")
            Toggle(isOn: $app.settings.blockTrackers) {
                Label {
                    Text("Block trackers")
                } icon: {
                    SettingsIcon(symbol: "eye.slash.fill", tint: DCTheme.ink)
                }
            }
            .accessibilityIdentifier("blockTrackersToggle")
        } header: {
            Text("Ads & trackers")
        } footer: {
            Text(footer)
                .accessibilityIdentifier("contentBlockingFootnote")
        }
        // The lists' date, without looking up or compiling anything.
        .onAppear { rules.loadManifestIfNeeded() }

        Section {
            if app.settings.adBlockAllowedSites.isEmpty {
                Text("None")
                    .foregroundStyle(.secondary)
            } else {
                ForEach(app.settings.adBlockAllowedSites, id: \.self) { host in
                    Label(host, systemImage: "shield.slash")
                        .accessibilityIdentifier("allowedSite-\(host)")
                }
                .onDelete { offsets in
                    withDCAnimation { app.removeAllowedSites(atOffsets: offsets) }
                }
            }
        } header: {
            Text("Allowed sites")
        } footer: {
            Text(
                app.settings.adBlockAllowedSites.isEmpty
                    ? "To let a site show ads, open it and tap the shield in the address bar."
                    : "Ads and trackers aren’t blocked on these sites. Swipe left to remove one."
            )
        }
    }

    /// Whole sentences, each its own localizable string, joined by spaces.
    private var footer: String {
        var sentences = [
            String(localized: "Off by default, out of respect for site owners who rely on ads. Turn either switch on to block them in the built-in browser.", comment: "Settings › Browser: why ad and tracker blocking starts off"),
            String(localized: "Uses EasyList and EasyPrivacy filter lists.")
        ]
        if let date = rules.manifest?.generatedDate {
            let day = date.formatted(date: .abbreviated, time: .omitted)
            sentences.append(String(localized: "Lists from \(day).", comment: "Filter lists' date"))
        } else if let version = rules.manifest?.version {
            sentences.append(String(localized: "Lists version \(version)."))
        }
        if rules.phase == .compiling, app.settings.contentBlockingEnabled || app.settings.blockTrackers {
            sentences.append(String(localized: "Preparing the lists…"))
        }
        sentences.append(String(localized: "Sign-in pages are never blocked."))
        return sentences.joined(separator: " ")
    }
}

/// Tiny phone mock with the bar at the top or bottom (Automatic: at the
/// bottom, with the top outlined).
private struct BrowserBarPreview: View {
    let position: BrowserBarPosition
    let selected: Bool
    let action: () -> Void

    private var accessibilityLabel: Text {
        switch position {
        case .automatic: Text("Bar placed automatically", comment: "Settings › Browser: preview of the Automatic bar position")
        case .top: Text("Bar at the top")
        case .bottom: Text("Bar at the bottom")
        }
    }

    var body: some View {
        Button(action: action) {
            VStack(spacing: DCTheme.spacingS) {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(DCTheme.raisedSurface)
                    .frame(width: 70, height: 120)
                    .overlay(alignment: position == .top ? .top : .bottom) {
                        Capsule()
                            .fill(selected ? DCTheme.gold : Color.secondary.opacity(0.5))
                            .frame(width: 52, height: 12)
                            .padding(8)
                    }
                    .overlay(alignment: .top) {
                        // Automatic: bottom, or top beside the assistant.
                        if position == .automatic {
                            Capsule()
                                .strokeBorder(
                                    selected ? DCTheme.gold : Color.secondary.opacity(0.5),
                                    style: StrokeStyle(lineWidth: 1.5, dash: [3, 2])
                                )
                                .frame(width: 52, height: 12)
                                .padding(8)
                        }
                    }
                    .overlay {
                        VStack(alignment: .leading, spacing: 5) {
                            ForEach(0..<4, id: \.self) { index in
                                RoundedRectangle(cornerRadius: 2)
                                    .fill(Color.secondary.opacity(0.25))
                                    .frame(width: index.isMultiple(of: 2) ? 44 : 34, height: 5)
                            }
                        }
                    }
                    .overlay {
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .stroke(selected ? DCTheme.gold : DCTheme.border, lineWidth: selected ? 2 : 1)
                    }
                Text(position.displayName)
                    .font(.footnote.weight(selected ? .semibold : .regular))
                    .foregroundStyle(selected ? DCTheme.goldInk : Color.secondary)
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// Settings › Browser: whether tapped links may jump to a site's app.
private struct LinkSettingsSections: View {
    @ObservedObject var app: AppModel

    var body: some View {
        Section {
            Toggle(isOn: $app.settings.openLinksInApps) {
                Label {
                    Text("Open links in apps")
                } icon: {
                    SettingsIcon(symbol: "arrow.up.forward.app.fill", tint: DCTheme.ink)
                }
            }
            .accessibilityIdentifier("openLinksInAppsToggle")
        } header: {
            Text("Links")
        } footer: {
            Text("Tapped links stay in WukongMind instead of jumping to the site’s app. Pages that ask to open an app show a prompt first.")
        }

        let siteRows = app.settings.siteSettingRows(isPad: UIDevice.current.userInterfaceIdiom == .pad)
        if !siteRows.isEmpty {
            Section {
                ForEach(siteRows, id: \.host) { row in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(row.host)
                        Text(row.summary)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("appLinkSite-\(row.host)")
                    .accessibilityAction(named: Text("Reset to defaults")) {
                        app.settings.resetSiteSettings(forHost: row.host)
                    }
                    .swipeActions {
                        Button("Reset") {
                            app.settings.resetSiteSettings(forHost: row.host)
                        }
                        .tint(Color(hex: 0xB3321F)) // white label: the light cinnabar passes in both appearances
                    }
                }
            } header: {
                Text("Sites with their own setting").textCase(.uppercase)
            } footer: {
                Text("Set from the menu of a page. Swipe a site and tap Reset to go back to the default for that site.")
            }
        }
    }
}
