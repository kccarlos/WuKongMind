import CoreTransferable
import SwiftUI
import UniformTypeIdentifiers

extension BookmarkTree {
    /// The bookmarks as the HTML file that every browser imports ("NETSCAPE-Bookmark-file-1"), in the order of the list:
    /// at each level the folders, then the bookmarks.
    func html() -> String {
        var lines = [
            "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
            "<META HTTP-EQUIV=\"Content-Type\" CONTENT=\"text/html; charset=UTF-8\">",
            "<TITLE>Bookmarks</TITLE>", "<H1>Bookmarks</H1>", "<DL><p>"
        ]
        func write(_ folder: String, indent: String) {
            for inner in folders(in: folder) {
                lines += ["\(indent)<DT><H3>\(Self.escaped(inner.name))</H3>", "\(indent)<DL><p>"]
                write(inner.id, indent: indent + "    ")
                lines.append("\(indent)</DL><p>")
            }
            for page in bookmarks(in: folder) {
                let date = Int(max(0, page.addedAt.timeIntervalSince1970))
                lines.append("\(indent)<DT><A HREF=\"\(Self.escaped(page.url))\" ADD_DATE=\"\(date)\">\(Self.escaped(page.title))</A>")
            }
        }
        write(BookmarkFolder.top, indent: "    ")
        return (lines + ["</DL><p>", ""]).joined(separator: "\n")
    }

    private static func escaped(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .split(whereSeparator: \.isNewline).joined(separator: " ")
    }
}

/// The export for the share sheet: made only when the person has chosen where it goes.
struct BookmarkExport: Transferable {
    struct Unreadable: Error {}

    let store: BookmarkStore

    func data() async throws -> Data {
        guard let tree = await store.tree() else { throw Unreadable() }
        return Data(tree.html().utf8)
    }

    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .html) { export in try await export.data() }
            .suggestedFileName("WukongMind Bookmarks.html")
    }
}

/// Settings › Data & privacy › Export Bookmarks: the share sheet with the file; off while there is nothing to export.
struct BookmarkExportRow: View {
    let app: AppModel
    @State private var hasBookmarks = false

    var body: some View {
        ShareLink(item: BookmarkExport(store: app.bookmarkStore()), preview: SharePreview(Text("Bookmarks"))) {
            Text("Export Bookmarks", comment: "Settings row: shares the bookmarks as an HTML file")
        }
        .disabled(!hasBookmarks)
        .accessibilityIdentifier("exportBookmarksRow")
        .task { hasBookmarks = await app.bookmarkStore().list()?.isEmpty == false }
    }
}
