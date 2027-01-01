import SwiftUI

/// History: one paged timeline of the pages the person visited and the summaries, answers, chats and failed work
/// they made (design-history-page.md). Search, an All / Pages / AI control and a site filter narrow it; running work
/// and Following sit above it while nothing narrows it. The rows come from `HistoryStore` through
/// `HistoryListModel`, 50 at a time.
struct HistoryView: View {
    @ObservedObject var app: AppModel
    @StateObject private var list: HistoryListModel
    @State private var pendingDeletion: HistoryRow?
    @State private var showsFollowing = false
    @State private var showsSites = false
    @State private var keepNote: String?
    /// An archived summary or answer open in the read-only reader, with the row it came from.
    @State private var archived: (row: HistoryRow, entry: HistoryArchive.Entry)?
    @FocusState private var searchFocused: Bool
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    init(app: AppModel) {
        self.app = app
        _list = StateObject(wrappedValue: app.makeHistoryListModel())
    }

    /// The saved answer being read (an Agent answer or an old Research run), if one is open.
    private var openAnswer: AgentRun? {
        app.savedAnswerRunID.flatMap { id in app.agentRuns.first { $0.id == id } }
    }

    var body: some View {
        Group {
            if let run = openAnswer {
                SavedAnswerView(
                    run: run,
                    siteName: app.isForumRecord(run)
                        ? app.forumInfo(siteURL: run.siteURL).displayName
                        : ForumSite.host(of: run.siteURL),
                    parse: app.linkParser(for: run),
                    onBack: { app.savedAnswerRunID = nil },
                    onOpenSource: { sources, source in
                        app.openSavedSource(source, of: sources, siteURL: run.siteURL)
                    },
                    onOpenLink: { url in app.openSavedLink(url) },
                    sessions: app.sessions,
                    app: app,
                    onContinue: app.canContinueSavedAnswer(run) ? { await app.continueSavedAnswer(run) } : nil
                )
            } else if let archived {
                archivedReader(archived.row, archived.entry)
            } else if showsFollowing {
                followingBody
            } else {
                listBody
            }
        }
        // Closing History leaves the list, not the answer, for next time.
        .onDisappear { app.savedAnswerRunID = nil }
        .task { await list.start() }
        .toolbar { ToolbarItem(placement: .topBarTrailing) { HistoryClearButton(app: app) } }
        .onChange(of: app.historyClears) { list.reload() }
        .sheet(isPresented: $showsSites) { HistorySiteSheet(app: app, list: list) }
        .confirmationDialog(
            "Delete this saved summary?",
            isPresented: Binding(get: { pendingDeletion != nil }, set: { if !$0 { pendingDeletion = nil } }),
            titleVisibility: .visible
        ) {
            Button("Delete summary and chat", role: .destructive) {
                if let pendingDeletion { delete(pendingDeletion, confirmed: true) }
                pendingDeletion = nil
            }
            Button("Cancel", role: .cancel) { pendingDeletion = nil }
        } message: {
            Text("This removes the locally saved summary and chat history. It cannot be undone.")
        }
    }

    /// The body of `SavedAnswerView` fed from the archive file, with Open page, Keep (answers) and Delete.
    private func archivedReader(_ row: HistoryRow, _ entry: HistoryArchive.Entry) -> some View {
        let run = AgentRun(archived: entry)
        return VStack(spacing: 0) {
            SavedAnswerView(
                run: run,
                siteName: app.historySiteName(row.host),
                parse: app.linkParser(for: run),
                onBack: { archived = nil },
                onOpenSource: { sources, source in app.openSavedSource(source, of: sources, siteURL: run.siteURL) },
                onOpenLink: { url in app.openSavedLink(url) },
                app: app,
                onContinue: row.kind == .answer && app.canContinueSavedAnswer(run) ? { await app.continueSavedAnswer(run) } : nil
            )
            HStack(spacing: 12) {
                Button { URL(string: entry.url).map(app.openSavedLink) } label: { Label("Open page", systemImage: "safari") }
                    .accessibilityIdentifier("archivedOpenPage")
                if row.kind == .answer {
                    Button {
                        app.keepArchived(entry)
                        list.setKept(true, for: row)
                        archived = nil
                    } label: { Label("Keep", systemImage: "pin") }
                        .accessibilityIdentifier("archivedKeep")
                }
                Button(role: .destructive) { delete(row, confirmed: row.kind != .summary) } label: { Label("Delete", systemImage: "trash") }
                    .accessibilityIdentifier("archivedDelete")
            }
            .buttonStyle(.bordered)
            .frame(minHeight: 44)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
        .background(DCTheme.pageBackground)
    }

    // MARK: List

    private var listBody: some View {
        VStack(spacing: 0) {
            searchBar
            typeControl
            if let host = list.host { siteChip(host) }
            List {
                if let keepNote {
                    Text(keepNote).font(.footnote).foregroundStyle(.secondary).accessibilityIdentifier("historyKeepNote")
                }
                if list.showsLiveWork {
                    runningRows
                    followingRow
                }
                ForEach(list.groups) { group in
                    Section {
                        ForEach(group.rows) { historyRow($0) }
                    } header: {
                        Text(HistoryDayGroups.title(for: group.day))
                            .accessibilityAddTraits(.isHeader)
                            .accessibilityIdentifier("historyDayHeader")
                    }
                }
                if list.isLoaded, list.groups.isEmpty { emptyState }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .accessibilityIdentifier("historyView")
            #if DEBUG
            .overlay(alignment: .topLeading) {
                // UI tests read how many rows the list holds (it pages 50 at a time).
                Color.clear.frame(width: 1, height: 1)
                    .accessibilityLabel("\(list.rowCount)").accessibilityIdentifier("historyLoadedRows")
            }
            #endif
        }
        .background(DCTheme.pageBackground)
    }

    private var searchBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").accessibilityHidden(true)
                TextField("Search history", text: $list.query)
                    .textFieldStyle(.plain)
                    .submitLabel(.search)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .focused($searchFocused)
                    .accessibilityIdentifier("historySearch")
                if !list.query.isEmpty {
                    Button { list.query = "" } label: { Image(systemName: "xmark.circle.fill") }
                        .accessibilityLabel("Clear search")
                }
            }
            .foregroundStyle(.secondary)
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .background(DCTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            Button {
                searchFocused = false
                showsSites = true
            } label: {
                Image(systemName: "line.3.horizontal.decrease")
                    .frame(width: 44, height: 44)
                    .foregroundStyle(list.host == nil ? Color.secondary : DCTheme.goldInk)
            }
            .accessibilityLabel(list.host.map { String(localized: "Site: \(siteName($0))", comment: "Accessibility label of History's site filter; the placeholder is a site name") }
                ?? String(localized: "Site: all sites"))
            .accessibilityIdentifier("historySiteFilter")
        }
        .padding(.horizontal, 16)
        .padding(.top, 6)
        .padding(.bottom, 10)
    }

    /// All / Pages / AI: a segmented control, a menu at accessibility text sizes.
    @ViewBuilder
    private var typeControl: some View {
        let picker = Picker("Show", selection: $list.type) {
            Text("All").tag(HistoryType.all)
            Text("Pages").tag(HistoryType.pages)
            Text("AI").tag(HistoryType.ai)
        }
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                Menu {
                    picker
                } label: {
                    Label("Show", systemImage: "line.3.horizontal.decrease.circle")
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                }
                .accessibilityIdentifier("historyTypeMenu")
            } else {
                picker.pickerStyle(.segmented).accessibilityIdentifier("historyTypePicker")
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
        .sensoryFeedback(.selection, trigger: list.type)
    }

    private func siteChip(_ host: String) -> some View {
        HStack {
            Button { list.host = nil } label: {
                HStack(spacing: 6) {
                    Text(verbatim: siteName(host))
                    Image(systemName: "xmark").font(.caption.weight(.bold))
                }
                .font(.subheadline)
                .foregroundStyle(DCTheme.goldInk)
                .padding(.leading, 12).padding(.trailing, 8)
                .frame(minHeight: 32)
                .background(DCTheme.goldWash, in: Capsule())
            }
            .accessibilityLabel(String(localized: "Site: \(siteName(host)). Remove filter", comment: "Accessibility label of History's site chip; the placeholder is a site name"))
            .accessibilityIdentifier("historySiteChip")
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
    }

    private var emptyState: some View {
        let searching = !list.trimmedQuery.isEmpty || list.host != nil || list.type != .all
        return Text(searching
            ? "No matches."
            : "Pages you visit and summaries, answers and chats you make appear here.")
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .accessibilityIdentifier("historyEmpty")
    }

    // MARK: Running and Following

    @ViewBuilder
    private var runningRows: some View {
        let running = app.activities.filter { !$0.status.isTerminal }
        if !running.isEmpty {
            Section {
                ForEach(running) { record in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .top, spacing: 12) {
                            ProgressView().frame(width: 28, height: 28)
                            VStack(alignment: .leading, spacing: 2) {
                                rowTitle(record.title)
                                Text("\(siteName(HistoryHost.of(record.siteURL) ?? record.siteURL)) · \(record.statusText)")
                                    .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                            }
                            Spacer(minLength: 0)
                            Button("Cancel", role: .destructive) { app.cancel(record: record) }
                                .font(.subheadline.weight(.semibold))
                                .buttonStyle(.borderless)
                        }
                        WorkProgressBar(recordID: record.id, progress: app.progress, tint: DCTheme.summaryTint)
                    }
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("activityRow")
                }
            }
        }
    }

    @ViewBuilder
    private var followingRow: some View {
        if !app.watchedTopics.isEmpty {
            Section {
                Button { showsFollowing = true } label: {
                    HStack {
                        Label("Following · \(app.watchedTopics.count) discussions", systemImage: "eye")
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("historyFollowing")
            }
        }
    }

    /// The watched topics, with Check now (the old Watching segment, one step down from the list).
    private var followingBody: some View {
        VStack(spacing: 0) {
            HStack {
                Button { showsFollowing = false } label: { Label("History", systemImage: "chevron.left") }
                    .accessibilityIdentifier("historyFollowingBack")
                Spacer()
                Button("Check now") {
                    DCHaptics.tap()
                    Task { await app.checkWatchedTopics(reason: .manual) }
                }
                .font(.subheadline.weight(.semibold))
                .accessibilityIdentifier("checkWatchedTopics")
            }
            .padding(.horizontal, 16).frame(minHeight: 44)
            List {
                Section {
                    ForEach(app.watchedTopics) { watchedRow($0) }
                } header: {
                    Text("Following").accessibilityAddTraits(.isHeader)
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .accessibilityIdentifier("historyView")
        }
        .background(DCTheme.pageBackground)
        // The last topic was unfollowed: back to the list.
        .onChange(of: app.watchedTopics.isEmpty) { _, empty in if empty { showsFollowing = false } }
    }

    // MARK: Rows

    private func siteName(_ host: String) -> String { app.historySiteName(host) }

    private func rowTitle(_ text: String) -> some View {
        Text(text).font(.subheadline.weight(.semibold)).lineLimit(2).fixedSize(horizontal: false, vertical: true)
    }

    /// A page, summary, answer or failed item: one layout, one element for VoiceOver.
    private func historyRow(_ row: HistoryRow) -> some View {
        let live = isLive(row)
        let failed = row.kind == .failed
        return Button { open(row) } label: {
            HStack(alignment: .top, spacing: 12) {
                icon(row)
                VStack(alignment: .leading, spacing: 2) {
                    Text(highlighted(row.title)).font(.subheadline.weight(.semibold)).lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(caption(row))
                        .font(.caption)
                        .foregroundStyle(failed ? DCTheme.danger : .secondary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                }
                Spacer(minLength: 0)
                if row.kept {
                    Image(systemName: "pin.fill").font(.caption).foregroundStyle(DCTheme.warning)
                        .accessibilityLabel("Kept")
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(identifier(row))
        .swipeActions(edge: .leading, allowsFullSwipe: true) { if canDelete(row, live: live) { deleteButton(row) } }
        .swipeActions(edge: .trailing, allowsFullSwipe: true) { if canKeep(row, live: live) { keepButton(row) } }
        .contextMenu {
            if canKeep(row, live: live) { keepButton(row) }
            if canDelete(row, live: live) { deleteButton(row) }
        }
        .onAppear { list.loadMoreIfNeeded(at: row) }
    }

    private func icon(_ row: HistoryRow) -> some View {
        let (symbol, tint): (String, Color) = switch row.kind {
        case nil: ("globe", .secondary)
        case .summary: ("text.alignleft", DCTheme.summaryTint)
        case .answer: ("sparkle.magnifyingglass", DCTheme.agentTint)
        case .failed: ("exclamationmark.triangle.fill", DCTheme.danger)
        }
        return Image(systemName: symbol)
            .font(.footnote.weight(.semibold))
            .foregroundStyle(tint)
            .frame(width: 28, height: 28)
            .background(tint.opacity(0.12), in: Circle())
            .accessibilityHidden(true)
    }

    /// "site · kind · time", and the error of failed work.
    private func caption(_ row: HistoryRow) -> String {
        let kind: String = switch row.kind {
        case nil: String(localized: "Page", comment: "History row kind")
        case .summary:
            app.sessions[row.ref]?.history.isEmpty == false
                ? String(localized: "Summary and chat", comment: "History row kind")
                : String(localized: "Summary", comment: "History row kind")
        case .answer: String(localized: "Answer", comment: "History row kind")
        case .failed: String(localized: "Failed", comment: "History row kind")
        }
        var parts = [siteName(row.host), kind, row.at.formatted(date: .omitted, time: .shortened)]
        if row.kind == .failed, let error = app.activities.first(where: { $0.id.uuidString == row.key.dropFirst(2) })?.error, !error.isEmpty {
            parts.append(error)
        }
        return parts.joined(separator: " · ")
    }

    /// The matched words of a search in bold.
    private func highlighted(_ title: String) -> AttributedString {
        // A pasted book is a title too: a search would mark every match in all of it.
        var text = AttributedString(HomeRecent.firstWords(title))
        for word in list.trimmedQuery.split(whereSeparator: \.isWhitespace) {
            var from = text.startIndex
            while let range = text[from...].range(of: word, options: [.caseInsensitive, .diacriticInsensitive]) {
                text[range].inlinePresentationIntent = .stronglyEmphasized
                from = range.upperBound
            }
        }
        return text
    }

    private func identifier(_ row: HistoryRow) -> String {
        switch row.kind {
        case nil: "historyPageRow"
        case .summary: "savedSummaryRow-\(app.sessions[row.ref]?.topicID ?? row.ref)"
        case .answer: "agentRunRow"
        case .failed: "activityRow"
        }
    }

    // MARK: Actions

    /// A summary, answer or failed item still has its record. One archived out of memory opens in the read-only
    /// reader (Keep, Delete there); a swipe or long-press needs the live record.
    private func isLive(_ row: HistoryRow) -> Bool {
        switch row.kind {
        case nil: true
        case .summary: app.sessions[row.ref] != nil
        case .answer: UUID(uuidString: row.ref).map { id in app.agentRuns.contains { $0.id == id } } ?? false
        case .failed: app.activities.contains { $0.id.uuidString == row.key.dropFirst(2) }
        }
    }

    /// A page of a search is one row for all its visits: delete it from the timeline.
    private func canDelete(_ row: HistoryRow, live: Bool) -> Bool {
        row.kind == nil ? list.trimmedQuery.isEmpty : live
    }

    private func canKeep(_ row: HistoryRow, live: Bool) -> Bool { (row.kind == .summary || row.kind == .answer) && live }

    private func deleteButton(_ row: HistoryRow) -> some View {
        Button(role: .destructive) { delete(row, confirmed: false) } label: { Label("Delete", systemImage: "trash") }
    }

    private func keepButton(_ row: HistoryRow) -> some View {
        Button { setKept(!row.kept, row) } label: {
            Label(row.kept ? "Unkeep" : "Keep", systemImage: row.kept ? "pin.slash" : "pin")
        }
        .tint(.orange)
    }

    private func open(_ row: HistoryRow) {
        switch row.kind {
        case nil, .failed: URL(string: row.ref).map(app.openSavedLink)
        case .summary where isLive(row): app.sessions[row.ref].map(app.open(session:))
        case .answer where isLive(row): UUID(uuidString: row.ref).map(app.openAgentRun(id:))
        case .summary, .answer: archived = app.archivedEntry(key: row.key).map { (row, $0) }
        }
    }

    private func delete(_ row: HistoryRow, confirmed: Bool) {
        switch row.kind {
        case nil:
            let deletion = list.deleteVisit(row)
            Task {
                if await deletion.value { return DCHaptics.success() }
                DCHaptics.warning()
                app.presentError(String(localized: "Couldn’t delete it from History.", comment: "Alert when deleting one History row failed; the row comes back"))
            }
            return
        case .summary:
            guard confirmed else { pendingDeletion = row; return }
            if isLive(row) { app.deleteSession(topicKey: row.ref) } else { app.deleteArchived(key: row.key) }
            if !isLive(row) { list.remove(row) }
            archived = nil
        case .answer:
            guard let id = UUID(uuidString: row.ref) else { return }
            if isLive(row) { app.deleteAgentRun(id: id) } else { app.deleteArchived(key: row.key) }
            if !isLive(row) { list.remove(row) }
            archived = nil
        case .failed:
            guard let id = UUID(uuidString: String(row.key.dropFirst(2))) else { return }
            app.removeActivity(id: id)
            if !isLive(row) { list.remove(row) }
        }
    }

    private func setKept(_ kept: Bool, _ row: HistoryRow) {
        if row.kind == .answer {
            UUID(uuidString: row.ref).map { app.setKept(kept, runID: $0) }
        } else {
            app.setKept(kept, topicKey: row.ref)
        }
        list.setKept(kept, for: row)
        let retention = HistoryRetention.current()
        let older = retention.cutoff(now: Date()).map { row.at < $0 } ?? false
        keepNote = !kept && older
            ? String(localized: "No longer kept. It is older than \(retention.rawValue) days, so cleanup will remove it.", comment: "History note after un-keeping an old item; the placeholder is the Keep history limit in days")
            : nil
    }

    // MARK: Following rows

    private func watchedRow(_ watched: WatchedTopic) -> some View {
        Button { app.openWatched(watched) } label: {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    rowTitle(watched.title)
                    Text(watchedDetail(watched)).font(.caption).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                if watched.newReplies > 0 {
                    Text("\(watched.newReplies) new")
                        .font(DCType.caption)
                        .foregroundStyle(DCTheme.goldInk)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(DCTheme.goldWash, in: RoundedRectangle(cornerRadius: DCTheme.radiusSm, style: .continuous))
                        .accessibilityIdentifier("watchedNewReplies-\(watched.topicID)")
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("watchedTopicRow-\(watched.topicID)")
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button(role: .destructive) { app.unwatch(topicKey: watched.topicKey) } label: {
                Label("Unfollow discussion", systemImage: "eye.slash")
            }
        }
    }

    private func watchedDetail(_ watched: WatchedTopic) -> String {
        var parts: [String] = []
        parts.append(String(localized: "\(watched.knownPostCount) posts"))
        if let checked = watched.lastCheckedAt {
            let relative = checked.formatted(.relative(presentation: .named))
            parts.append(String(localized: "checked \(relative)", comment: "Watched topic detail; the placeholder is a relative time such as “5 minutes ago”"))
        } else {
            parts.append(String(localized: "not checked yet", comment: "Watched topic detail"))
        }
        return parts.joined(separator: " · ")
    }
}
