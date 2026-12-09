import Foundation

/// The page a URL is remembered by (docs/wukongmind/design-page-history.md section 4): the fragment is dropped,
/// and on a page of the tab's known site that the site's adapter parses as a topic, the adapter's
/// `topicPageURL` applies (Discourse posts of one topic, WordPress `?p=`, a Hacker News item). Every other URL
/// keeps its path and query.
enum HistoryPageKey {
    /// `links` is nil when the tab's site is not known; `basePath` is the known site's.
    static func of(_ url: URL, links: (any SiteLinks)?, basePath: String = "") -> URL {
        if let links, links.parse(url, basePath: basePath) != nil { return links.topicPageURL(url) }
        guard url.fragment != nil, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        parts.fragment = nil
        return parts.url ?? url
    }
}

/// What the page reported for a route change: `pushState`, `replaceState` or `popstate`.
enum HistoryRouteMethod: String {
    case push, replace, pop
}

/// Per tab: decides what a navigation writes. One visit per finished main-frame load, or per `pushState` /
/// `popstate` to a different page after the load; `replaceState` never counts. A title that arrives late
/// becomes a title-only update of the page last recorded.
struct HistoryTracker {
    private(set) var lastKey: URL?
    private var lastTitle = ""

    mutating func finished(key: URL, title: String, at: Date) -> HistoryEvent {
        lastKey = key
        lastTitle = Self.clean(title)
        return HistoryEvent(url: key.absoluteString, title: lastTitle, at: at)
    }

    mutating func routed(_ method: HistoryRouteMethod, key: URL, title: String, isLoading: Bool, at: Date) -> HistoryEvent? {
        guard method != .replace, !isLoading, key != lastKey else { return nil }
        return finished(key: key, title: title, at: at)
    }

    mutating func titleChanged(key: URL, title: String, at: Date) -> HistoryEvent? {
        let title = Self.clean(title)
        guard key == lastKey, !title.isEmpty, title != lastTitle else { return nil }
        lastTitle = title
        return HistoryEvent(url: key.absoluteString, title: title, at: at, titleOnly: true)
    }

    /// The browser's "WukongMind" placeholder and the empty string both mean no title.
    static func clean(_ title: String) -> String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed == ForumBrowserModel.defaultPageTitle ? "" : trimmed
    }
}

/// The main thread's side is one `yield` into an `AsyncStream`; this consumer drops a visit to the same page
/// within 30 s of the last one it kept (reload, double `didFinish`) and writes batches of up to 20 events or
/// `window` after the first, in one transaction each.
final class HistoryRecorder: Sendable {
    private enum Item: Sendable {
        case event(HistoryEvent)
        case timeout
        case flush(CheckedContinuation<Void, Never>)
    }

    private let continuation: AsyncStream<Item>.Continuation

    init(store: HistoryStore, window: Duration = .milliseconds(500), batchSize: Int = 20, debounce: TimeInterval = 30) {
        let (stream, continuation) = AsyncStream<Item>.makeStream()
        self.continuation = continuation
        Task.detached(priority: .utility) {
            var batch: [HistoryEvent] = []
            var kept: [String: Date] = [:]
            var timer: Task<Void, Never>?
            func write() async {
                timer?.cancel()
                timer = nil
                guard !batch.isEmpty else { return }
                let events = batch
                batch = []
                if let newest = events.last?.at { kept = kept.filter { newest.timeIntervalSince($0.value) < debounce } }
                await store.recordBatch(events)
            }
            for await item in stream {
                switch item {
                case .event(let event):
                    if !event.titleOnly {
                        if let last = kept[event.url], event.at.timeIntervalSince(last) < debounce { continue }
                        kept[event.url] = event.at
                    }
                    batch.append(event)
                    if batch.count >= batchSize {
                        await write()
                    } else if timer == nil {
                        timer = Task {
                            guard (try? await Task.sleep(for: window)) != nil else { return }
                            continuation.yield(.timeout)
                        }
                    }
                case .timeout:
                    await write()
                case .flush(let done):
                    await write()
                    done.resume()
                }
            }
        }
    }

    deinit { continuation.finish() }

    func record(_ event: HistoryEvent) {
        continuation.yield(.event(event))
    }

    /// Writes what is waiting; returns when it is on disk.
    func flush() async {
        await withCheckedContinuation { continuation.yield(.flush($0)) }
    }
}
