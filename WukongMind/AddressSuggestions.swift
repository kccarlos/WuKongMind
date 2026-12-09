import SwiftUI
import UIKit

// MARK: - Address editing state & local suggestions (design-motion.md §3, task 5)

/// Isolated observable state for the active address bar draft so typing does
/// not republish `ForumBrowserModel` and re-evaluate unrelated browser chrome.
@MainActor
final class AddressEditState: ObservableObject {
    @Published var draft: String = "" {
        didSet {
            guard draft != oldValue else { return }
            if selectedSuggestionIndex != nil { selectedSuggestionIndex = nil }
            lookUpHistory()
        }
    }

    /// Cancel and replace: one task per draft change, published only if the draft is still the one it asked for.
    private func lookUpHistory() {
        historyLookup?.cancel()
        historyLookup = nil
        if !historyRows.isEmpty { historyRows = [] }
        guard showsSuggestions, let source = history?() else { return }
        let asked = draft
        historyLookup = Task { [weak self] in
            guard !Task.isCancelled else { return }
            let rows = await source.suggestions(prefix: asked, limit: AddressSuggestionsBuilder.historyLimit)
            guard !Task.isCancelled, let self, self.draft == asked else { return }
            self.historyRows = rows
        }
    }

    /// Returns once the lookup for the current draft has finished (tests).
    func settleHistory() async {
        await historyLookup?.value
        await warmUp?.value
    }
    @Published var selectedSuggestionIndex: Int?
    /// Rows from page history for the current draft (design-page-history.md section 6). Empty until the lookup
    /// for this exact draft answers; every draft change drops them, so a row is never for another draft.
    @Published private(set) var historyRows: [HistorySuggestion] = []
    /// Where history comes from; nil in tests and in the sample-page mode. Resolved when used, so launch does nothing.
    var history: (@MainActor () -> (any HistorySuggesting)?)?
    private var historyLookup: Task<Void, Never>?
    /// The page URL string when editing began (empty on an empty tab).
    /// Suggestions show only once `draft` is non-empty and differs from this.
    var initialText: String = ""

    var showsSuggestions: Bool {
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty && draft != initialText
    }

    private var warmUp: Task<Void, Never>?

    func begin(initialText: String) {
        self.initialText = initialText
        if let source = history?() { warmUp = Task { await source.warmUp() } }
        selectedSuggestionIndex = nil
        if draft != initialText {
            draft = initialText
        }
    }

    func end() {
        initialText = ""
        selectedSuggestionIndex = nil
        historyLookup?.cancel()
        historyLookup = nil
        if !historyRows.isEmpty { historyRows = [] }
        if !draft.isEmpty {
            draft = ""
        }
    }

    /// Moves keyboard selection across suggestion rows. Starting from `nil`
    /// (Row 1 is already the default), pressing down selects Row 2 when one
    /// exists, and pressing up highlights Row 1.
    func moveSelection(delta: Int, rowCount: Int) {
        guard rowCount > 0, delta != 0 else { return }
        let current = selectedSuggestionIndex ?? 0
        let next = min(max(0, current + delta), rowCount - 1)
        if selectedSuggestionIndex != next {
            selectedSuggestionIndex = next
        }
    }

    func resetSelection() {
        if selectedSuggestionIndex != nil {
            selectedSuggestionIndex = nil
        }
    }
}

/// One row in the local address suggestion list. Row 1 is always what Return runs.
enum AddressSuggestionRow: Identifiable, Equatable {
    case action(AddressInput.Action)
    case site(HomeSite)
    case history(HistorySuggestion)

    var id: String {
        switch self {
        case .action(.open(let url)): "action-open-\(url.absoluteString)"
        case .action(.askAgent(let prompt)): "action-ask-\(prompt)"
        case .action(.forumSearch(let url)): "action-forum-\(url.absoluteString)"
        case .action(.webSearch(let url)): "action-web-\(url.absoluteString)"
        case .site(let site): "site-\(site.id)"
        case .history(let page): "history-\(page.id)"
        }
    }
}

enum AddressSuggestionsBuilder {
    static let limit = 6
    static let historyLimit = 3

    /// The one place history rows join the list (the list view and the iPhone bar's Return both call it, so the
    /// highlighted index and the committed row are the same). History only fills the slots left under `limit`,
    /// after every existing row, so nothing already on screen moves; an empty `rows` (nothing typed) stays empty.
    static func merging(_ rows: [AddressSuggestionRow], history: [HistorySuggestion], limit: Int = limit) -> [AddressSuggestionRow] {
        guard !rows.isEmpty, !history.isEmpty, rows.count < limit else { return rows }
        var result = rows
        var seen = Set(rows.map(\.id))
        for page in history where result.count < limit {
            let row = AddressSuggestionRow.history(page)
            if seen.insert(row.id).inserted { result.append(row) }
        }
        return result
    }

    /// Builds at most `limit` local suggestion rows: classified actions first,
    /// followed by matching sites from `HomeSites.matches`. Never hits the network.
    static func rows(
        for rawText: String,
        context: AddressInput.Context,
        tiles: [HomeSite],
        limit: Int = limit
    ) -> [AddressSuggestionRow] {
        let text = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, limit > 0 else { return [] }

        let actions = AddressInput.actions(for: text, context: context)
        var result: [AddressSuggestionRow] = actions.prefix(limit).map { .action($0) }
        let remaining = limit - result.count
        guard remaining > 0 else { return result }

        let matches = PerfProbe.time("HomeSites.matches") {
            HomeSites.matches(tiles, for: text, limit: remaining)
        }
        result.append(contentsOf: matches.map { .site($0) })
        return result
    }
}

enum AddressSuggestionAnnouncement {
    /// Returns a short VoiceOver announcement when the kind of row 1 changes,
    /// or `nil` when unchanged (so VoiceOver never speaks on every keystroke).
    static func message(
        from previous: AddressInput.ActionKind?,
        to current: AddressInput.ActionKind?
    ) -> String? {
        guard let current, current != previous else { return nil }
        switch current {
        case .askAgent:
            return String(localized: "Return asks the Agent", comment: "VoiceOver announcement when Return in the address bar will ask the Agent")
        case .open:
            return String(localized: "Return opens address", comment: "VoiceOver announcement when Return in the address bar will open a web address")
        case .forumSearch:
            return String(localized: "Return searches this site", comment: "VoiceOver announcement when Return in the address bar will search the current site")
        case .webSearch:
            return String(localized: "Return searches the web", comment: "VoiceOver announcement when Return in the address bar will search the web")
        }
    }
}

struct AddressSuggestionsList: View {
    let app: AppModel
    @ObservedObject var browser: ForumBrowserModel
    @ObservedObject var editState: AddressEditState
    @ObservedObject var siteVisits: SiteVisitStore
    let actions: BrowserActions

    @State private var lastDefaultKind: AddressInput.ActionKind?

    private var trimmedDraft: String {
        editState.draft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var rows: [AddressSuggestionRow] {
        let tiles = HomeSites.tiles(forums: app.forums, visits: siteVisits.shownVisits)
        return AddressSuggestionsBuilder.merging(
            AddressSuggestionsBuilder.rows(
                for: editState.draft,
                context: app.addressInputContext(for: browser),
                tiles: tiles
            ),
            history: editState.historyRows
        )
    }

    var body: some View {
        let _ = PerfProbe.hit("AddressSuggestionsList.body")
        let currentRows = rows
        let selectedIndex: Int? = if let idx = editState.selectedSuggestionIndex, !currentRows.isEmpty {
            min(max(0, idx), currentRows.count - 1)
        } else {
            nil
        }
        let currentDefaultKind: AddressInput.ActionKind? = if case .action(let action) = currentRows.first {
            action.kind
        } else {
            nil
        }
        let query = trimmedDraft
        let forumName = app.currentForumDisplayName(for: browser)
        let engineName = app.settings.searchEngine.displayName

        ScrollView {
            if !currentRows.isEmpty {
                VStack(spacing: 0) {
                    ForEach(Array(currentRows.enumerated()), id: \.element.id) { index, row in
                        if index > 0 {
                            Divider()
                                .padding(.leading, 48)
                        }
                        rowButton(
                            row,
                            isDefault: index == 0,
                            isSelected: index == selectedIndex,
                            query: query,
                            forumName: forumName,
                            engineName: engineName
                        )
                        .padding(.horizontal, DCTheme.spacingM)
                        .padding(.vertical, 10)
                        .background(index == selectedIndex ? DCTheme.goldWash : Color.clear)
                    }
                }
                .background(DCTheme.surface, in: RoundedRectangle(cornerRadius: DCTheme.cardCornerRadius, style: .continuous))
                .clipShape(RoundedRectangle(cornerRadius: DCTheme.cardCornerRadius, style: .continuous))
                .padding(.horizontal, DCTheme.spacingM)
                .padding(.top, DCTheme.spacingS)
                .padding(.bottom, DCTheme.spacingM)
            }
        }
        .scrollDismissesKeyboard(.immediately)
        .modifier(HomeScrollKeyboardDismiss(isEditingAddress: browser.isEditingAddress))
        .frame(maxWidth: 760)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(DCTheme.pageBackground.ignoresSafeArea())
        .accessibilityIdentifier("addressSuggestions")
        .onChange(of: currentDefaultKind, initial: true) { _, next in
            if let message = AddressSuggestionAnnouncement.message(from: lastDefaultKind, to: next) {
                UIAccessibility.post(notification: .announcement, argument: message)
            }
            lastDefaultKind = next
        }
    }

    @ViewBuilder
    private func rowButton(
        _ row: AddressSuggestionRow,
        isDefault: Bool,
        isSelected: Bool,
        query: String,
        forumName: String,
        engineName: String
    ) -> some View {
        switch row {
        case .action(let action):
            let title = actionTitle(for: action, query: query, forumName: forumName, engineName: engineName)
            Button {
                DCHaptics.tap()
                app.performSuggestionRow(row, in: browser, actions: actions)
            } label: {
                HStack(spacing: DCTheme.spacingM) {
                    actionIcon(for: action)
                        .frame(width: 24, height: 24)
                        .accessibilityHidden(true)
                    Text(verbatim: title)
                        .font(isDefault ? .body.weight(.medium) : .body)
                        .foregroundStyle(DCTheme.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.vertical, 2)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(title)
            .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
            .accessibilityIdentifier(actionIdentifier(for: action))

        case .site(let site):
            Button {
                DCHaptics.tap()
                app.performSuggestionRow(row, in: browser, actions: actions)
            } label: {
                HStack(spacing: DCTheme.spacingM) {
                    ForumIcon(siteURL: site.siteURL, name: site.name, iconURL: site.iconURL, size: 24)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(verbatim: site.name)
                            .font(.body)
                            .foregroundStyle(DCTheme.ink)
                            .lineLimit(1)
                        Text(verbatim: site.host)
                            .font(.footnote)
                            .foregroundStyle(DCTheme.inkMuted)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.vertical, 2)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(String(localized: "Open \(site.name)", comment: "Address bar suggestion: open a matching site"))
            .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
            .accessibilityIdentifier("addressSuggestion-site-\(site.host)")

        case .history(let page):
            // The Site row's look exactly: icon, title, host.
            let title = page.title.isEmpty ? page.host : page.title
            Button {
                DCHaptics.tap()
                app.performSuggestionRow(row, in: browser, actions: actions)
            } label: {
                HStack(spacing: DCTheme.spacingM) {
                    ForumIcon(siteURL: "https://\(page.host)", name: page.host, iconURL: nil, size: 24)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(verbatim: title)
                            .font(.body)
                            .foregroundStyle(DCTheme.ink)
                            .lineLimit(1)
                        Text(verbatim: page.host)
                            .font(.footnote)
                            .foregroundStyle(DCTheme.inkMuted)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.vertical, 2)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(String(localized: "Open \(title), \(page.host)", comment: "Address bar suggestion: open a page from history; the page title, then its site"))
            .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
            .accessibilityIdentifier("addressSuggestion-history-\(page.host)")
        }
    }

    @ViewBuilder
    private func actionIcon(for action: AddressInput.Action) -> some View {
        switch action {
        case .open:
            Image(systemName: "globe")
                .font(.body)
                .foregroundStyle(DCTheme.inkMuted)
        case .askAgent:
            DCAgentRing(size: 16, lineWidth: DCTheme.ringWidth)
        case .forumSearch, .webSearch:
            Image(systemName: "magnifyingglass")
                .font(.body)
                .foregroundStyle(DCTheme.inkMuted)
        }
    }

    private func actionTitle(
        for action: AddressInput.Action,
        query: String,
        forumName: String,
        engineName: String
    ) -> String {
        switch action {
        case .open(let url):
            let display = BrowserAddress.display(url)
            let target = display.isEmpty ? url.absoluteString : display
            return String(localized: "Open \(target)", comment: "Address bar suggestion: open a web address")
        case .askAgent(let prompt):
            return String(localized: "Ask the Agent: “\(prompt)”", comment: "Address bar suggestion: ask the Agent about the current page")
        case .forumSearch:
            return String(localized: "Search \(forumName) for “\(query)”", comment: "Address bar suggestion: search the current site")
        case .webSearch:
            return String(localized: "Search \(engineName) for “\(query)”", comment: "Address bar suggestion: search the web with the chosen search engine")
        }
    }

    private func actionIdentifier(for action: AddressInput.Action) -> String {
        switch action {
        case .open: "addressSuggestion-open"
        case .askAgent: "addressSuggestion-askAgent"
        case .forumSearch: "addressSuggestion-forumSearch"
        case .webSearch: "addressSuggestion-webSearch"
        }
    }
}

extension AppModel {
    func addressInputContext(for browser: ForumBrowserModel) -> AddressInput.Context {
        AddressInput.Context(
            currentSiteURL: browser.homeSiteURL,
            canAskAgent: !browser.showsForumsHome,
            forumSearchURL: browser.showsForumsHome ? nil : { [weak self] in self?.searchPageURL(query: $0) },
            webSearchURL: { [weak self] in self?.webSearchURL(query: $0) }
        )
    }

    func currentForumDisplayName(for browser: ForumBrowserModel) -> String {
        guard let siteURL = browser.homeSiteURL else { return "" }
        if let forum = forum(for: siteURL) {
            return forum.displayName
        }
        return HomeSites.displayName(forOrigin: siteURL)
    }

    func performSuggestionRow(_ row: AddressSuggestionRow, in browser: ForumBrowserModel, actions: BrowserActions) {
        switch row {
        case .action(let action):
            performAddressAction(action, in: browser)
        case .history(let page):
            browser.setEditingAddress(false)
            router.addressEditRevision &+= 1
            if let url = URL(string: page.url) { browser.load(url) }
        case .site(let site):
            browser.setEditingAddress(false)
            router.addressEditRevision &+= 1
            if let forum = site.forum {
                actions.openForum(forum)
            } else if let url = site.url {
                siteVisits.noteVisit(siteURL: site.siteURL, name: site.name, isForum: false)
                browser.load(url)
            }
        }
    }

    func performAddressAction(_ action: AddressInput.Action, in browser: ForumBrowserModel) {
        switch action {
        case .open(let url), .forumSearch(let url), .webSearch(let url):
            browser.load(url)
            browser.setEditingAddress(false)
            router.addressEditRevision &+= 1
        case .askAgent(let prompt):
            askAgentFromAddressBar(prompt, in: browser)
        }
    }

    /// Closes address editing, opens the AI panel, and sends `prompt` through
    /// the composer's normal send path (provider setup card when unconfigured,
    /// run-limit check, and AI data consent backstop). If a run is already in
    /// progress (or cannot start yet), preserves `prompt` in the composer draft
    /// instead of dropping it.
    func askAgentFromAddressBar(_ prompt: String, in browser: ForumBrowserModel) {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !browser.showsForumsHome else { return }
        browser.setEditingAddress(false)
        router.addressEditRevision &+= 1
        showAIView()
        guard isProviderReady(for: .browserAgent) else {
            drafts.goal = trimmed
            router.pendingProviderSetup = true
            return
        }
        guard !browserAgent.isRunning else {
            drafts.goal = trimmed
            return
        }
        guard browserAgent.checkRunStartGate() else {
            drafts.goal = trimmed
            if let notice = browserAgent.runLimitNotice {
                UIAccessibility.post(notification: .announcement, argument: notice)
            }
            return
        }
        browserAgent.send(trimmed)
    }
}
