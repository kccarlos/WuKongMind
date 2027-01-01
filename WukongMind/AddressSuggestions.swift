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

    /// Cancel and replace: one task per draft change asks history and bookmarks together and publishes them only if
    /// the draft is still the one it asked for.
    private func lookUpHistory() {
        historyLookup?.cancel()
        historyLookup = nil
        heldBookmarks = nil
        // A long paste is no address: nothing is looked up for it.
        let looksUp = showsSuggestions && !AddressInput.isLong(draft)
        // A page that still matches stays, so its row is not torn down and built again on every key.
        let keptHistory = looksUp ? historyRows.filter { $0.matches(prefix: draft) } : []
        if keptHistory != historyRows { historyRows = keptHistory }
        let kept = looksUp ? bookmarkRows.filter { $0.matches(prefix: draft) } : []
        if kept != bookmarkRows { bookmarkRows = kept }
        guard looksUp else { return }
        let historySource = history?()
        let bookmarkSource = bookmarks?()
        guard historySource != nil || bookmarkSource != nil else { return }
        awaitingHistory = historySource != nil
        let asked = draft
        historyLookup = Task { [weak self] in
            guard !Task.isCancelled, let self else { return }
            async let pages: Void = self.publishHistory(historySource, asked)
            async let marks: Void = self.publishBookmarks(bookmarkSource, asked)
            _ = await (pages, marks)
        }
    }

    // Lists that answer together are published in one update, so the list's body runs once for them: bookmarks that
    // answer first are held for history, at most a frame. History never waits. A stale answer is dropped.
    private func publishHistory(_ source: (any HistorySuggesting)?, _ asked: String) async {
        let rows = await source?.suggestions(prefix: asked, limit: AddressSuggestionsBuilder.historyLimit) ?? []
        guard !Task.isCancelled, draft == asked else { return }
        awaitingHistory = false
        if historyRows != rows { historyRows = rows }
        showHeldBookmarks()
    }

    private func publishBookmarks(_ source: (any BookmarkSuggesting)?, _ asked: String) async {
        let rows = await source?.suggestions(prefix: asked, limit: AddressSuggestionsBuilder.bookmarkLimit) ?? []
        // The rows already shown need no update.
        guard !Task.isCancelled, draft == asked, rows != bookmarkRows else { return }
        heldBookmarks = rows
        if awaitingHistory { try? await Task.sleep(for: .milliseconds(16)) }
        guard !Task.isCancelled else { return }
        showHeldBookmarks()
    }

    private func showHeldBookmarks() {
        guard let rows = heldBookmarks else { return }
        heldBookmarks = nil
        bookmarkRows = rows
    }

    /// Returns once the lookup for the current draft has finished (tests).
    func settleHistory() async {
        await historyLookup?.value
        await warmUp?.value
    }
    @Published var selectedSuggestionIndex: Int?
    /// Rows from page history for the current draft (design-page-history.md section 6). A row that still matches
    /// stays through a draft change until the lookup for this exact draft answers; the others go at once.
    @Published private(set) var historyRows: [HistorySuggestion] = []
    /// Where history comes from; nil in tests and in the sample-page mode. Resolved when used, so launch does nothing.
    var history: (@MainActor () -> (any HistorySuggesting)?)?
    /// Saved pages for the current draft, answered by the same lookup as `historyRows`. A row that still matches
    /// stays through a draft change until that lookup answers.
    @Published private(set) var bookmarkRows: [BookmarkSuggestion] = []
    var bookmarks: (@MainActor () -> (any BookmarkSuggesting)?)?
    private var historyLookup: Task<Void, Never>?
    private var awaitingHistory = false
    private var heldBookmarks: [BookmarkSuggestion]?
    /// The page URL string when editing began (empty on an empty tab).
    /// Suggestions show only once `draft` is non-empty and differs from this.
    var initialText: String = ""

    var showsSuggestions: Bool {
        // Stops at the first character that shows.
        draft.contains { !$0.isWhitespace } && draft != initialText
    }

    private var clearing: Task<Void, Never>?

    /// Ends the edit like `end()`, but with suggestions showing the list keeps its draft and rows for the length of the
    /// overlay's fade (`DCMotion.quickDuration` and a beat), so it fades with what it showed instead of Home's tiles.
    func endAfterFade() {
        guard showsSuggestions else { end(); return }
        historyLookup?.cancel()
        historyLookup = nil
        clearing?.cancel()
        clearing = Task { [weak self] in
            try? await Task.sleep(for: .seconds(DCMotion.quickDuration) + .milliseconds(70))
            guard !Task.isCancelled else { return }
            self?.end()
        }
    }

    private var warmUp: Task<Void, Never>?

    func begin(initialText: String) {
        if clearing != nil { end() }
        self.initialText = initialText
        let historySource = history?()
        let bookmarkSource = bookmarks?()
        if historySource != nil || bookmarkSource != nil {
            warmUp = Task {
                await historySource?.warmUp()
                await bookmarkSource?.warmUp()
            }
        }
        selectedSuggestionIndex = nil
        if draft != initialText {
            draft = initialText
        }
    }

    func end() {
        clearing?.cancel()
        clearing = nil
        initialText = ""
        selectedSuggestionIndex = nil
        historyLookup?.cancel()
        historyLookup = nil
        heldBookmarks = nil
        if !historyRows.isEmpty { historyRows = [] }
        if !bookmarkRows.isEmpty { bookmarkRows = [] }
        if !draft.isEmpty {
            draft = ""
        }
    }

    /// The pointer selects the row it is over, so the pointer and the arrow keys never mark two rows.
    func select(index: Int) {
        if selectedSuggestionIndex != index {
            selectedSuggestionIndex = index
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

}

/// One row in the local address suggestion list. Row 1 is always what Return runs.
enum AddressSuggestionRow: Identifiable, Equatable {
    case action(AddressInput.Action)
    case tab(OpenTabSuggestion)
    case site(HomeSite)
    case bookmark(BookmarkSuggestion)
    case history(HistorySuggestion)

    var id: String {
        switch self {
        case .action(.open(let url)): "action-open-\(url.absoluteString)"
        case .action(.askAgent): "action-ask"
        case .action(.webSearch(let url)): "action-web-\(url.absoluteString)"
        case .tab(let tab): "tab-\(tab.id)"
        case .site(let site): "site-\(site.id)"
        case .bookmark(let page): "bookmark-\(page.id)"
        case .history(let page): "history-\(page.id)"
        }
    }
}

enum AddressSuggestionsBuilder {
    static let limit = 6
    static let historyLimit = 3
    static let bookmarkLimit = 2
    static let tabLimit = 2

    /// The one place bookmark and history rows join the list (the list view and the iPhone bar's Return both call it,
    /// so the highlighted index and the committed row are the same). They only fill the slots left under `limit`,
    /// after every existing row, so nothing already on screen moves: at most `bookmarkLimit` bookmarks, then at most
    /// `historyLimit` history rows. A bookmark is not repeated as a site row, nor its page as a history row, nor a tab
    /// row's page as either; an empty `rows` (nothing typed) stays empty.
    static func merging(
        _ rows: [AddressSuggestionRow],
        bookmarks: [BookmarkSuggestion],
        history: [HistorySuggestion],
        limit: Int = limit
    ) -> [AddressSuggestionRow] {
        guard !rows.isEmpty, rows.count < limit, !(bookmarks.isEmpty && history.isEmpty) else { return rows }
        var result = rows
        var shown = Set(rows.compactMap {
            switch $0 {
            case .site(let site): pageIdentity(site.siteURL)
            case .tab(let tab): pageIdentity(tab.url)
            default: nil
            }
        })
        var taken = 0
        for page in bookmarks where taken < bookmarkLimit && result.count < limit {
            guard shown.insert(pageIdentity(page.url)).inserted else { continue }
            result.append(.bookmark(page))
            taken += 1
        }
        taken = 0
        for page in history where taken < historyLimit && result.count < limit {
            guard shown.insert(pageIdentity(page.url)).inserted else { continue }
            result.append(.history(page))
            taken += 1
        }
        return result
    }

    /// An address without its scheme and trailing slash, host lowercased (a path is case-sensitive): two spellings of
    /// one page compare equal.
    private static func pageIdentity(_ url: String) -> String {
        var text = url
        if let scheme = text.range(of: "://") { text = String(text[scheme.upperBound...]) }
        while text.hasSuffix("/") { text.removeLast() }
        guard let slash = text.firstIndex(of: "/") else { return text.lowercased() }
        return text[..<slash].lowercased() + text[slash...]
    }

    /// Builds at most `limit` local suggestion rows: classified actions first,
    /// followed by open tabs (`tabs`, at most `tabLimit`) and matching sites from `HomeSites.matches`. Never hits the
    /// network.
    static func rows(
        for rawText: String,
        context: AddressInput.Context,
        tiles: [HomeSite],
        tabs: [OpenTabSuggestion] = [],
        limit: Int = limit
    ) -> [AddressSuggestionRow] {
        // A long paste: the one Ask row, and no site search over it.
        if AddressInput.isLong(rawText) {
            return AddressInput.actions(for: rawText, context: context).map { .action($0) }
        }
        let text = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, limit > 0 else { return [] }

        let actions = AddressInput.actions(for: text, context: context)
        var result: [AddressSuggestionRow] = actions.prefix(limit).map { .action($0) }
        result.append(contentsOf: tabs.prefix(min(tabLimit, limit - result.count)).map { .tab($0) })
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
        case .webSearch:
            return String(localized: "Return searches the web", comment: "VoiceOver announcement when Return in the address bar will search the web")
        }
    }
}

struct AddressSuggestionsList: View {
    let app: AppModel
    /// Not observed: a page loading behind the list does not work the rows out again.
    let browser: ForumBrowserModel
    @ObservedObject var editState: AddressEditState
    @ObservedObject var siteVisits: SiteVisitStore
    let actions: BrowserActions

    @State private var lastDefaultKind: AddressInput.ActionKind?

    private var trimmedDraft: String {
        AddressInput.shortened(editState.draft).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var rows: [AddressSuggestionRow] {
        let tiles = HomeSites.tiles(forums: app.forums, visits: siteVisits.shownVisits)
        return AddressSuggestionsBuilder.merging(
            AddressSuggestionsBuilder.rows(
                for: editState.draft,
                context: app.addressInputContext(for: browser),
                tiles: tiles,
                tabs: app.openTabSuggestions(for: editState.draft)
            ),
            bookmarks: editState.bookmarkRows,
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
                            engineName: engineName
                        )
                        .padding(.horizontal, DCTheme.spacingM)
                        .padding(.vertical, 10)
                        .background(index == selectedIndex ? DCTheme.goldWash : Color.clear)
                        .onHover { hovering in
                            if hovering { editState.select(index: index) }
                        }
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
        .modifier(HomeScrollKeyboardDismiss(isEditingAddress: true))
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
        engineName: String
    ) -> some View {
        switch row {
        case .action(let action):
            let title = actionTitle(for: action, query: query, engineName: engineName)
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

        case .tab(let tab):
            pageRow(row, title: tab.title, host: tab.host, isSaved: false, isSelected: isSelected,
                    detail: String(localized: "Switch to tab · \(tab.place)", comment: "Second line of an address bar suggestion for a page that is open in another tab; the argument is its site"),
                    label: { String(localized: "Switch to tab: \($0), \(tab.place)", comment: "VoiceOver label of an address bar suggestion for an open tab: the page title, then its site") },
                    identifier: "addressSuggestion-tab-\(tab.id)")

        case .history(let page):
            pageRow(row, title: page.title, host: page.host, isSaved: false, isSelected: isSelected,
                    label: { String(localized: "Open \($0), \(page.host)", comment: "Address bar suggestion: open a page from history; the page title, then its site") },
                    identifier: "addressSuggestion-history-\(page.url)")

        case .bookmark(let page):
            pageRow(row, title: page.title, host: page.host, isSaved: true, isSelected: isSelected,
                    label: { String(localized: "Open \($0), bookmark, \(page.host)", comment: "VoiceOver label of an address bar suggestion for a saved page: the page title, the word bookmark, then its site") },
                    identifier: "addressSuggestion-bookmark-\(page.url)")
        }
    }

    /// The Site row's look exactly: icon, title, host; a saved page adds a small `bookmark.fill` mark after the title.
    private func pageRow(
        _ row: AddressSuggestionRow,
        title: String,
        host: String,
        isSaved: Bool,
        isSelected: Bool,
        detail: String? = nil,
        label: (String) -> String,
        identifier: String
    ) -> some View {
        let shown = title.isEmpty ? host : title
        return Button {
            DCHaptics.tap()
            app.performSuggestionRow(row, in: browser, actions: actions)
        } label: {
            HStack(spacing: DCTheme.spacingM) {
                ForumIcon(siteURL: "https://\(host)", name: host, iconURL: nil, size: 24)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 4) {
                        Text(verbatim: shown)
                            .font(.body)
                            .foregroundStyle(DCTheme.ink)
                            .lineLimit(1)
                        if isSaved {
                            Image(systemName: "bookmark.fill")
                                .font(.caption)
                                .foregroundStyle(DCTheme.inkMuted)
                        }
                    }
                    Text(verbatim: detail ?? host)
                        .font(.footnote)
                        .foregroundStyle(DCTheme.inkMuted)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if detail != nil {
                    Image(systemName: "square.on.square")
                        .font(.footnote)
                        .foregroundStyle(DCTheme.inkMuted)
                        .dynamicTypeSize(...DynamicTypeSize.xxLarge) // the text needs the room
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label(shown))
        .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
        .accessibilityIdentifier(identifier)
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
        case .webSearch:
            Image(systemName: "magnifyingglass")
                .font(.body)
                .foregroundStyle(DCTheme.inkMuted)
        }
    }

    private func actionTitle(
        for action: AddressInput.Action,
        query: String,
        engineName: String
    ) -> String {
        switch action {
        case .open(let url):
            let display = BrowserAddress.display(url)
            let target = display.isEmpty ? url.absoluteString : display
            return String(localized: "Open \(target)", comment: "Address bar suggestion: open a web address")
        case .askAgent(let prompt):
            let prompt = AddressInput.shortened(prompt)
            return String(localized: "Ask the Agent: “\(prompt)”", comment: "Address bar suggestion: ask the Agent about the current page")
        case .webSearch:
            return String(localized: "Search \(engineName) for “\(query)”", comment: "Address bar suggestion: search the web with the chosen search engine")
        }
    }

    private func actionIdentifier(for action: AddressInput.Action) -> String {
        switch action {
        case .open: "addressSuggestion-open"
        case .askAgent: "addressSuggestion-askAgent"
        case .webSearch: "addressSuggestion-webSearch"
        }
    }
}

extension AppModel {
    func addressInputContext(for browser: ForumBrowserModel) -> AddressInput.Context {
        AddressInput.Context(
            currentSiteURL: browser.homeSiteURL,
            canAskAgent: true,
            searchesFirst: browser.showsForumsHome,
            webSearchURL: { [weak self] in self?.webSearchURL(query: $0) }
        )
    }

    func performSuggestionRow(_ row: AddressSuggestionRow, in browser: ForumBrowserModel, actions: BrowserActions) {
        switch row {
        case .action(let action):
            performAddressAction(action, in: browser)
        case .tab(let tab):
            browser.setEditingAddress(false)
            router.addressEditRevision &+= 1
            switchToTabFromUI(id: tab.id)
        case .history(let page):
            openSuggestedPage(page.url, in: browser)
        case .bookmark(let page):
            openSuggestedPage(page.url, in: browser)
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

    private func openSuggestedPage(_ address: String, in browser: ForumBrowserModel) {
        browser.setEditingAddress(false)
        router.addressEditRevision &+= 1
        if let url = URL(string: address) { browser.load(url) }
    }

    func performAddressAction(_ action: AddressInput.Action, in browser: ForumBrowserModel) {
        switch action {
        case .open(let url), .webSearch(let url):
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
    /// instead of dropping it. From Home: `prepareHomeForQuestion`.
    func askAgentFromAddressBar(_ prompt: String, in browser: ForumBrowserModel) {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, prepareHomeForQuestion(in: browser) else { return }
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
