import SwiftUI

/// Settings › Data & privacy › Clear browsing data: a time range, four boxes, and one alert before anything goes.
/// The choices are not remembered: the sheet opens on the defaults every time.
struct ClearBrowsingDataSheet: View {
    @ObservedObject var app: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var range = ClearBrowsingDataPlan.Range.lastHour
    @State private var boxes = ClearBrowsingDataPlan.Boxes.defaults
    @State private var counted: ClearBrowsingDataPlan?
    @State private var working = false
    @State private var nothingToDelete = false
    @State private var couldNotRead = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Time range", selection: $range) {
                        ForEach(ClearBrowsingDataPlan.Range.allCases, id: \.self) { Text($0.title).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("clearRange")
                }
                .listRowBackground(DCTheme.surface)
                Section {
                    box(.history, "Browsing history", "Pages you visited and recently closed tabs.", id: "clearHistoryBox")
                    box(.ai, "AI conversations", "Summaries, chats, answers, failed work and the Agent’s run records. Kept items stay.", id: "clearAIBox")
                    box(.siteData, "Cookies and site data", "Signs you out of most sites.", id: "clearSiteDataBox")
                    box(.cache, "Cache", "Saved copies of pages. Sites load slower once. You stay signed in.", id: "clearCacheBox")
                } footer: {
                    Text("Followed topics and running work are not touched.")
                }
                .listRowBackground(DCTheme.surface)
                Section {} footer: { // not a row: its corner mask would cut the button's corners
                    VStack { // a footer shows one view: the button and the notices go together
                    Button {
                        Task { await review() }
                    } label: {
                        Text("Clear data")
                    }
                    .buttonStyle(DCButtonStyle(role: .destructive, fullWidth: true))
                    .disabled(boxes.isEmpty || working)
                    .accessibilityIdentifier("clearData")
                    if nothingToDelete { Text("Nothing to delete in that range.") }
                    if couldNotRead { Text("Couldn’t read your history. Nothing was deleted.") }
                    }
                    .listRowInsets(EdgeInsets())
                }
            }
            .dcGroupedBackground()
            .navigationTitle("Clear browsing data")
            .navigationBarTitleDisplayMode(.inline)
            .presentationDragIndicator(.visible)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
            .onChange(of: range) { nothingToDelete = false; couldNotRead = false }
            .onChange(of: boxes) { nothingToDelete = false; couldNotRead = false }
            .alert(
                counted?.alertTitle ?? "",
                isPresented: Binding(get: { counted != nil }, set: { if !$0 { counted = nil } }),
                presenting: counted
            ) { plan in
                Button(plan.confirmTitle, role: plan.confirmTitle == String(localized: "Delete") ? .destructive : nil) {
                    Task { await clear(plan) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { plan in
                if let message = plan.alertMessage { Text(message) }
            }
        }
    }

    private func box(_ box: ClearBrowsingDataPlan.Boxes, _ title: LocalizedStringKey, _ line: LocalizedStringKey, id: String) -> some View {
        let on = boxes.contains(box)
        return Button {
            boxes.formSymmetricDifference(box)
        } label: {
            HStack(alignment: .top, spacing: DCTheme.spacingM) {
                Image(systemName: on ? "checkmark.square.fill" : "square")
                    .foregroundStyle(on ? Color.accentColor : .secondary)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).foregroundStyle(.primary)
                    Text(line).font(.caption).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            .contentShape(Rectangle()) // the empty end of a wide row takes the tap too
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(on ? [.isToggle, .isSelected] : [.isToggle])
        .accessibilityIdentifier(id)
    }

    /// Counts what the boxes would delete, then asks; with nothing to delete it says so instead.
    private func review() async {
        working = true
        defer { working = false }
        let plan = await ClearBrowsingDataPlan.make(boxes: boxes, range: range, app: app)
        if plan.isEmpty { nothingToDelete = true } else { counted = plan }
    }

    private func clear(_ plan: ClearBrowsingDataPlan) async {
        working = true
        let done = await plan.execute(app: app, client: LiveWebsiteDataClient(store: app.tabs.websiteDataStore))
        working = false
        if done {
            DCHaptics.success()
            dismiss()
        } else {
            couldNotRead = true
        }
    }
}

extension ClearBrowsingDataPlan.Range {
    var title: LocalizedStringKey {
        switch self {
        case .lastHour: "Last hour"
        case .today: "Today"
        case .allTime: "All time"
        }
    }
}
