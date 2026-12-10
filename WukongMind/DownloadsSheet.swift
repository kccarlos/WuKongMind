import SwiftUI

/// The Downloads sheet (design-downloads.md, section 4.2): rows, empty state, swipe Delete, accessibility actions.
struct DownloadsSheet: View {
    @ObservedObject var browser: ForumBrowserModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var rows: [DownloadRow] = []
    @State private var loaded = false
    /// What a row opened, over the list.
    @State private var presented: DownloadPresentation?

    var body: some View {
        NavigationStack {
            Group { if rows.isEmpty, loaded { empty } else { list } }
            .navigationTitle(Text("Downloads", comment: "Downloads sheet title and page menu row"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.accessibilityIdentifier("downloadsDone")
                }
            }
        }
        .task(id: browser.downloadsRevision) {
            #if DEBUG
            await browser.prepareDownloadsForUITest()
            #endif
            rows = await browser.downloadRows()
            loaded = true
        }
        // Live bytes only while the list is up; they never touch the published state the browser observes.
        .onAppear { browser.onDownloadProgress = { rows.apply(progressOf: $0, received: $1, total: $2) } }
        .onDisappear { browser.onDownloadProgress = nil }
        .sheet(item: $presented) { presentation in
            DownloadPresentationView(presentation: presentation) { presented = nil }
        }
    }

    private var empty: some View {
        ContentUnavailableView {
            Label { Text("No downloads yet", comment: "Downloads sheet empty state title") } icon: { Image(systemName: "arrow.down.circle") }
        } description: {
            if UIDevice.current.userInterfaceIdiom == .pad {
                Text("Files you download from a page are saved on this iPad, in Files, under WukongMind > Downloads.", comment: "Downloads sheet empty state (iPad); WukongMind > Downloads is the folder path in the Files app")
            } else {
                Text("Files you download from a page are saved on this iPhone, in Files, under WukongMind > Downloads.", comment: "Downloads sheet empty state (iPhone); WukongMind > Downloads is the folder path in the Files app")
            }
        }
    }

    private var list: some View {
        List {
            if rows.contains(where: { $0.record.state == .finished }) {
                Button { Task { await browser.clearFinishedDownloads() } } label: {
                    Text("Clear list", comment: "Downloads sheet button that removes finished rows from the list but keeps the files")
                }
                .font(.footnote)
                .frame(maxWidth: .infinity, alignment: .trailing)
                .accessibilityIdentifier("downloadsClear")
            }
            ForEach(rows) { row in
                rowView(row)
                    .swipeActions(edge: .trailing) {
                        if row.actions.contains(.delete) { button(.delete, row).tint(DCTheme.danger) }
                    }
            }
        }
        .listStyle(.plain)
    }

    private func rowView(_ row: DownloadRow) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: row.glyph)
                .font(.system(size: 22))
                .foregroundStyle(row.status == .missing ? .tertiary : .secondary)
                .frame(width: 28)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: row.record.name)
                    .font(.body)
                    .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                    .truncationMode(.middle)
                Text(verbatim: row.caption)
                    .font(.footnote)
                    .foregroundStyle(row.isError ? DCTheme.danger : Color.secondary)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                if row.status == .downloading { ProgressView(value: row.fraction).progressViewStyle(.linear) }
            }
            Spacer(minLength: 0)
            if row.status == .downloading {
                Button { perform(.cancel, row) } label: { Image(systemName: "xmark").frame(minWidth: 44, minHeight: 44) }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text("Cancel download", comment: "Accessibility label of the button that stops a running download"))
            }
        }
        .contentShape(Rectangle())
        .contextMenu { ForEach(row.actions, id: \.self) { button($0, row) } }
        .onTapGesture { if row.canRetry { perform(.retry, row) } else if row.status == .done { perform(.open, row) } }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: row.accessibilityLabel))
        .accessibilityAddTraits(row.canRetry || row.status == .done ? .isButton : [])
        .accessibilityActions { ForEach(row.actions, id: \.self) { button($0, row) } }
        .accessibilityIdentifier("downloadRow")
    }

    @ViewBuilder
    private func button(_ action: DownloadRow.Action, _ row: DownloadRow) -> some View {
        switch action {
        case .open: Button { perform(action, row) } label: { Label("Open", systemImage: "arrow.up.forward.square") }
        case .share: Button { perform(action, row) } label: { Label("Share", systemImage: "square.and.arrow.up") }
        case .showInFiles: Button { perform(action, row) } label: { Label("Show in Files", systemImage: "folder") }
        case .cancel: Button(role: .destructive) { perform(action, row) } label: { Label { Text("Cancel download", comment: "Accessibility label of the button that stops a running download") } icon: { Image(systemName: "xmark") } }
        case .retry: Button { perform(action, row) } label: { Label("Try again", systemImage: "arrow.clockwise") }
        case .delete: Button(role: .destructive) { perform(action, row) } label: { Label("Delete", systemImage: "trash") }
        }
    }

    private func perform(_ action: DownloadRow.Action, _ row: DownloadRow) {
        let file = browser.downloadFolder.appendingPathComponent(row.record.name)
        switch action {
        case .open: presented = DownloadOpen.presentation(for: file)
        case .share: presented = .share(file)
        case .showInFiles: presented = .folder(browser.downloadFolder)
        case .cancel: browser.cancelDownload(id: row.id)
        case .retry: Task { await browser.retryDownload(row.record) }
        case .delete: Task { await browser.deleteDownload(row.record) }
        }
    }
}
