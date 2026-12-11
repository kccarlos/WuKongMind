import SwiftUI

/// What the Bookmarks sheet shows (docs/wukongmind/design-bookmarks.md section 4.2): one store call fills it when the
/// sheet opens; a delete removes the row first and puts it back in place if the file could not be written.
@MainActor
final class BookmarkListModel: ObservableObject {
    enum Phase: Equatable {
        /// Before the first read answers (a few milliseconds): the sheet shows its ground only.
        case loading
        case list
        /// The file exists but cannot be read; it is untouched.
        case unreadable
    }

    @Published private(set) var phase: Phase = .loading
    @Published private(set) var bookmarks: [Bookmark] = []
    /// The page key of the row whose delete failed; the row shows the error until the next delete.
    @Published private(set) var failedDelete: String?
    @Published private(set) var deleteAllFailed = false

    private let store: BookmarkStore

    init(store: BookmarkStore) {
        self.store = store
    }

    func load() async {
        if let list = await store.list() {
            bookmarks = list
            phase = .list
        } else {
            phase = .unreadable
        }
    }

    func delete(_ key: String) async {
        guard let index = bookmarks.firstIndex(where: { $0.id == key }) else { return }
        let row = bookmarks.remove(at: index)
        failedDelete = nil
        if await !store.remove(url: key) {
            bookmarks.insert(row, at: min(index, bookmarks.count))
            failedDelete = key
        }
    }

    func deleteAll() async {
        deleteAllFailed = false
        if await store.removeAll() {
            bookmarks = []
            failedDelete = nil
        } else {
            deleteAllFailed = true
        }
    }
}

/// The Bookmarks sheet: History's header (title, count, gold Done), newest first, swipe to Delete, Delete All at the end.
struct BookmarksView: View {
    let app: AppModel
    @StateObject private var model: BookmarkListModel
    @State private var confirmsDeleteAll = false
    @AccessibilityFocusState private var focusedRow: String?
    @AccessibilityFocusState private var emptyFocused: Bool
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    init(app: AppModel) {
        self.app = app
        _model = StateObject(wrappedValue: BookmarkListModel(store: app.bookmarkStore()))
    }

    private var stacked: Bool { dynamicTypeSize.isAccessibilitySize }

    var body: some View {
        NavigationStack {
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(DCTheme.pageBackground)
                .navigationTitle("Bookmarks")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }
                            .fontWeight(.semibold)
                            .keyboardShortcut(.cancelAction)
                    }
                }
        }
        .presentationDetents(stacked ? [.large] : [.medium, .large])
        .task { await model.load() }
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
        case .list where model.bookmarks.isEmpty:
            ContentUnavailableView(
                "No bookmarks yet",
                systemImage: "bookmark",
                description: Text("Open a page, then choose Add Bookmark in the page menu.")
            )
            .accessibilityFocused($emptyFocused)
        case .list:
            list
        }
    }

    private var list: some View {
        List {
            Section {
                ForEach(model.bookmarks) { bookmark in
                    VStack(alignment: .leading, spacing: 4) {
                        row(bookmark)
                        if model.failedDelete == bookmark.id {
                            Text("Couldn't delete the bookmark.")
                                .font(.footnote)
                                .foregroundStyle(DCTheme.danger)
                        }
                    }
                }
            } header: {
                Text("\(model.bookmarks.count) bookmarks")
                    .accessibilityAddTraits(.isHeader)
            }
            Section {
                Button("Delete All Bookmarks", role: .destructive) { confirmsDeleteAll = true }
                    .accessibilityIdentifier("bookmarksDeleteAll")
            } footer: {
                if model.deleteAllFailed { Text("Couldn't delete all bookmarks.").foregroundStyle(DCTheme.danger) }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .accessibilityIdentifier("bookmarksList")
        .confirmationDialog(
            "Delete all \(model.bookmarks.count) bookmarks?",
            isPresented: $confirmsDeleteAll,
            titleVisibility: .visible
        ) {
            Button("Delete All Bookmarks", role: .destructive) {
                Task {
                    await model.deleteAll()
                    await app.homeBookmarks.refresh()
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This can't be undone.")
        }
    }

    /// Section 6: after a delete, VoiceOver focus moves to the next row, else the one before, else the empty message.
    private func delete(_ bookmark: Bookmark) {
        let rows = model.bookmarks
        let index = rows.firstIndex(of: bookmark) ?? 0
        let next = rows.indices.contains(index + 1) ? rows[index + 1].id : (index > 0 ? rows[index - 1].id : nil)
        Task {
            await model.delete(bookmark.id)
            await app.homeBookmarks.refresh()
            if model.failedDelete != nil { focusedRow = bookmark.id } else if let next { focusedRow = next } else { emptyFocused = true }
        }
    }

    private func row(_ bookmark: Bookmark) -> some View {
        let name = bookmark.title.isEmpty ? bookmark.host : bookmark.title
        let layout = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 12))
        return Button { app.openBookmark(bookmark) } label: {
            layout {
                ForumIcon(siteURL: "https://\(bookmark.host)", name: bookmark.host, iconURL: nil, size: 24)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: name)
                        .font(.body)
                        .foregroundStyle(.primary)
                        .lineLimit(stacked ? 3 : 2)
                    Text(verbatim: bookmark.host)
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
        .accessibilityValue(Text(verbatim: bookmark.host))
        .accessibilityAddTraits(.isButton)
        .accessibilityAction(named: Text("Delete")) { delete(bookmark) }
        .accessibilityIdentifier("bookmarkRow-\(bookmark.id)")
        .accessibilityFocused($focusedRow, equals: bookmark.id)
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            Button { delete(bookmark) } label: { Text("Delete") }
                .tint(DCTheme.danger)
        }
    }
}
