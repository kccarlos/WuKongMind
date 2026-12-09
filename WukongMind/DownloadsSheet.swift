import SwiftUI

/// The Downloads sheet (design-downloads.md, section 4.2): rows, empty state, swipe Delete, long-press actions.
struct DownloadsSheet: View {
    @ObservedObject var browser: ForumBrowserModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var rows: [DownloadRow] = []
    @State private var loaded = false
    @State private var shared: SharedFile?

    private struct SharedFile: Identifiable {
        let url: URL
        var id: URL { url }
    }

    var body: some View {
        NavigationStack {
            Group {
                if rows.isEmpty, loaded { empty } else { list }
            }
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
            if AssistantDebug.has("-dc-seed-downloads") { await browser.seedDownloads() }
            #endif
            rows = await browser.downloadRows()
            loaded = true
        }
        .sheet(item: $shared) { PageShareSheet(items: [$0.url]).presentationDetents([.medium, .large]) }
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
        .accessibilityIdentifier("downloadsEmpty")
    }

    private var list: some View {
        List {
            if rows.contains(where: { $0.record.state == .finished }) {
                Button { Task { await browser.clearFinishedDownloads() } } label: {
                    Text("Clear list", comment: "Downloads sheet button that removes finished rows from the list but keeps the files")
                }
                .font(.footnote)
                .accessibilityIdentifier("downloadsClear")
            }
            ForEach(rows) { row in
                rowView(row)
                    .swipeActions(edge: .trailing) {
                        if row.actions.contains(.delete) { button(.delete, row).tint(.red) }
                    }
                    .contextMenu { actionButtons(row) }
            }
        }
        .listStyle(.plain)
        .accessibilityIdentifier("downloadsList")
    }

    private func rowView(_ row: DownloadRow) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: row.glyph)
                .font(.title2)
                .foregroundStyle(row.status == .missing ? .tertiary : .secondary)
                .frame(width: 28)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: row.record.name)
                    .font(.body)
                    .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                    .truncationMode(.middle)
                if row.status == .downloading {
                    if let fraction = row.fraction { ProgressView(value: fraction) } else { ProgressView().progressViewStyle(.linear) }
                }
                Text(verbatim: row.caption)
                    .font(.footnote)
                    .foregroundStyle(row.isError ? Color.red : Color.secondary)
                    .lineLimit(typeSize.isAccessibilitySize ? 3 : 2)
            }
            Spacer(minLength: 0)
            if row.status == .downloading, !typeSize.isAccessibilitySize {
                Button { perform(.cancel, row) } label: { Image(systemName: "xmark").frame(minWidth: 44, minHeight: 44) }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text("Cancel download", comment: "Accessibility label of the button that stops a running download"))
            }
        }
        .contentShape(Rectangle())
        .onTapGesture { if row.canRetry { perform(.retry, row) } }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: row.accessibilityLabel))
        .accessibilityAddTraits(row.canRetry ? .isButton : [])
        .accessibilityActions { actionButtons(row) }
        .accessibilityIdentifier("downloadRow")
    }

    @ViewBuilder
    private func actionButtons(_ row: DownloadRow) -> some View {
        ForEach(row.actions, id: \.self) { button($0, row) }
    }

    @ViewBuilder
    private func button(_ action: DownloadRow.Action, _ row: DownloadRow) -> some View {
        switch action {
        case .cancel: Button(role: .destructive) { perform(action, row) } label: { Label { Text("Cancel download", comment: "Accessibility label of the button that stops a running download") } icon: { Image(systemName: "xmark") } }
        case .retry: Button { perform(action, row) } label: { Label("Try again", systemImage: "arrow.clockwise") }
        case .share: Button { perform(action, row) } label: { Label("Share", systemImage: "square.and.arrow.up") }
        case .delete: Button(role: .destructive) { perform(action, row) } label: { Label("Delete", systemImage: "trash") }
        }
    }

    private func perform(_ action: DownloadRow.Action, _ row: DownloadRow) {
        switch action {
        case .cancel: browser.cancelDownload(id: row.id)
        case .retry: Task { await browser.retryDownload(row.record) }
        case .share: shared = SharedFile(url: browser.downloadFolder.appendingPathComponent(row.record.name))
        case .delete: Task { await browser.deleteDownload(row.record) }
        }
    }
}

extension DownloadRow.Action: Hashable {}
