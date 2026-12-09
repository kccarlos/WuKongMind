import SwiftUI

/// History's Clear button: a menu of Last hour, Today and All with the number of items each would delete, and a
/// confirm alert that repeats that number (design-history-page.md section 7). The counts are the plan made on the
/// tap, never at launch; the alert deletes that plan, so the number shown is the number deleted.
struct HistoryClearMenu: ViewModifier {
    @ObservedObject var app: AppModel
    let onCleared: () -> Void

    private enum Range: CaseIterable {
        case lastHour, today, all

        var title: LocalizedStringKey {
            switch self {
            case .lastHour: "Last hour"
            case .today: "Today"
            case .all: "All"
            }
        }

        func start(now: Date) -> Date {
            switch self {
            case .lastHour: now.addingTimeInterval(-3_600)
            case .today: Calendar.current.startOfDay(for: now)
            case .all: .distantPast
            }
        }
    }

    /// One choice: its range, and its plan once counted (nil while counting, or when the count failed).
    private struct Choice {
        let range: Range
        let from: Date
        let to: Date
        var plan: HistoryClearPlan?
        var isCounted = false
    }

    @State private var showsMenu = false
    @State private var choices: [Choice] = []
    @State private var chosen: Choice?
    @State private var confirming: Choice?

    func body(content: Content) -> some View {
        content
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Clear") { openMenu() }
                        .accessibilityIdentifier("historyClear")
                }
            }
            .popover(isPresented: $showsMenu, arrowEdge: .top) { menu }
            .onChange(of: showsMenu) { _, shown in
                // The alert waits for the menu to be gone.
                if !shown, let choice = chosen { confirming = choice; chosen = nil }
            }
            .alert(alertTitle(confirming), isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }), presenting: confirming) { choice in
                Button(deleteLabel(choice), role: .destructive) { clear(choice) }
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text("Kept items stay. Following and running work are not touched. It can’t be undone.")
            }
    }

    private func openMenu() {
        let now = Date()
        choices = Range.allCases.map { Choice(range: $0, from: $0.start(now: now), to: now) }
        showsMenu = true
        Task {
            for index in choices.indices {
                let plan = await app.historyClearPlan(from: choices[index].from, to: choices[index].to)
                guard showsMenu, choices.indices.contains(index) else { return }
                choices[index].plan = plan
                choices[index].isCounted = true
            }
        }
    }

    /// Scrolls when the rows are taller than the popover can be (accessibility sizes on a small sheet).
    private var menu: some View {
        ScrollView { menuRows }
            .scrollBounceBehavior(.basedOnSize)
            .presentationCompactAdaptation(.popover)
    }

    private var menuRows: some View {
        VStack(spacing: 0) {
            ForEach(choices.indices, id: \.self) { index in
                let choice = choices[index]
                if index > 0 { Divider() }
                Button {
                    chosen = choice
                    showsMenu = false
                } label: {
                    HStack {
                        Text(choice.range.title)
                        Spacer(minLength: 16)
                        if let plan = choice.plan {
                            Text("\(plan.count) items").font(.subheadline).foregroundStyle(.secondary).monospacedDigit()
                        }
                    }
                    .foregroundStyle(choice.range == .all ? DCTheme.danger : Color.primary)
                    .frame(minHeight: 44)
                    .padding(.horizontal, 16)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!choice.isCounted || choice.plan?.count == 0)
                .accessibilityIdentifier("historyClear-\(index)")
            }
            Divider()
            Text("Page visits and AI items count. Kept items stay. Following and running work are not touched. Each choice asks first, with the count.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(minWidth: 280, idealWidth: 340, maxWidth: 380)
    }

    private func alertTitle(_ choice: Choice?) -> String {
        guard let choice else { return "" }
        guard let plan = choice.plan else {
            switch choice.range {
            case .lastHour: return String(localized: "Delete items from the last hour?")
            case .today: return String(localized: "Delete items from today?")
            case .all: return String(localized: "Delete all items?")
            }
        }
        switch choice.range {
        case .lastHour: return String(localized: "Delete \(plan.count) items from the last hour?", comment: "Alert title; the placeholder is a count")
        case .today: return String(localized: "Delete \(plan.count) items from today?", comment: "Alert title; the placeholder is a count")
        case .all: return String(localized: "Delete \(plan.count) items?", comment: "Alert title; the placeholder is a count")
        }
    }

    private func deleteLabel(_ choice: Choice) -> String {
        choice.plan.map { String(localized: "Delete \($0.count) items", comment: "Danger button; the placeholder is a count") }
            ?? String(localized: "Delete items")
    }

    private func clear(_ choice: Choice) {
        Task {
            let fresh = choice.plan == nil ? await app.historyClearPlan(from: choice.from, to: choice.to) : nil
            guard let plan = choice.plan ?? fresh else {
                app.presentError(String(localized: "History could not be read, so nothing was deleted."))
                return
            }
            await app.clearHistory(plan, compacting: choice.range == .all)
            onCleared()
        }
    }
}

extension View {
    func historyClearMenu(app: AppModel, onCleared: @escaping () -> Void) -> some View {
        modifier(HistoryClearMenu(app: app, onCleared: onCleared))
    }
}
