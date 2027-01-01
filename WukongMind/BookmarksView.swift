import SwiftUI

/// What the Bookmarks sheet shows (docs/wukongmind/design-bookmarks.md section 4.2): one store call fills it when the
/// sheet opens; a delete or a move shows at once and is taken back if the file could not be written.
@MainActor
final class BookmarkListModel: ObservableObject {
    enum Phase: Equatable {
        /// Before the first read answers (a few milliseconds): the sheet shows its ground only.
        case loading
        case list
        /// A file exists but cannot be read; it is untouched.
        case unreadable
    }

    @Published private(set) var phase: Phase = .loading
    @Published private(set) var tree = BookmarkTree.empty { didSet { revision &+= 1 } }
    /// Counts new trees, so nothing has to compare two.
    private(set) var revision = 0
    /// The page key of the row whose delete failed; the row shows the error until the next delete.
    @Published private(set) var failedDelete: String?
    @Published private(set) var deleteAllFailed = false
    /// A folder delete or a new order could not be written.
    @Published var changeFailed = false

    /// Shown before the store answers: rows on their way out, and new orders by folder.
    @Published private var leaving: Set<String> = []
    @Published private var movedPages: [String: [Bookmark]] = [:]
    @Published private var movedFolders: [String: [BookmarkFolder]] = [:]

    let store: BookmarkStore
    private let onChange: () async -> Void

    /// `onChange` runs after each change that was saved.
    init(store: BookmarkStore, onChange: @escaping () async -> Void = {}) {
        self.store = store
        self.onChange = onChange
    }

    /// Every bookmark, newest first.
    var bookmarks: [Bookmark] { staying(tree.bookmarks) }
    var isEmpty: Bool { tree.folders.isEmpty && bookmarks.isEmpty }

    func bookmarks(in folder: String) -> [Bookmark] { staying(movedPages[folder] ?? tree.bookmarks(in: folder)) }
    func folders(in folder: String) -> [BookmarkFolder] { movedFolders[folder] ?? tree.folders(in: folder) }
    func staying(_ rows: [Bookmark]) -> [Bookmark] { leaving.isEmpty ? rows : rows.filter { !leaving.contains($0.id) } }

    func load() async {
        if let tree = await store.tree() {
            self.tree = tree
            phase = .list
        } else {
            phase = .unreadable
        }
    }

    private func changed() async {
        if let tree = await store.tree() { self.tree = tree }
        await onChange()
    }

    func delete(_ key: String) async {
        guard tree.bookmarks.contains(where: { $0.id == key }), leaving.insert(key).inserted else { return }
        failedDelete = nil
        if await store.remove(url: key) { await changed() } else { failedDelete = key }
        leaving.remove(key)
    }

    func deleteAll() async {
        deleteAllFailed = false
        if await store.removeAll() {
            failedDelete = nil
            await changed()
        } else {
            deleteAllFailed = true
        }
    }

    func delete(_ folder: BookmarkFolder) async {
        if await store.removeFolder(folder.id) { await changed() } else { changeFailed = true }
    }

    func edit(_ bookmark: Bookmark, address: String, title: String, folder: String) async -> BookmarkEditResult {
        await finish(store.edit(url: bookmark.url, address: address, title: title, folder: folder))
    }

    func edit(_ folder: BookmarkFolder, name: String, parent: String) async -> BookmarkEditResult {
        await finish(store.editFolder(folder.id, name: name, parent: parent))
    }

    func addFolder(name: String, in parent: String) async -> BookmarkEditResult {
        await finish(store.addFolder(name: name, in: parent))
    }

    private func finish(_ result: BookmarkEditResult) async -> BookmarkEditResult {
        if result == .saved { await changed() }
        return result
    }

    func moveBookmarks(in folder: String, from source: IndexSet, to target: Int) async {
        var rows = bookmarks(in: folder)
        rows.move(fromOffsets: source, toOffset: target)
        movedPages[folder] = rows
        if await store.order(pages: rows.map(\.url), in: folder) { await changed() } else { changeFailed = true }
        if movedPages[folder] == rows { movedPages[folder] = nil }
    }

    func moveFolders(in parent: String, from source: IndexSet, to target: Int) async {
        var rows = folders(in: parent)
        rows.move(fromOffsets: source, toOffset: target)
        movedFolders[parent] = rows
        if await store.order(folders: rows.map(\.id), in: parent) { await changed() } else { changeFailed = true }
        if movedFolders[parent] == rows { movedFolders[parent] = nil }
    }
}

/// The Bookmarks sheet: the top level, and a page for each opened folder.
struct BookmarksView: View {
    let app: AppModel
    @StateObject private var model: BookmarkListModel
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    init(app: AppModel) {
        self.app = app
        _model = StateObject(wrappedValue: BookmarkListModel(store: app.bookmarkStore(), onChange: { await app.homeBookmarks.refresh() }))
    }

    var body: some View {
        NavigationStack {
            BookmarkFolderPage(app: app, model: model, folder: BookmarkFolder.top)
                .navigationDestination(for: String.self) { BookmarkFolderPage(app: app, model: model, folder: $0) }
        }
        .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        .task { await model.load() }
        .alert(Text("Couldn't save the change."), isPresented: $model.changeFailed) {}
    }
}

/// One folder: its folders, then its bookmarks. The top level also searches everything and has Delete All.
private struct BookmarkFolderPage: View {
    let app: AppModel
    @ObservedObject var model: BookmarkListModel
    let folder: String

    @State private var editMode = EditMode.inactive
    @State private var editing: BookmarkEditing?
    @State private var deletingFolder: BookmarkFolder?
    @State private var confirmsDeleteAll = false
    @State private var query = ""
    /// What the last search found; nil while nothing is searched.
    @State private var found: (folders: [BookmarkFolder], bookmarks: [Bookmark])?
    @AccessibilityFocusState private var focusedRow: String?
    @AccessibilityFocusState private var emptyFocused: Bool
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var isTop: Bool { folder == BookmarkFolder.top }
    private var stacked: Bool { dynamicTypeSize.isAccessibilitySize }
    private var isReordering: Bool { editMode.isEditing }
    private var isEmpty: Bool { model.folders(in: folder).isEmpty && model.bookmarks(in: folder).isEmpty }

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(DCTheme.pageBackground)
            .navigationTitle(isTop ? Text("Bookmarks") : Text(verbatim: model.tree.folder(folder)?.name ?? ""))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { if isReordering { withDCAnimation { editMode = .inactive } } else { app.router.item = nil } }
                        .fontWeight(.semibold)
                        .keyboardShortcut(.cancelAction)
                }
                if model.phase == .list {
                    ToolbarItemGroup(placement: .bottomBar) {
                        Button { editing = .newFolder(parent: folder) } label: {
                            Label { Text("New Folder") } icon: { Image(systemName: "folder.badge.plus") }
                        }
                        .accessibilityIdentifier("bookmarksNewFolder")
                        Spacer()
                        if !isEmpty, !isReordering {
                            Button { withDCAnimation { editMode = .active } } label: {
                                Text("Edit", comment: "Bookmarks: button that lets the person reorder the list and tap a row to change it")
                            }
                            .accessibilityIdentifier("bookmarksEdit")
                        }
                    }
                }
            }
            .sheet(item: $editing) { BookmarkEditor(editing: $0, model: model) }
            .alert(
                deletingFolder.map { Text("Delete “\($0.name)”?", comment: "Question before a bookmark folder is deleted; the placeholder is its name") } ?? Text(verbatim: ""),
                isPresented: Binding(get: { deletingFolder != nil }, set: { if !$0 { deletingFolder = nil } }),
                presenting: deletingFolder
            ) { folder in
                Button(role: .destructive) { Task { await model.delete(folder) } } label: {
                    Text("Delete Folder", comment: "Button that deletes a bookmark folder with its content")
                }
                Button("Cancel", role: .cancel) {}
            } message: { folder in
                Text("The folder and the \(model.tree.count(in: folder.id)) bookmarks in it are deleted. This can't be undone.", comment: "Message before a bookmark folder is deleted; the placeholder is a count")
            }
    }

    @ViewBuilder
    private var content: some View {
        switch model.phase {
        case .loading:
            Color.clear
        case .unreadable:
            ContentUnavailableView {
                Label("Couldn't open your bookmarks.", systemImage: "exclamationmark.triangle")
            } actions: {
                Button("Try again") { Task { await model.load() } }
            }
        case .list where isTop && model.isEmpty:
            ContentUnavailableView(
                "No bookmarks yet",
                systemImage: "bookmark",
                description: Text("Open a page, then choose Add Bookmark in the page menu.")
            )
            .accessibilityFocused($emptyFocused)
        case .list where isEmpty && !isTop:
            ContentUnavailableView {
                Label { Text("This folder is empty", comment: "Bookmarks: an opened folder without content") } icon: { Image(systemName: "folder") }
            }
            .accessibilityFocused($emptyFocused)
        case .list where isTop:
            list
                .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: Text("Search bookmarks", comment: "Prompt of the search field in the Bookmarks list"))
                .task(id: query) { await search() }
                .onChange(of: model.revision) { Task { await search() } }
        case .list:
            list
        }
    }

    private func search() async {
        guard !query.trimmingCharacters(in: .whitespaces).isEmpty else {
            found = nil
            return
        }
        let asked = query
        let result = await model.store.search(asked)
        if asked == query { found = result }
    }

    private var list: some View {
        List {
            if let found {
                rows(folders: found.folders, bookmarks: model.staying(found.bookmarks), showsFolder: true)
            } else {
                rows(folders: model.folders(in: folder), bookmarks: model.bookmarks(in: folder), showsFolder: false)
                if isTop, !isReordering { deleteAllSection }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .environment(\.editMode, $editMode)
        .overlay {
            if let found, found.folders.isEmpty, found.bookmarks.isEmpty { ContentUnavailableView.search(text: query) }
        }
        .accessibilityIdentifier("bookmarksList")
    }

    @ViewBuilder
    private func rows(folders: [BookmarkFolder], bookmarks: [Bookmark], showsFolder: Bool) -> some View {
        if !folders.isEmpty {
            Section {
                ForEach(folders) { folderRow($0) }
                    .onMove { source, target in Task { await model.moveFolders(in: folder, from: source, to: target) } }
                    .moveDisabled(!isReordering || showsFolder)
            }
        }
        if !bookmarks.isEmpty {
            Section {
                ForEach(bookmarks) { bookmark in
                    VStack(alignment: .leading, spacing: 4) {
                        row(bookmark, in: bookmarks, showsFolder: showsFolder)
                        if model.failedDelete == bookmark.id {
                            Text("Couldn't delete the bookmark.")
                                .font(.footnote)
                                .foregroundStyle(DCTheme.danger)
                        }
                    }
                }
                .onMove { source, target in Task { await model.moveBookmarks(in: folder, from: source, to: target) } }
                .moveDisabled(!isReordering || showsFolder)
            } header: {
                Text("\(bookmarks.count) bookmarks")
                    .accessibilityAddTraits(.isHeader)
            }
        }
    }

    private var deleteAllSection: some View {
        Section {
            Button("Delete All Bookmarks", role: .destructive) { confirmsDeleteAll = true }
                .accessibilityIdentifier("bookmarksDeleteAll")
                .confirmationDialog(
                    "Delete all \(model.tree.bookmarks.count) bookmarks?",
                    isPresented: $confirmsDeleteAll,
                    titleVisibility: .visible
                ) {
                    Button("Delete All Bookmarks", role: .destructive) { Task { await model.deleteAll() } }
                    Button("Cancel", role: .cancel) {}
                } message: {
                    if model.tree.folders.isEmpty {
                        Text("This can't be undone.")
                    } else {
                        Text("Your folders are deleted too. This can't be undone.", comment: "Message before all bookmarks are deleted, when there are folders")
                    }
                }
        } footer: {
            if model.deleteAllFailed { Text("Couldn't delete all bookmarks.").foregroundStyle(DCTheme.danger) }
        }
    }

    /// Section 6: after a delete, VoiceOver focus moves to the next row, else the one before, else the empty message.
    private func delete(_ bookmark: Bookmark, in rows: [Bookmark]) {
        let index = rows.firstIndex(of: bookmark) ?? 0
        let next = rows.indices.contains(index + 1) ? rows[index + 1].id : (index > 0 ? rows[index - 1].id : nil)
        Task {
            await model.delete(bookmark.id)
            if model.failedDelete != nil { focusedRow = bookmark.id } else if let next { focusedRow = next } else { emptyFocused = true }
        }
    }

    /// An empty folder goes at once; one with content asks.
    private func delete(_ folder: BookmarkFolder) {
        if model.tree.count(in: folder.id) == 0, model.tree.folders(in: folder.id).isEmpty {
            Task { await model.delete(folder) }
        } else {
            deletingFolder = folder
        }
    }

    // MARK: Rows

    @ViewBuilder
    private func folderRow(_ folder: BookmarkFolder) -> some View {
        Group {
            if isReordering {
                Button { editing = .folder(folder) } label: { folderLabel(folder).contentShape(Rectangle()) }
                    .buttonStyle(.plain)
            } else {
                NavigationLink(value: folder.id) { folderLabel(folder) }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: folder.name))
        .accessibilityValue(Text("Folder, \(model.tree.count(in: folder.id)) bookmarks", comment: "VoiceOver value of a bookmark folder; the placeholder is a count"))
        .accessibilityAddTraits(.isButton)
        .accessibilityAction(named: Text("Delete")) { delete(folder) }
        .accessibilityAction(named: Text("Edit")) { editing = .folder(folder) }
        .accessibilityIdentifier("bookmarkFolder-\(folder.name)")
        .contextMenu {
            Button { editing = .folder(folder) } label: { Label { Text("Edit") } icon: { Image(systemName: "pencil") } }
                .accessibilityIdentifier("bookmarkMenuEdit")
            Button(role: .destructive) { delete(folder) } label: { Label("Delete", systemImage: "trash") }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button { delete(folder) } label: { Text("Delete") }
                .tint(DCTheme.danger)
        }
    }

    private func folderLabel(_ folder: BookmarkFolder) -> some View {
        let layout = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 12))
        return layout {
            Image(systemName: "folder")
                .foregroundStyle(DCTheme.ink)
                .frame(minWidth: 24)
            Text(verbatim: folder.name)
                .foregroundStyle(.primary)
                .lineLimit(stacked ? 3 : 2)
                .frame(maxWidth: .infinity, alignment: .leading)
            Text(verbatim: model.tree.count(in: folder.id).formatted())
                .foregroundStyle(.secondary)
        }
    }

    private func row(_ bookmark: Bookmark, in rows: [Bookmark], showsFolder: Bool) -> some View {
        let name = bookmark.title.isEmpty ? bookmark.host : bookmark.title
        let place = showsFolder ? model.tree.folder(model.tree.folder(ofPage: bookmark.url))?.name : nil
        let detail = [bookmark.host, place].compactMap { $0 }.joined(separator: " · ")
        let layout = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 12))
        return Button { if isReordering { editing = .bookmark(bookmark) } else { app.openBookmark(bookmark) } } label: {
            layout {
                ForumIcon(siteURL: "https://\(bookmark.host)", name: bookmark.host, iconURL: nil, size: 24)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: name)
                        .font(.body)
                        .foregroundStyle(.primary)
                        .lineLimit(stacked ? 3 : 2)
                    Text(verbatim: detail)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(stacked ? 2 : 1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: name))
        .accessibilityValue(Text(verbatim: detail))
        .accessibilityAddTraits(.isButton)
        .accessibilityAction(named: Text("Delete")) { delete(bookmark, in: rows) }
        .accessibilityAction(named: Text("Edit")) { editing = .bookmark(bookmark) }
        .accessibilityIdentifier("bookmarkRow-\(bookmark.id)")
        .accessibilityFocused($focusedRow, equals: bookmark.id)
        .contextMenu {
            Button {
                app.router.item = nil
                app.tabs.openTab(url: URL(string: bookmark.url))
            } label: {
                Label("Open in New Tab", systemImage: "plus.square.on.square")
            }
            .disabled(!app.tabs.canOpenTab)
            Button { editing = .bookmark(bookmark) } label: { Label { Text("Edit") } icon: { Image(systemName: "pencil") } }
                .accessibilityIdentifier("bookmarkMenuEdit")
            Button(role: .destructive) { delete(bookmark, in: rows) } label: { Label("Delete", systemImage: "trash") }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            Button { delete(bookmark, in: rows) } label: { Text("Delete") }
                .tint(DCTheme.danger)
        }
    }
}
