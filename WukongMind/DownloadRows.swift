import Foundation
import UIKit
import UniformTypeIdentifiers

/// One row of the Downloads sheet: what the person sees and can do (design-downloads.md, sections 4.2 and 9).
struct DownloadRow: Identifiable, Equatable {
    enum Status: Equatable { case downloading, done, failed, stopped, missing, noSpace }
    enum Action: Equatable { case cancel, retry, share, delete }

    let record: DownloadRecord
    let status: Status
    /// Bytes so far and expected, for a running download (zero when unknown).
    var received: Int64 = 0
    var total: Int64 = 0

    var id: UUID { record.id }

    init(record: DownloadRecord, fileExists: Bool = true, received: Int64 = 0, total: Int64 = 0) {
        self.record = record
        self.received = received
        self.total = total
        switch record.state {
        case .downloading: status = .downloading
        case .finished: status = fileExists ? .done : .missing
        case .failed: status = record.outOfSpace == true ? .noSpace : .failed
        case .stopped: status = .stopped
        }
    }

    /// Nil while downloading means an indeterminate bar.
    var fraction: Double? { total > 0 ? min(1, Double(received) / Double(total)) : nil }
    var isError: Bool { [.failed, .stopped, .noSpace].contains(status) }
    var canRetry: Bool { isError && record.sourceURL != nil }

    /// What the row's long-press menu and accessibility actions offer. Open and Show in Files join in DL4.
    var actions: [Action] {
        switch status {
        case .downloading: [.cancel]
        case .done: [.share, .delete]
        case .failed, .stopped, .noSpace: (canRetry ? [.retry] : []) + [.delete]
        case .missing: [.delete]
        }
    }

    /// From the file's type: a picture, an archive or a plain document.
    var glyph: String {
        guard let type = UTType(filenameExtension: (record.name as NSString).pathExtension) else { return "doc" }
        if type.conforms(to: .image) { return "photo" }
        return type.conforms(to: .archive) ? "doc.zipper" : "doc"
    }

    var caption: String {
        switch status {
        case .downloading:
            guard total > 0 else { return String(localized: "\(Self.bytes(received)) so far", comment: "Downloads row caption while a download of unknown size runs; the placeholder is the size so far, e.g. 1.1 MB") }
            var soFar = Self.bytes(received)
            let unit = Self.bytes(total).split(separator: " ").last.map(String.init) ?? ""
            if soFar.hasSuffix(" " + unit) { soFar = String(soFar.dropLast(unit.count + 1)) }
            return String(localized: "\(soFar) of \(Self.bytes(total))", comment: "Downloads row caption while a download runs: the first placeholder is the size so far (units dropped when the same as the total's), the second the total, e.g. 1.1 of 2.4 MB")
        case .done:
            return [record.size.map(Self.bytes), record.host, Self.when.string(from: record.date)].compactMap { $0 }.joined(separator: " · ")
        case .failed:
            return String(localized: "Couldn't download. Tap to try again.", comment: "Downloads row caption for a download that failed; tapping the row retries it")
        case .stopped:
            return String(localized: "Stopped. Tap to try again.", comment: "Downloads row caption for a download the system stopped, e.g. when the app went to the background; tapping the row retries it")
        case .noSpace:
            return UIDevice.current.userInterfaceIdiom == .pad
                ? String(localized: "Not enough space on this iPad.", comment: "Downloads row caption when the device storage is full (iPad)")
                : String(localized: "Not enough space on this iPhone.", comment: "Downloads row caption when the device storage is full (iPhone)")
        case .missing:
            return String(localized: "File no longer in Downloads", comment: "Downloads row caption when the file was deleted in the Files app")
        }
    }

    /// One VoiceOver element: the full name plus the state (never colour alone).
    var accessibilityLabel: String {
        let state: String
        switch status {
        case .downloading:
            state = fraction.map { String(localized: "Downloading, \(Int($0 * 100)) percent", comment: "VoiceOver state of a running download; the placeholder is the percentage") }
                ?? String(localized: "Downloading", comment: "VoiceOver state of a running download of unknown size")
        case .done: state = caption
        case .failed, .noSpace: state = String(localized: "Failed", comment: "VoiceOver state of a failed download")
        case .stopped: state = String(localized: "Stopped", comment: "VoiceOver state of a stopped download")
        case .missing: state = caption
        }
        return "\(record.name), \(state)"
    }

    private static func bytes(_ count: Int64) -> String { ByteCountFormatter.string(fromByteCount: count, countStyle: .file) }

    private static let when: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .short
        formatter.timeStyle = .short
        formatter.doesRelativeDateFormatting = true
        return formatter
    }()
}

extension ForumBrowserModel {
    /// The sheet's rows, newest first: the running downloads (with their progress now) and the stored ones. The file
    /// checks run off the main thread; nothing here runs until the sheet opens.
    func downloadRows() async -> [DownloadRow] {
        let live = activeDownloads.values.map {
            DownloadRow(record: $0.record, received: $0.download.progress.completedUnitCount, total: $0.download.progress.totalUnitCount)
        }
        let running = Set(live.map(\.id))
        let folder = downloadFolder
        let stored = await downloadStore.load().filter { !running.contains($0.id) }
        let checked = await Task.detached {
            stored.map { DownloadRow(record: $0, fileExists: $0.state != .finished || FileManager.default.fileExists(atPath: folder.appendingPathComponent($0.name).path)) }
        }.value
        return (live + checked).sorted { $0.record.date > $1.record.date }
    }

    /// The row and its file go.
    func deleteDownload(_ record: DownloadRecord) async {
        if record.state == .finished, DownloadFileName.sanitized(record.name) == record.name {
            try? FileManager.default.removeItem(at: downloadFolder.appendingPathComponent(record.name))
        }
        try? await downloadStore.remove([record.id])
        downloadsRevision += 1
    }

    /// Clear list: the finished rows go, their files stay.
    func clearFinishedDownloads() async {
        let finished = await downloadStore.load().filter { $0.state == .finished }
        try? await downloadStore.remove(Set(finished.map(\.id)))
        downloadsRevision += 1
    }

    /// Asks the server again for a failed or stopped download's URL, without moving the page.
    func retryDownload(_ record: DownloadRecord) async {
        guard let url = record.sourceURL, let webView = existingWebView else { return }
        try? await downloadStore.remove([record.id])
        adoptDownload(await webView.startDownload(using: URLRequest(url: url)), suggestedName: record.name)
        downloadsRevision += 1
    }
}

#if DEBUG
extension ForumBrowserModel {
    /// `-dc-seed-downloads` (screenshots and the AX5 test): one stored row of each state, when the list is empty.
    func seedDownloads() async {
        guard await downloadStore.load().isEmpty else { return }
        try? FileManager.default.createDirectory(at: downloadFolder, withIntermediateDirectories: true)
        let url = URL(string: "https://homelab.example/file")
        let rows: [(String, DownloadRecord.State, Bool, Bool)] = [
            ("report 2.pdf", .finished, true, false), ("report.pdf", .finished, true, false),
            ("power-budget.xlsx", .failed, false, false), ("ups-smt1500-user-manual-rev-b-with-a-very-long-name.pdf", .stopped, false, false),
            ("debian-13.2-amd64-netinst.iso", .failed, false, true), ("wiring-closet.jpg", .finished, false, false)
        ]
        for (index, row) in rows.enumerated() {
            if row.2 { try? Data(count: 2_400_000).write(to: downloadFolder.appendingPathComponent(row.0)) }
            let finished = row.1 == .finished
            try? await downloadStore.upsert(DownloadRecord(
                id: UUID(), name: row.0, sourceURL: finished ? nil : url, size: finished ? 2_400_000 : nil,
                date: Date(timeIntervalSinceNow: -Double(index) * 240), state: row.1, host: "homelab.example", outOfSpace: row.3 ? true : nil))
        }
    }
}
#endif
