import SwiftUI

/// The site filter of History (design-history-page.md section 3): All sites, then Your sites (Home's visited sites and
/// the forums, at most 20, no query); typing runs the store's bounded host query, never a list of every host.
struct HistorySiteSheet: View {
    @ObservedObject var app: AppModel
    @ObservedObject var list: HistoryListModel
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var found: [String] = []

    private static let limit = 20

    /// Home's visited sites and the forums, most recent first, one per host.
    private var yourSites: [String] {
        var seen = Set<String>()
        let urls = app.siteVisits.shownVisits.map(\.siteURL) + app.manageForums.map(\.siteURL)
        return urls.compactMap(HistoryHost.of).filter { seen.insert($0).inserted }.prefix(Self.limit).map { $0 }
    }

    private func name(_ host: String) -> String {
        app.manageForums.first { HistoryHost.of($0.siteURL) == host }?.displayName ?? host
    }

    var body: some View {
        NavigationStack {
            List {
                choice(nil, title: String(localized: "All sites"))
                Section {
                    ForEach(text.isEmpty ? yourSites : found, id: \.self) { host in
                        choice(host, title: name(host), detail: name(host) == host ? nil : host)
                    }
                } header: {
                    Text(text.isEmpty ? "Your sites" : "Sites")
                } footer: {
                    if text.isEmpty { Text("Type to find any site in your history.") }
                }
            }
            .searchable(text: $text, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search sites")
            .task(id: text) {
                found = text.isEmpty ? [] : await list.sites(prefix: text.trimmingCharacters(in: .whitespaces))
            }
            .navigationTitle("Site")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() }.fontWeight(.semibold) } }
        }
        .presentationDetents([.large])
        .accessibilityIdentifier("historySiteSheet")
    }

    private func choice(_ host: String?, title: String, detail: String? = nil) -> some View {
        Button {
            list.host = host
            dismiss()
        } label: {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: title)
                    if let detail { Text(verbatim: detail).font(.caption).foregroundStyle(.secondary) }
                }
                Spacer(minLength: 0)
                if list.host == host { Image(systemName: "checkmark").foregroundStyle(DCTheme.goldInk) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(list.host == host ? .isSelected : [])
        .accessibilityIdentifier(host.map { "historySite-\($0)" } ?? "historySite-all")
    }
}
