import SwiftUI
import UniformTypeIdentifiers

/// Settings › Data & privacy › Import Bookmarks: how to get the file, a count of what it would add, then the import.
struct BookmarkImportPage: View {
    private enum Phase {
        case start
        case reading
        case preview(BookmarkImportFile.Picked, BookmarkImportCounts)
        case done(BookmarkImportCounts, isZip: Bool)
    }

    let app: AppModel
    @State private var phase = Phase.start
    @State private var picksFile = false
    @State private var problem: Text?

    var body: some View {
        Form {
            switch phase {
            case .start, .reading: start
            case .preview(let picked, let counts): preview(picked, counts)
            case .done(let counts, let isZip): done(counts, isZip: isZip)
            }
        }
        .dcGroupedBackground()
        .navigationTitle(Text("Import Bookmarks", comment: "Settings row and page: bookmarks from another browser"))
        .navigationBarTitleDisplayMode(.inline)
        .fileImporter(isPresented: $picksFile, allowedContentTypes: [.zip, .html]) { result in
            switch result {
            case .success(let url): read(url)
            case .failure: problem = Text("The file could not be read.", comment: "Import Bookmarks: error")
            }
        }
    }

    // MARK: Steps

    @ViewBuilder
    private var start: some View {
        Section {
            step(1, Text("Open the Settings app, then Apps > Safari > Export.", comment: "Import Bookmarks, step 1 for Safari; use the names of iOS's own Settings app"))
            step(2, Text("If you are asked what to export, bookmarks are enough.", comment: "Import Bookmarks, step 2 for Safari"))
            step(3, Text("Save the ZIP file, come back and choose it here.", comment: "Import Bookmarks, step 3 for Safari"))
        } header: {
            Text("From Safari", comment: "Import Bookmarks: section title")
        }
        Section {
            step(1, Text("On a computer, open the bookmark manager and export your bookmarks. You get an HTML file.", comment: "Import Bookmarks, step 1 for Chrome, Edge and Firefox"))
            step(2, Text("Bring the file to this device, for example with iCloud Drive or AirDrop, and choose it here.", comment: "Import Bookmarks, step 2 for Chrome, Edge and Firefox"))
        } header: {
            Text("From Chrome, Edge or Firefox", comment: "Import Bookmarks: section title")
        }
        Section {
            Button(action: choose) {
                HStack {
                    Text("Choose File…", comment: "Import Bookmarks: button that opens the system's file picker")
                    Spacer(minLength: 8)
                    if case .reading = phase { ProgressView() }
                }
                .contentShape(Rectangle())
            }
            .disabled({ if case .reading = phase { true } else { false } }())
            .accessibilityIdentifier("bookmarkImportChoose")
        } footer: {
            VStack(alignment: .leading, spacing: 8) {
                if let problem { problem.foregroundStyle(DCTheme.danger).accessibilityIdentifier("bookmarkImportProblem") }
                Text("WukongMind reads only the bookmarks, on this device. Safari's ZIP can also hold your passwords and payment cards: WukongMind does not open those files. Delete the ZIP after the import.", comment: "Import Bookmarks: footer")
            }
        }
    }

    private func step(_ number: Int, _ text: Text) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(verbatim: number.formatted()).foregroundStyle(.secondary).monospacedDigit()
            text
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private func preview(_ picked: BookmarkImportFile.Picked, _ counts: BookmarkImportCounts) -> some View {
        Section {
            countRow(Text("New bookmarks", comment: "Import Bookmarks: row with a count"), counts.added, id: "added")
            countRow(Text("New folders", comment: "Import Bookmarks: row with a count"), counts.folders, id: "folders")
            leftRows(counts)
        } header: {
            Text("In this file", comment: "Import Bookmarks: title above the counts, before the import")
        } footer: {
            if counts.added == 0 { Text("There is nothing new to import.", comment: "Import Bookmarks") }
        }
        Section {
            if counts.added > 0 {
                Button { importNow(picked) } label: {
                    Text("Import \(counts.added) Bookmarks", comment: "Import Bookmarks: button; the placeholder is a count").fontWeight(.semibold)
                }
                .accessibilityIdentifier("bookmarkImportConfirm")
            }
            Button("Cancel", role: .cancel) { phase = .start }
        } footer: {
            if let problem { problem.foregroundStyle(DCTheme.danger) }
        }
        if picked.isZip, counts.added == 0 { zipWarning }
    }

    @ViewBuilder
    private func done(_ counts: BookmarkImportCounts, isZip: Bool) -> some View {
        Section {
            Label {
                Text("Imported \(counts.added) bookmarks.", comment: "Import Bookmarks: the result; the placeholder is a count")
            } icon: {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(DCTheme.goldInk)
            }
            .accessibilityIdentifier("bookmarkImportDone")
            leftRows(counts)
        }
        if isZip { zipWarning }
        Section {
            Button { app.openBookmarks() } label: { Text("Show Bookmarks", comment: "Import Bookmarks: button after the import") }
                .accessibilityIdentifier("bookmarkImportShow")
        }
    }

    private var zipWarning: some View {
        Section {
            Label {
                Text("Now delete the ZIP file in the Files app, also under Recently Deleted. Anyone who opens it can read the passwords in it.", comment: "Import Bookmarks: shown after a Safari ZIP was read; Recently Deleted is a place in the Files app")
            } icon: {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(DCTheme.danger)
            }
            .accessibilityIdentifier("bookmarkImportZipWarning")
        }
    }

    /// What is not imported, and why; rows only for what there is.
    @ViewBuilder
    private func leftRows(_ counts: BookmarkImportCounts) -> some View {
        if counts.known > 0 {
            countRow(Text("Skipped: already saved", comment: "Import Bookmarks: row with a count"), counts.known, id: "known")
        }
        if counts.notPages > 0 {
            countRow(Text("Skipped: not a web page", comment: "Import Bookmarks: row with a count"), counts.notPages, id: "notPages")
        }
        if counts.leftOut > 0 {
            countRow(Text("Left out: more than \(BookmarkStore.capacity) bookmarks", comment: "Import Bookmarks: row with a count; the placeholder is the most bookmarks the app keeps"), counts.leftOut, id: "leftOut")
        }
    }

    private func countRow(_ title: Text, _ count: Int, id: String) -> some View {
        LabeledContent { Text(verbatim: count.formatted()) } label: { title }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("bookmarkImport-\(id)")
    }

    // MARK: Actions

    private func choose() {
        problem = nil
        #if DEBUG
        // `-dc-import-bookmarks <path>`: UI tests cannot drive the system's file picker.
        if let path = OnboardingDebug.value(after: "-dc-import-bookmarks") { return read(URL(fileURLWithPath: path)) }
        #endif
        picksFile = true
    }

    private func read(_ url: URL) {
        phase = .reading
        Task {
            do {
                let picked = try await Task.detached { try BookmarkImportFile.read(url) }.value
                if let counts = await app.bookmarkStore().importCounts(picked.content) {
                    phase = .preview(picked, counts)
                } else {
                    fail(Text("Couldn't open your bookmarks."))
                }
            } catch {
                switch error as? BookmarkImportFile.Failure {
                case .noBookmarks: fail(Text("There are no bookmarks in this file.", comment: "Import Bookmarks: error"))
                case .tooLarge: fail(Text("The file is too large.", comment: "Import Bookmarks: error"))
                default: fail(Text("The file could not be read.", comment: "Import Bookmarks: error"))
                }
            }
        }
    }

    private func fail(_ text: Text) {
        problem = text
        phase = .start
    }

    private func importNow(_ picked: BookmarkImportFile.Picked) {
        problem = nil
        Task {
            if let counts = await app.bookmarkStore().importBookmarks(picked.content) {
                await app.homeBookmarks.refresh()
                phase = .done(counts, isZip: picked.isZip)
            } else {
                problem = Text("Couldn't save the change.")
            }
        }
    }
}
