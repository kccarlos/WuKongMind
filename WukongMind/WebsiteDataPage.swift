import SwiftUI
import WebKit

extension WebsiteDataKind {
    var title: String {
        switch self {
        case .cookies: String(localized: "Cookies", comment: "Website data: what a site stored; cookies sign you in")
        case .siteStorage: String(localized: "Site storage", comment: "Website data: data a site keeps on this device")
        case .cache: String(localized: "Cache", comment: "Website data: saved copies of pages")
        }
    }
}

extension WebsiteDataSite {
    /// "Cookies · Site storage · Cache", in that order.
    var kindsCaption: String {
        WebsiteDataKind.allCases.filter(kinds.contains).map(\.title).joined(separator: " · ")
    }
}

/// The Website data page's state. Nothing is read until `load()`; the list lives only while the page is open.
@MainActor
final class WebsiteDataModel: ObservableObject {
    enum Phase: Equatable { case loading, loaded, failed }

    @Published private(set) var phase = Phase.loading
    @Published private(set) var sites: [WebsiteDataSite] = []
    /// Names of the sites whose data is being removed (their rows show a spinner).
    @Published private(set) var removing: Set<String> = []
    private let client: WebsiteDataClient

    init(client: WebsiteDataClient) {
        self.client = client
    }

    func load() async {
        phase = .loading
        do {
            sites = try await client.records()
            phase = .loaded
        } catch {
            phase = .failed
        }
    }

    /// Removes every kind of data for one site.
    func remove(_ site: WebsiteDataSite) async {
        removing.insert(site.id)
        await client.remove(records: [site], kinds: Set(WebsiteDataKind.allCases))
        withDCAnimation { sites.removeAll { $0.id == site.id } }
        removing.remove(site.id)
    }

    func removeAll() async {
        removing = Set(sites.map(\.id))
        await client.remove(kinds: Set(WebsiteDataKind.allCases), since: .distantPast)
        withDCAnimation { sites = [] }
        removing = []
    }

    func sites(matching query: String) -> [WebsiteDataSite] {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return query.isEmpty ? sites : sites.filter { $0.name.localizedCaseInsensitiveContains(query) }
    }
}

/// Settings › Data & privacy › Website data: which sites stored data on this iPhone, and removing it.
struct WebsiteDataPage: View {
    @ObservedObject var app: AppModel
    @StateObject private var model: WebsiteDataModel
    @State private var query = ""
    @State private var removingSite: WebsiteDataSite?
    @State private var confirmingRemoveAll = false

    init(app: AppModel) {
        self.app = app
        _model = StateObject(wrappedValue: WebsiteDataModel(client: LiveWebsiteDataClient(store: app.tabs.websiteDataStore)))
    }

    private var visibleSites: [WebsiteDataSite] { model.sites(matching: query) }
    private var runningWork: Bool { app.tabs.runningTabCount > 0 }

    var body: some View {
        DelayedProgressView(isLoading: model.phase == .loading) { progress in
            List {
                if progress != .done {
                    Section {
                        HStack(spacing: DCTheme.spacingM) {
                            ProgressView()
                            Text("Loading…").foregroundStyle(.secondary)
                        }
                        .opacity(progress == .spinner ? 1 : 0)
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("websiteDataLoading")
                    }
                } else if model.phase == .failed {
                    Section {
                        Text("Couldn’t load website data.").foregroundStyle(.secondary)
                        Button("Try again") { Task { await model.load() } }
                            .accessibilityIdentifier("websiteDataRetry")
                    }
                } else if model.sites.isEmpty {
                    Section {
                        Text("No sites have stored data.").foregroundStyle(.secondary)
                    }
                } else {
                    sitesSection
                }
            }
        }
        .navigationTitle("Website data")
        .navigationBarTitleDisplayMode(.large)
        .searchable(text: $query, prompt: Text("Search sites"))
        .task { await model.load() }
        .confirmationDialog(
            removingSite.map { String(localized: "Remove website data for \($0.name)?", comment: "Confirmation title; the argument is a site name") }
                ?? "",
            isPresented: Binding(get: { removingSite != nil }, set: { if !$0 { removingSite = nil } }),
            titleVisibility: .visible,
            presenting: removingSite
        ) { site in
            Button("Remove", role: .destructive) { Task { await model.remove(site) } }
            Button("Cancel", role: .cancel) {}
        } message: { site in
            Text(warning(String(localized: "You will be signed out of \(site.name) and sites that use it. It can’t be undone.", comment: "The argument is a site name")))
        }
        .confirmationDialog(
            String(localized: "Remove website data for \(model.sites.count) sites?", comment: "Confirmation title; the argument is a count"),
            isPresented: $confirmingRemoveAll,
            titleVisibility: .visible
        ) {
            Button("Remove", role: .destructive) { Task { await model.removeAll() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(warning(String(localized: "You will be signed out of every site. Your history and saved AI data stay. It can’t be undone.")))
        }
    }

    private var sitesSection: some View {
        Section {
            ForEach(visibleSites) { site in
                row(site)
            }
            Button(role: .destructive) {
                confirmingRemoveAll = true
            } label: {
                Text("Remove all website data…").frame(maxWidth: .infinity)
            }
            .disabled(!model.removing.isEmpty)
            .accessibilityIdentifier("websiteDataRemoveAll")
        } header: {
            Text("\(visibleSites.count) sites", comment: "Website data: how many sites are listed")
        } footer: {
            Text("Shows which sites stored data on this iPhone. iOS does not report sizes or counts, and lists sites, not subdomains, plus services that pages loaded. It is separate from Safari. Swipe a site to remove its data and sign out of it.")
        }
    }

    private func row(_ site: WebsiteDataSite) -> some View {
        HStack(spacing: DCTheme.spacingM) {
            Image(systemName: "globe").foregroundStyle(.secondary).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(site.name)
                Text(site.kindsCaption).font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: DCTheme.spacingS)
            if model.removing.contains(site.id) { ProgressView() }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(site.name)
        .accessibilityValue(site.kindsCaption)
        .accessibilityIdentifier("websiteDataSite-\(site.id)")
        .accessibilityAction(named: Text("Remove")) { askToRemove(site) }
        .swipeActions(edge: .trailing) {
            Button("Remove", role: .destructive) { askToRemove(site) }
        }
        .contextMenu {
            Button("Remove", role: .destructive) { askToRemove(site) }
        }
    }

    /// A site whose removal is already running is not asked about again.
    private func askToRemove(_ site: WebsiteDataSite) {
        if !model.removing.contains(site.id) { removingSite = site }
    }

    /// Adds the running-work warning to a removal message when a tab has work running.
    private func warning(_ text: String) -> String {
        runningWork ? text + " " + String(localized: "Running work may stop.") : text
    }
}
