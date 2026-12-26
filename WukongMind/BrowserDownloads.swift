import Foundation
import UIKit
import WebKit

/// What to do with a response or a link that may be a file (design-downloads.md, section 3). Plain values only: it
/// runs in the response callback of every page load, so it does no I/O.
enum DownloadPolicy {
    enum Decision: Equatable { case allow, download, cancel }

    /// A main-frame response WebKit cannot show, or one the site marks `attachment`, is a download. A frame inside a
    /// page never starts one; it keeps WebKit's old rule (show what it can, drop the rest).
    static func response(canShowMIMEType: Bool, contentDisposition: String?, isMainFrame: Bool) -> Decision {
        guard isMainFrame else { return canShowMIMEType ? .allow : .cancel }
        let type = contentDisposition?.split(separator: ";").first?.trimmingCharacters(in: .whitespaces).lowercased()
        return type == "attachment" || !canShowMIMEType ? .download : .allow
    }

    /// A link with the HTML5 `download` attribute.
    static func action(shouldPerformDownload: Bool) -> Decision { shouldPerformDownload ? .download : .allow }

    /// What the Agent's navigation result says when its link became a download (section 6).
    static func agentMessage(fileName: String) -> String {
        "The link started a file download (\(fileName)) instead of a page. It was saved to Downloads."
    }
}

/// What a download's life tells the app: the toast's three moments (design-downloads.md, 4.1). A stopped or cancelled
/// download tells nothing; its row says it.
enum DownloadEvent: Equatable {
    case started(name: String)
    case finished(DownloadRecord, file: URL)
    case failed(name: String)
}

/// Lets progress through at most `perSecond` times a second. KVO calls it from WebKit's threads, so it holds a lock.
final class DownloadProgressThrottle: @unchecked Sendable {
    private let minimumGap: TimeInterval
    private var last: TimeInterval?
    private let lock = NSLock()

    init(perSecond: Double = 4) { minimumGap = 1 / perSecond }

    func accept(at now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if let last, now - last < minimumGap { return false }
        last = now
        return true
    }
}

/// A download WebKit is writing; the model holds it until it ends or the person cancels it.
struct ActiveDownload {
    let download: WKDownload
    /// Keeps the delegate (WebKit holds it weakly) until the download ends, even when its tab is closed.
    let owner: ForumBrowserModel
    var record: DownloadRecord
    var destination: URL?
    var progressObservation: NSKeyValueObservation?
}

extension ForumBrowserModel: WKDownloadDelegate {
    /// The running downloads' paths in every tab: WebKit may not have written the file yet.
    private static var takenDestinations: Set<URL> = []

    /// Takes over a download WebKit started from a response or a link.
    func adoptDownload(_ download: WKDownload, suggestedName: String?) {
        download.delegate = self
        diagDL("adopt \(download.originalRequest?.url?.path ?? "-")")
        let request = download.originalRequest
        // A POST cannot be repeated by opening its URL, so it keeps none (no retry).
        let isGET = (request?.httpMethod ?? "GET").uppercased() == "GET"
        let record = DownloadRecord(
            id: UUID(), name: suggestedName ?? "download", sourceURL: isGET ? request?.url : nil,
            size: nil, date: Date(), state: .downloading, host: request?.url?.host
        )
        let throttle = DownloadProgressThrottle()
        let observation = download.progress.observe(\.completedUnitCount) { [weak self] progress, _ in
            guard throttle.accept() else { return }
            let received = progress.completedUnitCount
            let total = progress.totalUnitCount > 0 ? progress.totalUnitCount : nil
            Task { @MainActor in self?.onDownloadProgress?(record.id, received, total) }
        }
        activeDownloads[ObjectIdentifier(download)] = ActiveDownload(
            download: download, owner: self, record: record, destination: nil, progressObservation: observation
        )
        downloadsRevision += 1
        if backgroundObserver == nil {
            // Registered with the first download, never at launch.
            backgroundObserver = NotificationCenter.default.addObserver(
                forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.stopActiveDownloads() }
            }
        }
    }

    /// The Agent's wait ends on its first download; any other one right after it is refused (section 6). The window is
    /// short so a person's own next download is never blocked.
    func claimAgentDownload(fileName: String, url: String) -> Bool {
        if let at = agentDownloadClaimedAt, Date().timeIntervalSince(at) < agentDownloadWindow { return false }
        if agentNavigationWaiter != nil {
            agentDownloadClaimedAt = Date()
            finishAgentNavigation(.intercepted(DownloadPolicy.agentMessage(fileName: fileName), url))
        }
        return true
    }

    /// The person's Cancel: the partial file goes and no row is kept.
    func cancelDownload(id: UUID) {
        guard let entry = activeDownloads.first(where: { $0.value.record.id == id }) else { return }
        activeDownloads[entry.key] = nil
        entry.value.download.cancel(nil)
        discard(entry.value)
        downloadsRevision += 1
    }

    /// iOS stops a foreground download when the app is suspended: end every one as Stopped.
    private func stopActiveDownloads() {
        for (key, entry) in activeDownloads {
            entry.download.cancel(nil)
            end(key, as: .stopped)
        }
    }

    func download(
        _ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
        completionHandler: @escaping @MainActor @Sendable (URL?) -> Void
    ) {
        let key = ObjectIdentifier(download)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 200
        diagDL("destination asked, status \(status), known \(activeDownloads[key] != nil)")
        do {
            guard activeDownloads[key] != nil, status < 400 else { throw URLError(.badServerResponse) }
            try FileManager.default.createDirectory(at: downloadFolder, withIntermediateDirectories: true)
            let destination = DownloadFileName.destination(for: suggestedFilename, in: downloadFolder, taken: Self.takenDestinations)
            Self.takenDestinations.insert(destination)
            activeDownloads[key]?.destination = destination
            activeDownloads[key]?.record.name = destination.lastPathComponent
            completionHandler(destination)
            onDownloadEvent?(.started(name: destination.lastPathComponent))
        } catch {
            completionHandler(nil)
            activeDownloads[key]?.record.name = DownloadFileName.sanitized(suggestedFilename)
            end(key, as: .failed)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        let key = ObjectIdentifier(download)
        diagDL("finished, known \(activeDownloads[key] != nil)")
        if let path = activeDownloads[key]?.destination?.path,
           let attributes = try? FileManager.default.attributesOfItem(atPath: path) {
            activeDownloads[key]?.record.size = attributes[.size] as? Int64
            activeDownloads[key]?.record.fileCreated = attributes[.creationDate] as? Date
        }
        end(key, as: .finished)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        diagDL("failed \(error)")
        end(ObjectIdentifier(download), as: .failed, outOfSpace: (error as NSError).code == NSFileWriteOutOfSpaceError)
    }

    /// Records the end of a download. A failed or stopped one loses its partial file and keeps its source URL for retry.
    private func end(_ key: ObjectIdentifier, as state: DownloadRecord.State, outOfSpace: Bool = false) {
        guard var entry = activeDownloads.removeValue(forKey: key) else { return }
        entry.record.state = state
        if outOfSpace { entry.record.outOfSpace = true }
        if state == .finished {
            entry.record.sourceURL = nil
            if let destination = entry.destination { Self.takenDestinations.remove(destination) }
        } else {
            discard(entry)
        }
        let store = downloadStore
        let record = entry.record
        switch state {
        case .finished:
            onDownloadEvent?(.finished(record, file: entry.destination ?? downloadFolder.appendingPathComponent(record.name)))
        case .failed: onDownloadEvent?(.failed(name: record.name))
        case .stopped, .downloading: break
        }
        Task {
            try? await store.upsert(record)
            downloadsRevision += 1
        }
    }

    /// A download that did not finish: its partial file goes and its path is free again.
    private func discard(_ entry: ActiveDownload) {
        guard let destination = entry.destination else { return }
        try? FileManager.default.removeItem(at: destination)
        Self.takenDestinations.remove(destination)
    }
}

import os
private let diagLogger = Logger(subsystem: "diag", category: "dl")
func diagDL(_ text: String) { diagLogger.error("DIAGDL \(text, privacy: .public)") }
