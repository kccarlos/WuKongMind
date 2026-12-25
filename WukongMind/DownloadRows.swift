import Foundation
import UIKit
import UniformTypeIdentifiers

/// One row of the Downloads sheet (design-downloads.md, 4.2 and 9).
struct DownloadRow: Identifiable, Equatable {
    enum Status: Equatable { case downloading, done, failed, stopped, missing, noSpace }
    /// In the order the row's menu and VoiceOver list them: Delete is last.
    enum Action: Hashable { case cancel, open, share, showInFiles, retry, delete }

    let record: DownloadRecord
    let status: Status
    var received: Int64
    var total: Int64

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

    var fraction: Double? { total > 0 ? min(1, Double(received) / Double(total)) : nil }
    var isError: Bool { [.failed, .stopped, .noSpace].contains(status) }
    var canRetry: Bool { isError && record.sourceURL != nil }

    var actions: [Action] {
        switch status {
        case .downloading: [.cancel]
        case .done: [.open, .share, .showInFiles, .delete]
        case .missing: [.delete]
        case .failed, .stopped, .noSpace: (canRetry ? [.retry] : []) + [.delete]
        }
    }

    var glyph: String {
        let type = UTType(filenameExtension: (record.name as NSString).pathExtension)
        return type?.conforms(to: .image) == true ? "photo" : type?.conforms(to: .archive) == true ? "doc.zipper" : "doc"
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

    var accessibilityLabel: String {
        let state: String
        switch status {
        case .downloading:
            state = fraction.map { String(localized: "Downloading, \(Int($0 * 100)) percent", comment: "VoiceOver state of a running download; the placeholder is the percentage") }
                ?? String(localized: "Downloading", comment: "VoiceOver state of a running download of unknown size")
        case .done, .missing: state = caption
        case .failed, .noSpace: state = String(localized: "Failed", comment: "VoiceOver state of a failed download")
        case .stopped: state = String(localized: "Stopped", comment: "VoiceOver state of a stopped download")
        }
        return String(localized: "\(record.name), \(state)", comment: "VoiceOver label of a Downloads row: the file name, then its state or size, host and date")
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

extension [DownloadRow] {
    /// Live bytes for one running row (`onDownloadProgress`); nil total is a size the server did not say.
    mutating func apply(progressOf id: UUID, received: Int64, total: Int64?) {
        guard let index = firstIndex(where: { $0.id == id }) else { return }
        self[index].received = received
        self[index].total = total ?? 0
    }
}

extension ForumBrowserModel {
    /// The sheet's rows, newest first; file checks run off the main thread.
    func downloadRows() async -> [DownloadRow] {
        let live = activeDownloads.values.map {
            DownloadRow(record: $0.record, received: $0.download.progress.completedUnitCount, total: $0.download.progress.totalUnitCount)
        }
        let folder = downloadFolder
        let stored = await downloadStore.load().filter { r in !live.contains { $0.id == r.id } }
        let checked = await Task.detached {
            // Two finished rows can share a name (the first file was deleted in Files): only the newest owns the file.
            var claimed = Set(live.map(\.record.name))
            return stored.sorted { $0.date > $1.date }.map {
                DownloadRow(record: $0, fileExists: $0.state != .finished || (claimed.insert($0.name).inserted && FileManager.default.fileExists(atPath: folder.appendingPathComponent($0.name).path)))
            }
        }.value
        return (live + checked).sorted { $0.record.date > $1.record.date }
    }

    func deleteDownload(_ record: DownloadRecord) async {
        let file = downloadFolder.appendingPathComponent(record.name)
        let now = (try? FileManager.default.attributesOfItem(atPath: file.path))?[.creationDate] as? Date
        if let made = record.fileCreated, let now, abs(now.timeIntervalSince(made)) < 1, DownloadFileName.sanitized(record.name) == record.name {
            try? FileManager.default.removeItem(at: file)
        }
        try? await downloadStore.remove([record.id])
        downloadsRevision += 1
    }

    func clearFinishedDownloads() async {
        try? await downloadStore.remove(Set(await downloadStore.load().filter { $0.state == .finished }.map(\.id)))
        downloadsRevision += 1
    }

    /// Asks the server again for a failed or stopped download's URL, without moving the page.
    func retryDownload(_ record: DownloadRecord) async {
        guard let url = record.sourceURL else { return }
        try? await downloadStore.remove([record.id])
        // Adopted inside WebKit's callback: after an `await` the download could already have asked its missing
        // delegate where to save, and would then never end.
        await withCheckedContinuation { (started: CheckedContinuation<Void, Never>) in
            webView.startDownload(using: URLRequest(url: url)) { download in
                self.adoptDownload(download, suggestedName: record.name)
                started.resume()
            }
        }
    }
}

#if DEBUG
@MainActor private var preparedDownloads = false

extension ForumBrowserModel {
    /// UI tests: `-dc-reset-downloads` empties the list, `-dc-seed-downloads` fills it with one row per state; once per launch.
    func prepareDownloadsForUITest() async {
        guard !preparedDownloads else { return }
        preparedDownloads = true
        if AssistantDebug.has("-dc-seed-downloads") { await seedDownloads() } else if AssistantDebug.has("-dc-reset-downloads") { try? await downloadStore.save([]) }
    }

    private func seedDownloads() async {
        try? FileManager.default.createDirectory(at: downloadFolder, withIntermediateDirectories: true)
        let specs: [(String, DownloadRecord.State, Bool, Bool)] = [  // name, state, file on disk, disk full
            ("rack-photos.zip", .downloading, false, false), ("report 2.pdf", .finished, true, false), ("report.pdf", .finished, true, false),
            ("power-budget.xlsx", .failed, false, false), ("ups-smt1500-user-manual-rev-b-long-name.pdf", .stopped, false, false),
            ("debian-13.2-amd64-netinst.iso", .failed, false, true), ("wiring-closet.jpg", .finished, false, false)
        ]
        let rows = specs.enumerated().map { index, spec in
            if spec.2 { try? Data(count: 2_400_000).write(to: downloadFolder.appendingPathComponent(spec.0)) }
            return DownloadRecord(
                id: UUID(), name: spec.0, sourceURL: URL(string: "https://homelab.example/f"), size: spec.1 == .finished ? 2_400_000 : nil,
                date: Date(timeIntervalSinceNow: -Double(index) * 240), state: spec.1, host: "homelab.example", outOfSpace: spec.3 ? true : nil)
        }
        try? await downloadStore.save(rows)
    }
}
#endif
