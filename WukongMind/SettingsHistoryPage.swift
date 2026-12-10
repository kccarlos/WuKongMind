import SwiftUI

/// Settings › Data & privacy › History: how long page visits and AI items stay (design-history-page.md section 6).
/// Per device, in UserDefaults. A shorter limit asks first, with the count of what it deletes.
struct KeepHistorySection: View {
    @ObservedObject var app: AppModel
    @AppStorage(HistoryRetention.defaultsKey) private var days = 0

    var body: some View {
        Section {
            NavigationLink {
                KeepHistoryPage(app: app)
            } label: {
                HStack {
                    Text("Keep history")
                    Spacer(minLength: 8)
                    Text(HistoryRetention(rawValue: days)?.title ?? HistoryRetention.forever.title).foregroundStyle(.secondary)
                }
            }
            .accessibilityIdentifier("keepHistoryRow")
        } header: {
            Text("History")
        } footer: {
            Text("Applies to page visits and AI items. Kept items are never deleted. Your newest 40 summaries and 50 answers stay in full; older ones are archived on this device, not deleted.")
        }
    }
}

struct KeepHistoryPage: View {
    @ObservedObject var app: AppModel
    @AppStorage(HistoryRetention.defaultsKey) private var days = 0

    /// A shorter limit waiting for the person's answer, with what it would delete (nil: the count failed).
    private struct Pending: Identifiable {
        let retention: HistoryRetention
        let plan: HistoryClearPlan?
        var id: Int { retention.rawValue }
    }

    @State private var pending: Pending?

    var body: some View {
        Form {
            Section {
                ForEach(HistoryRetention.allCases, id: \.self) { option in
                    Button { choose(option) } label: {
                        HStack {
                            Text(option.title)
                            Spacer(minLength: 8)
                            if option.rawValue == days {
                                Image(systemName: "checkmark").foregroundStyle(DCTheme.goldInk).accessibilityHidden(true)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .foregroundStyle(.primary)
                    .accessibilityAddTraits(option.rawValue == days ? .isSelected : [])
                    .accessibilityIdentifier("keepHistory-\(option.rawValue)")
                }
            }
        }
        .dcGroupedBackground()
        .navigationTitle("Keep history")
        .navigationBarTitleDisplayMode(.inline)
        .alert(alertTitle, isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }), presenting: pending) { change in
            Button("Delete now", role: .destructive) { Task { await app.setHistoryRetention(change.retention, deleting: true, counted: change.plan) } }
            Button("Cancel", role: .cancel) {}
        } message: { change in
            Text(message(change))
        }
    }

    private func choose(_ option: HistoryRetention) {
        let current = HistoryRetention.current()
        guard option != current else { return }
        guard let cutoff = option.cutoff(now: Date()), option.isShorter(than: current) else {
            Task { await app.setHistoryRetention(option) }
            return
        }
        Task {
            let plan = await app.historyClearPlan(from: .distantPast, to: cutoff)
            if plan?.count == 0 {
                await app.setHistoryRetention(option)
            } else {
                pending = Pending(retention: option, plan: plan)
            }
        }
    }

    private var alertTitle: String {
        pending?.plan.map { String(localized: "Delete \($0.count) items now?", comment: "Alert title; the placeholder is a count") }
            ?? String(localized: "Delete items now?")
    }

    private func message(_ change: Pending) -> String {
        let limit = change.retention.rawValue
        guard let plan = change.plan else {
            return String(localized: "This deletes page visits and AI items older than \(limit) days. Kept items stay. It can’t be undone.", comment: "Alert message; the placeholder is the Keep history limit in days")
        }
        let parts = [
            plan.visits > 0 ? String(localized: "\(plan.visits) page visits", comment: "Part of the Keep history alert; the placeholder is a count") : nil,
            plan.itemKeys.isEmpty ? nil : String(localized: "\(plan.itemKeys.count) AI items", comment: "Part of the Keep history alert; the placeholder is a count")
        ].compactMap { $0 }
        return String(localized: "This deletes \(parts.formatted(.list(type: .and))) older than \(limit) days. Kept items stay. It can’t be undone.", comment: "Alert message; the first placeholder is a list such as “2,296 page visits and 14 AI items”, the second the Keep history limit in days")
    }
}
