import SwiftUI

// MARK: - Home, the start page (design-unified.md §3)
//
// Fixed order: the address field, Sites (pinned first, then most visited;
// forums are just sites, with the grey badge only here), Bookmarks (the newest
// saved pages, design-home-bookmarks.md), Recent (the newest
// History items), Continue reading and Following. With no sites yet: the
// address field and a card of three suggested sites. Shown over the web view
// (BrowserContent), which stays loaded under it.

struct HomeView: View {
    @ObservedObject var app: AppModel
    let browser: ForumBrowserModel
    let isEditingAddress: Bool
    let currentURL: URL?
    let actions: BrowserActions

    init(
        app: AppModel,
        isEditingAddress: Bool,
        currentURL: URL?,
        actions: BrowserActions
    ) {
        self.app = app
        self.browser = app.browser
        self.isEditingAddress = isEditingAddress
        self.currentURL = currentURL
        self.actions = actions
    }

    var body: some View {
        HomeOrSuggestions(
            app: app,
            browser: browser,
            editState: browser.addressEditState,
            isEditingAddress: isEditingAddress,
            currentURL: currentURL,
            actions: actions
        )
    }
}

private struct HomeOrSuggestions: View {
    let app: AppModel
    let browser: ForumBrowserModel
    @ObservedObject var editState: AddressEditState
    let isEditingAddress: Bool
    let currentURL: URL?
    let actions: BrowserActions

    var body: some View {
        if isEditingAddress, editState.showsSuggestions {
            AddressSuggestionsList(
                app: app,
                browser: browser,
                editState: editState,
                siteVisits: app.siteVisits,
                actions: actions
            )
        } else {
            HomeList(
                app: app,
                browser: browser,
                siteVisits: app.siteVisits,
                bookmarks: app.homeBookmarks,
                isEditingAddress: isEditingAddress,
                currentURL: currentURL,
                actions: actions
            )
        }
    }
}

private struct HomeList: View {
    @ObservedObject var app: AppModel
    let browser: ForumBrowserModel
    @ObservedObject var siteVisits: SiteVisitStore
    @ObservedObject var bookmarks: HomeBookmarks
    let isEditingAddress: Bool
    let currentURL: URL?
    let actions: BrowserActions
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var forumToRemove: Forum?
    /// A bookmark's address, or "" for the Sites title.
    @AccessibilityFocusState private var focusedBookmark: String?

    private var tiles: [HomeSite] {
        PerfProbe.time("HomeSites.tiles") {
            HomeSites.tiles(forums: app.forums, visits: siteVisits.shownVisits)
        }
    }

    var body: some View {
        let _ = PerfProbe.hit("HomeList.body")
        let tiles = tiles
        ScrollView {
            LazyVStack(alignment: .leading, spacing: DCTheme.spacingL) {
                VStack(alignment: .leading, spacing: 0) {
                    if app.homeCoversPage, let currentURL { backToPageRow(currentURL) }
                    header
                }
                .padding(.horizontal, 4)

                if tiles.isEmpty {
                    suggestedCard
                } else {
                    sitesSection(tiles)
                }
                bookmarksSection(tiles)
                recentSection
                continueReadingSection
                followingSection
            }
            .padding(.horizontal, 20)
            .padding(.top, DCTheme.spacingS)
            .padding(.bottom, DCTheme.spacingM)
        }
        .scrollDismissesKeyboard(.immediately)
        .modifier(HomeScrollKeyboardDismiss(isEditingAddress: isEditingAddress))
        .scrollContentBackground(.hidden)
        .frame(maxWidth: 760)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(DCTheme.pageBackground.ignoresSafeArea())
        .accessibilityIdentifier("home")
        .task { await bookmarks.loadOnce() }
    }

    // MARK: Header

    /// Home over a page, where the bar has no Back button: the way back to the page.
    private func backToPageRow(_ url: URL) -> some View {
        let host = BrowserAddress.host(url)
        return Button {
            DCHaptics.tap()
            withAnimation(DCMotion.respecting(reduceMotion)) { browser.hideForumsHome() }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "chevron.backward")
                    .accessibilityHidden(true)
                Text("Back to \(host.isEmpty ? BrowserAddress.display(url) : host)", comment: "Home over a page: the row that returns to it; placeholder is the website domain")
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                    .truncationMode(.middle)
            }
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(DCTheme.goldInk)
            .frame(maxWidth: .infinity, minHeight: DCTheme.controlHeight, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityIdentifier("homeBackToPage")
    }

    private var header: some View {
        HStack(alignment: .center, spacing: DCTheme.spacingS) {
            Text("Home", comment: "Title of the Home screen")
                .font(DCType.largeTitle)
                .foregroundStyle(DCTheme.ink)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("homeHeader")
            Spacer(minLength: 0)
            headerButton("clock.arrow.circlepath", Text("History", comment: "Home button: the history of conversations and results"), id: "homeHistory", action: actions.openHistory)
            headerButton("gearshape", Text("Settings"), id: "homeSettings", action: actions.openSettings)
        }
        .padding(.bottom, DCTheme.spacingXS)
    }

    private func headerButton(_ symbol: String, _ label: Text, id: String, action: @escaping () -> Void) -> some View {
        Button {
            DCHaptics.tap()
            action()
        } label: {
            Image(systemName: symbol)
                .font(.title3.weight(.medium))
                .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                .frame(minWidth: DCTheme.controlHeight, minHeight: DCTheme.controlHeight)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .foregroundStyle(DCTheme.ink)
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }

    // MARK: Sites

    private var columns: [GridItem] {
        if dynamicTypeSize.isAccessibilitySize {
            return Array(repeating: GridItem(.flexible(), spacing: DCTheme.spacingS, alignment: .top), count: 2)
        }
        if horizontalSizeClass == .regular {
            return [GridItem(.adaptive(minimum: 88), spacing: DCTheme.spacingS, alignment: .top)]
        }
        return Array(repeating: GridItem(.flexible(), spacing: DCTheme.spacingS, alignment: .top), count: 4)
    }

    private func sitesSection(_ tiles: [HomeSite]) -> some View {
        VStack(alignment: .leading, spacing: DCTheme.spacingS) {
            sectionTitle("Sites", comment: "Home section: pinned and most visited sites")
                .accessibilityFocused($focusedBookmark, equals: "")
                .padding(.horizontal, 16)
            LazyVGrid(columns: columns, alignment: .center, spacing: DCTheme.spacingL) {
                ForEach(tiles) { site in
                    siteButton(site)
                }
                Button(action: actions.addForum) {
                    SiteTileLabel(title: String(localized: "Add", comment: "Home's last site tile: add a site")) { size in
                        RoundedRectangle(cornerRadius: size * DCTheme.forumIconCornerRatio, style: .continuous)
                            .fill(DCTheme.surfaceRaised)
                            .frame(width: size, height: size)
                            .overlay {
                                Image(systemName: "plus")
                                    .font(.system(size: size * 0.4, weight: .semibold))
                                    .foregroundStyle(DCTheme.goldInk)
                            }
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Add a site")
                .accessibilityIdentifier("homeAddSite")
            }
            .padding(.vertical, DCTheme.spacingXS)
        }
    }

    @ViewBuilder
    private func siteButton(_ site: HomeSite) -> some View {
        let button = Button { open(site) } label: {
            SiteTile(site: site, isCurrent: isCurrent(site))
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .contextMenu { siteMenu(site) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(site.name)
        .accessibilityValue(site.host)
        .accessibilityAddTraits(.isButton)
        .accessibilityAction(named: site.isPinned ? "Unpin" : "Pin") { togglePin(site) }
        .accessibilityAction(named: "Remove") { confirmRemoval(site) }
        .accessibilityIdentifier("siteTile-\(site.host)")
        // A new identity when the pin changes, so the menu is built afresh.
        .id("\(site.siteURL)-\(site.isPinned)")
        if let forum = site.forum {
            // The dialog is a popover on iPad; anchor it to this tile.
            button.forumRemovalDialog($forumToRemove, app: app, for: forum)
        } else {
            button
        }
    }

    /// Native menu, buttons only (design-unified.md, "Menus are native menus only").
    @ViewBuilder
    private func siteMenu(_ site: HomeSite) -> some View {
        Button { togglePin(site) } label: {
            if site.isPinned {
                Label("Unpin", systemImage: "pin.slash")
            } else {
                Label("Pin", systemImage: "pin")
            }
        }
        Divider()
        Button(role: .destructive) { confirmRemoval(site) } label: {
            // A directory site asks what happens to its saved data first.
            if site.forum != nil {
                Label("Remove…", systemImage: "trash")
            } else {
                Label("Remove", systemImage: "trash")
            }
        }
    }

    private func isCurrent(_ site: HomeSite) -> Bool {
        app.isCurrent(site, pageURL: currentURL)
    }

    private func togglePin(_ site: HomeSite) {
        DCHaptics.tap()
        app.setSitePinned(!site.isPinned, site)
    }

    /// A forum asks what happens to its saved data; another site is just forgotten.
    /// From a context menu the dialog presents once the menu has dismissed: set
    /// during the dismissal, the dialog (a popover on iPad) is dropped and the
    /// binding resets, so "Remove Forum" never appears.
    private func confirmRemoval(_ site: HomeSite) {
        guard let forum = site.forum else {
            app.removeSite(siteURL: site.siteURL, deleteData: false)
            return
        }
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(400))
            forumToRemove = forum
        }
    }

    private func open(_ site: HomeSite) {
        DCHaptics.tap()
        browser.setEditingAddress(false)
        if let forum = site.forum {
            actions.openForum(forum)
        } else if let url = site.url {
            siteVisits.noteVisit(siteURL: site.siteURL, name: site.name, isForum: false)
            app.browser.load(url)
        }
    }

    // MARK: No sites yet

    /// Three suggested ordinary sites, no badge and no explanatory text.
    @ViewBuilder
    private var suggestedCard: some View {
        let suggestions = Array(AppModel.onboardingSuggestions().prefix(3))
        if !suggestions.isEmpty {
            homeCard(suggestions) { suggested in
                Button { app.openSuggestedSite(suggested) } label: {
                    HStack(spacing: DCTheme.spacingM) {
                        ForumIcon(suggested: suggested, size: 40)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(suggested.name)
                                .font(.body.weight(.semibold))
                                .foregroundStyle(DCTheme.ink)
                                .lineLimit(1)
                            Text(suggested.description)
                                .font(.footnote)
                                .foregroundStyle(DCTheme.inkMuted)
                                .lineLimit(dynamicTypeSize.isAccessibilitySize ? 3 : 1)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 20)
                    .padding(.vertical, 14)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
                .accessibilityHint("Opens \(suggested.host)")
                .accessibilityIdentifier("suggestedSite-\(suggested.host)")
            }
        }
    }

    // MARK: Bookmarks

    @ViewBuilder
    private func bookmarksSection(_ tiles: [HomeSite]) -> some View {
        let rows = HomeBookmarks.rows(bookmarks.newest, tiles: tiles)
        if !rows.isEmpty {
            // At accessibility sizes the link moves under the title.
            let header = dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
                : AnyLayout(HStackLayout(alignment: .firstTextBaseline))
            VStack(alignment: .leading, spacing: DCTheme.spacingS) {
                header {
                    sectionTitle("Bookmarks", comment: "Home section: the pages saved last")
                    if !dynamicTypeSize.isAccessibilitySize { Spacer() }
                    sectionLink(
                        Text("All Bookmarks", comment: "Home Bookmarks: the link to the whole list"),
                        id: "homeAllBookmarks",
                        action: app.openBookmarks
                    )
                }
                .padding(.horizontal, 16)
                homeCard(rows) { bookmark in
                    bookmarkRow(bookmark, in: rows)
                }
            }
        }
    }

    private func bookmarkRow(_ bookmark: Bookmark, in rows: [Bookmark]) -> some View {
        let name = bookmark.title.isEmpty ? bookmark.host : bookmark.title
        let stacked = dynamicTypeSize.isAccessibilitySize
        return VStack(alignment: .leading, spacing: 0) {
            Button { open(bookmark) } label: {
                HomeRow(title: name, detail: bookmark.host, stacked: stacked) {
                    Image(systemName: "bookmark.fill")
                        .font(.body)
                        .foregroundStyle(DCTheme.ink)
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 14)
            }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .contextMenu {
                Button { openInNewTab(bookmark) } label: {
                    Label("Open in New Tab", systemImage: "plus.square.on.square")
                }
                .disabled(!app.tabs.canOpenTab)
                Divider()
                Button(role: .destructive) { remove(bookmark, in: rows) } label: {
                    Label("Remove Bookmark", systemImage: "trash")
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: name))
            .accessibilityValue(Text(verbatim: bookmark.host))
            .accessibilityAddTraits(.isButton)
            .accessibilityAction(named: "Open in New Tab") { openInNewTab(bookmark) }
            .accessibilityAction(named: "Remove Bookmark") { remove(bookmark, in: rows) }
            .accessibilityIdentifier("homeBookmark-\(bookmark.url)")
            .accessibilityFocused($focusedBookmark, equals: bookmark.url)
            if bookmarks.failedRemove == bookmark.url {
                Text("Couldn't delete the bookmark.")
                    .font(.footnote)
                    .foregroundStyle(DCTheme.danger)
                    .padding(.horizontal, 20)
                    .padding(.bottom, DCTheme.spacingS)
            }
        }
    }

    private func open(_ bookmark: Bookmark) {
        DCHaptics.tap()
        browser.setEditingAddress(false)
        app.openBookmark(bookmark)
    }

    private func openInNewTab(_ bookmark: Bookmark) {
        DCHaptics.tap()
        browser.setEditingAddress(false)
        app.tabs.openTab(url: URL(string: bookmark.url))
    }

    /// VoiceOver focus then moves to the next row, else the one before, else the Sites title.
    private func remove(_ bookmark: Bookmark, in rows: [Bookmark]) {
        DCHaptics.tap()
        let index = rows.firstIndex(of: bookmark) ?? 0
        let next = rows.indices.contains(index + 1) ? rows[index + 1].url : (index > 0 ? rows[index - 1].url : "")
        Task {
            await bookmarks.remove(bookmark.url)
            focusedBookmark = bookmarks.failedRemove ?? next
        }
    }

    // MARK: Recent

    /// The newest History items: saved summaries, chats and answers.
    private var recentItems: [HomeRecentItem] {
        PerfProbe.time("HomeRecent.items") {
            HomeRecent.items(sessions: Array(app.sessions.values), runs: app.agentRuns)
        }
    }

    @ViewBuilder
    private var recentSection: some View {
        let items = recentItems
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: DCTheme.spacingS) {
                HStack(alignment: .firstTextBaseline) {
                    sectionTitle("Recent", comment: "Home section: the newest conversations and results")
                    Spacer()
                    sectionLink(
                        Text("History", comment: "Home Recent: the link to all of History"),
                        id: "recentHistoryLink",
                        action: actions.openHistory
                    )
                }
                .padding(.horizontal, 16)
                homeCard(items) { item in
                    Button { openRecent(item) } label: {
                        RecentRow(item: item)
                            .padding(.horizontal, 20)
                            .padding(.vertical, 14)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("recent-\(item.id)")
                }
            }
        }
    }

    private func openRecent(_ item: HomeRecentItem) {
        DCHaptics.tap()
        browser.setEditingAddress(false)
        switch item.target {
        case .topic(let topicKey): app.openTopic(topicKey: topicKey)
        case .askRun(let id): app.openAgentRun(id: id)
        }
    }

    // MARK: Continue reading

    @ViewBuilder
    private var continueReadingSection: some View {
        let sessions = PerfProbe.time("HomeSections.continueReading") {
            HomeSections.continueReading(Array(app.sessions.values))
        }
        if !sessions.isEmpty {
            VStack(alignment: .leading, spacing: DCTheme.spacingS) {
                sectionTitle("Continue reading", comment: "Home section: the topics read last")
                    .padding(.horizontal, 16)
                homeCard(sessions) { session in
                    Button {
                        DCHaptics.tap()
                        app.openTopic(topicKey: session.topicKey)
                    } label: {
                        ContinueReadingRow(session: session, forum: app.forumInfo(siteURL: session.siteURL))
                            .padding(.horizontal, 20)
                            .padding(.vertical, 14)
                    }
                    .tint(.primary)
                    .accessibilityIdentifier("continueReading-\(session.topicID)")
                }
            }
        }
    }

    // MARK: Following

    @ViewBuilder
    private var followingSection: some View {
        let following = PerfProbe.time("HomeSections.watching") {
            HomeSections.watching(app.watchedTopics)
        }
        if !following.isEmpty {
            VStack(alignment: .leading, spacing: DCTheme.spacingS) {
                sectionTitle("Following", comment: "Home section: followed topics with new replies")
                    .padding(.horizontal, 16)
                homeCard(following) { watched in
                    Button {
                        DCHaptics.tap()
                        app.openWatched(watched)
                    } label: {
                        HStack(spacing: DCTheme.spacingM) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(watched.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(DCTheme.ink)
                                    .lineLimit(2)
                                Text(app.forumInfo(siteURL: watched.siteURL).displayName)
                                    .font(.caption)
                                    .foregroundStyle(DCTheme.inkMuted)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: DCTheme.spacingS)
                            NewRepliesBadge(text: String(localized: "\(watched.newReplies) new", comment: "Badge: number of new replies in a followed topic"))
                        }
                        .padding(.horizontal, 20)
                        .padding(.vertical, 14)
                        .contentShape(Rectangle())
                    }
                    .tint(.primary)
                    .accessibilityIdentifier("following-\(watched.topicID)")
                }
            }
        }
    }

    private func homeCard<Item: Identifiable, Row: View>(
        _ items: [Item],
        @ViewBuilder row: @escaping (Item) -> Row
    ) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                row(item)
                if index < items.count - 1 {
                    Divider()
                        .padding(.horizontal, 20)
                }
            }
        }
        .background(DCTheme.surface, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
    }

    /// The gold link at the end of a section's title.
    private func sectionLink(_ label: Text, id: String, action: @escaping () -> Void) -> some View {
        Button {
            DCHaptics.tap()
            action()
        } label: {
            label
                .font(.body)
                .foregroundStyle(DCTheme.goldInk)
                .textCase(nil)
                .frame(minHeight: DCTheme.controlHeight)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
    }

    private func sectionTitle(_ key: LocalizedStringKey, comment: StaticString) -> some View {
        Text(key, comment: comment)
            .font(.title3.weight(.semibold))
            .foregroundStyle(DCTheme.ink)
            .textCase(nil)
            .accessibilityAddTraits(.isHeader)
    }
}

struct HomeScrollKeyboardDismiss: ViewModifier {
    let isEditingAddress: Bool

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollPhaseChange { _, phase in
                if phase == .interacting, isEditingAddress {
                    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                }
            }
        } else {
            content
        }
    }
}

// MARK: - Site tiles

/// One site on the grid: its own colour, its name, and (forums only) the grey
/// speech-bubble badge, which shows nowhere else.
private struct SiteTile: View {
    let site: HomeSite
    var isCurrent = false

    var body: some View {
        SiteTileLabel(title: site.name, isCurrent: isCurrent) { size in
            ZStack(alignment: .bottomTrailing) {
                ForumIcon(siteURL: site.siteURL, name: site.name, iconURL: site.iconURL, size: size)
                if site.isForum {
                    ForumBadge()
                        .offset(x: 4, y: 4)
                }
            }
        }
    }
}

private struct SiteTileLabel<Icon: View>: View {
    let title: String
    var isCurrent = false
    let icon: (CGFloat) -> Icon
    @ScaledMetric(relativeTo: .body) private var iconSize: CGFloat = DCTheme.forumTileIcon

    var body: some View {
        VStack(spacing: 6) {
            icon(min(iconSize, 72))
            Text(verbatim: title)
                .font(.caption)
                .foregroundStyle(DCTheme.ink)
                .lineLimit(2, reservesSpace: true)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
        }
        .padding(.vertical, DCTheme.spacingXS)
        .frame(maxWidth: .infinity, alignment: .top)
        .contentShape(Rectangle())
        .overlay(alignment: .top) {
            if isCurrent {
                RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous)
                    .strokeBorder(DCTheme.goldInk.opacity(0.55), lineWidth: 1.5)
                    .padding(2.5)
                    .allowsHitTesting(false)
            }
        }
    }
}

/// The forum badge: a grey disc with a speech bubble.
private struct ForumBadge: View {
    var body: some View {
        Circle()
            .fill(Color(light: 0x48484A, dark: 0x48484A))
            .frame(width: 20, height: 20)
            .overlay {
                Image(systemName: "bubble.left.fill")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.white)
            }
            .overlay { Circle().strokeBorder(DCTheme.ground, lineWidth: 2).padding(-1) }
            .accessibilityHidden(true)
    }
}

/// A row of Home's cards: a 28 pt glyph column, then a title and a detail line. `stacked` (accessibility sizes) puts the
/// glyph above the text and lets the lines wrap.
private struct HomeRow<Icon: View>: View {
    let title: String
    let detail: String
    var stacked = false
    @ViewBuilder let icon: Icon

    var body: some View {
        let layout = stacked
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: DCTheme.spacingS))
            : AnyLayout(HStackLayout(spacing: DCTheme.spacingM))
        layout {
            icon
                .frame(width: stacked ? nil : 28)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: title)
                    .font(.subheadline)
                    .foregroundStyle(DCTheme.ink)
                    .lineLimit(stacked ? 3 : 1)
                Text(verbatim: detail)
                    .font(.footnote)
                    .foregroundStyle(DCTheme.inkMuted)
                    .lineLimit(stacked ? 2 : 1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 2)
        .contentShape(Rectangle())
    }
}

/// A row of Recent: icon, the first words, then kind · host · time.
private struct RecentRow: View {
    let item: HomeRecentItem

    private var kindLabel: String {
        switch item.kind {
        case .agent: String(localized: "Agent", comment: "Home Recent: a saved Agent answer")
        case .ask: String(localized: "Agent", comment: "Home Recent: a site search the Agent ran")
        case .summary: String(localized: "Summary", comment: "Home Recent: a saved summary")
        }
    }

    private var detail: String {
        let when = Date().timeIntervalSince(item.date) < 60
            ? String(localized: "just now", comment: "Home Recent: less than a minute ago")
            : item.date.formatted(.relative(presentation: .named, unitsStyle: .narrow))
        return [kindLabel, item.host, when].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    var body: some View {
        HomeRow(title: item.title, detail: detail) {
            if item.isAgent {
                DCAgentRing(size: 20, lineWidth: DCTheme.ringWidth)
            } else {
                Image(systemName: "doc.text")
                    .font(.body)
                    .foregroundStyle(DCTheme.ink)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Rows and styles

private struct ContinueReadingRow: View {
    let session: TopicSession
    let forum: Forum

    var body: some View {
        let newer = HomeSections.newerReplies(session)
        HStack(spacing: DCTheme.spacingM) {
            ForumIcon(forum: forum, size: 30)
            VStack(alignment: .leading, spacing: 2) {
                Text(session.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                if newer > 0 {
                    Text("\(newer) newer replies", comment: "Home Continue reading: posts added since the topic was summarized")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(DCTheme.newRepliesBadgeText)
                } else {
                    Text(verbatim: "\(forum.displayName) · \(session.lastSeenAt.formatted(.relative(presentation: .named, unitsStyle: .abbreviated)))")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/// The gold "12 new" seal.
private struct NewRepliesBadge: View {
    let text: String

    var body: some View {
        Text(text)
            .font(DCType.caption)
            .foregroundStyle(DCTheme.newRepliesBadgeText)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(DCTheme.newRepliesBadgeBackground, in: RoundedRectangle(cornerRadius: DCTheme.radiusSm, style: .continuous))
            .lineLimit(1)
            .fixedSize()
    }
}

enum HomeStyle {
    /// The podcast card: warm ink in light, raised warm surface in dark.
    static let podcastCard = Color(light: 0x1A1612, dark: 0x2A251E)
}

// MARK: - Back from Home to the page

extension AppModel {
    /// Home covers a page and the bar has no Back button (iPhone, narrow iPad).
    var homeCoversPage: Bool {
        router.usesDrawer && browser.isForumsHomeRequested && browser.currentURL != nil && !browser.isEditingAddress
    }
}

/// The swipe from the screen's leading edge that goes back on a web page, for Home over a page. On the window, so
/// nothing lies over Home's own rows; off while a sheet is up.
struct LeadingEdgeSwipe: UIViewRepresentable {
    let isOn: Bool
    let onSwipe: () -> Void

    func makeUIView(context: Context) -> EdgeView { EdgeView() }

    func updateUIView(_ view: EdgeView, context: Context) {
        view.recognizer.isEnabled = isOn
        view.recognizer.edges = context.environment.layoutDirection == .rightToLeft ? .right : .left
        view.onSwipe = onSwipe
    }

    final class EdgeView: UIView {
        let recognizer = UIScreenEdgePanGestureRecognizer()
        var onSwipe: () -> Void = {}

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            recognizer.addTarget(self, action: #selector(panned))
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError() }

        override func willMove(toWindow newWindow: UIWindow?) {
            super.willMove(toWindow: newWindow)
            recognizer.view?.removeGestureRecognizer(recognizer)
            newWindow?.addGestureRecognizer(recognizer)
        }

        /// Like the web page's: far enough, or let go while moving inwards.
        static func goesBack(distance: CGFloat, velocity: CGFloat, width: CGFloat) -> Bool {
            distance > width / 2 || (distance > 20 && velocity > 300)
        }

        @objc private func panned() {
            guard recognizer.state == .ended, let window, window.rootViewController?.presentedViewController == nil else { return }
            let inwards: CGFloat = recognizer.edges == .right ? -1 : 1
            if Self.goesBack(
                distance: recognizer.translation(in: window).x * inwards,
                velocity: recognizer.velocity(in: window).x * inwards,
                width: window.bounds.width
            ) { onSwipe() }
        }
    }
}
