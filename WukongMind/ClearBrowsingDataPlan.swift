import Foundation

/// What Settings › Clear browsing data deletes (design-website-data.md section 3): boxes, range, counts and calls.
/// History and AI items go through `HistoryClearPlan`; cookies, site data and cache through the `WebsiteDataClient`.
/// No box implies another, so only "Cookies and site data" ever signs the person out.
struct ClearBrowsingDataPlan: Equatable {
    enum Range: CaseIterable, Equatable {
        case lastHour, today, allTime

        /// The start of the range: an hour ago, local midnight, or the beginning of time.
        func start(now: Date, calendar: Calendar = .current) -> Date {
            switch self {
            case .lastHour: now.addingTimeInterval(-3_600)
            case .today: calendar.startOfDay(for: now)
            case .allTime: .distantPast
            }
        }
    }

    struct Boxes: OptionSet, Equatable {
        let rawValue: Int
        static let history = Boxes(rawValue: 1)
        static let ai = Boxes(rawValue: 2)
        static let siteData = Boxes(rawValue: 4)
        static let cache = Boxes(rawValue: 8)
        /// What the sheet opens on, every time.
        static let defaults: Boxes = [.history, .cache]

        var historyKinds: HistoryClearPlan.Kinds {
            var kinds = HistoryClearPlan.Kinds()
            if contains(.history) { kinds.insert(.pages) }
            if contains(.ai) { kinds.insert(.ai) }
            return kinds
        }

        /// The website-data kinds: "Cookies and site data" is every type except cache.
        var websiteDataKinds: Set<WebsiteDataKind> {
            var kinds = Set<WebsiteDataKind>()
            if contains(.siteData) { kinds.formUnion([.cookies, .siteStorage]) }
            if contains(.cache) { kinds.insert(.cache) }
            return kinds
        }
    }

    let boxes: Boxes
    let range: Range
    let start: Date
    /// When it was counted: the visits deleted are the visits counted, so one recorded meanwhile stays.
    let end: Date
    /// Nil when no history box is checked, or when the store could not be counted (`countFailed`).
    let history: HistoryClearPlan?
    /// A tab has work running, which clearing site data for all time may stop.
    let runningWork: Bool
    /// Recently closed tabs the history box takes, whatever the range; they are not in the counts of the alert.
    var closedTabs = 0
    /// The Agent's records of its runs in the range. Most runs leave no AI item, so they can be all there is to delete.
    var taskRecords = 0

    /// Counts what the boxes would delete. The history boxes are counted on a current index.
    @MainActor
    static func make(boxes: Boxes, range: Range, now: Date = Date(), calendar: Calendar = .current, app: AppModel) async -> ClearBrowsingDataPlan {
        let start = range.start(now: now, calendar: calendar)
        let kinds = boxes.historyKinds
        let history = kinds.isEmpty ? nil : await app.historyClearPlan(from: start, to: now, kinds: kinds)
        return ClearBrowsingDataPlan(boxes: boxes, range: range, start: start, end: now, history: history, runningWork: app.tabs.runningTabCount > 0,
                                     closedTabs: boxes.contains(.history) ? app.recentlyClosedRows.count : 0,
                                     taskRecords: boxes.contains(.ai) ? await app.taskRecordCount(from: start, to: now) : 0)
    }

    var countFailed: Bool { !boxes.historyKinds.isEmpty && history == nil }
    var pageVisits: Int { history?.visits ?? 0 }
    var aiItems: Int { history?.itemKeys.count ?? 0 }
    var items: Int { pageVisits + aiItems }

    /// "Clear data" has nothing to do: only history boxes are checked, they count 0, and no closed tab or record is left.
    var isEmpty: Bool { boxes.isDisjoint(with: [.siteData, .cache]) && !countFailed && items == 0 && closedTabs == 0 && taskRecords == 0 }

    // MARK: Alert

    var alertTitle: String {
        if boxes.contains(.siteData) {
            if items > 0 { return String(localized: "Delete \(items) items and site data?", comment: "Alert title; the argument is a count") }
            if countFailed { return String(localized: "Delete items and site data?") }
            return String(localized: "Clear cookies and site data?")
        }
        if items > 0 { return String(localized: "Delete \(items) items?", comment: "Alert title; the argument is a count") }
        if countFailed { return String(localized: "Delete items?") }
        if taskRecords > 0 { return String(localized: "Delete the Agent’s run records?", comment: "Alert title: no AI item is in the range, only the records of Agent runs go") }
        if !boxes.contains(.cache) { return String(localized: "Clear recently closed tabs?", comment: "Alert title: no page visit is in the range, only the list of closed tabs goes") }
        return String(localized: "Clear cache?")
    }

    var alertMessage: String? {
        var parts: [String] = []
        let deletesItems = items > 0 || countFailed
        if deletesItems { parts.append(itemsSentence) }
        else if taskRecords > 0 { parts.append(String(localized: "This deletes what the Agent read and sent in its runs, as recorded on this device.", comment: "Clear browsing data alert: no AI item is in the range, only the records of Agent runs go")) }
        if boxes.contains(.siteData) {
            parts.append(deletesItems
                ? String(localized: "It also removes cookies and site data, which signs you out of most sites.")
                : String(localized: "This removes cookies and site data, which signs you out of most sites."))
            if runningWork, range == .allTime { parts.append(String(localized: "Running work may stop.")) }
        }
        if deletesItems || taskRecords > 0 || boxes.contains(.siteData) { parts.append(String(localized: "It can’t be undone.")) }
        return parts.isEmpty ? nil : parts.joined(separator: " ")
    }

    /// Cache alone is not destructive: nothing to lose but load time.
    var confirmTitle: String {
        items > 0 || countFailed || taskRecords > 0 || boxes.contains(.siteData) ? String(localized: "Delete") : String(localized: "Clear")
    }

    private var itemsSentence: String {
        var things: [String] = []
        if boxes.contains(.history) {
            things.append(countFailed ? String(localized: "your page visits") : String(localized: "\(pageVisits) page visits", comment: "The argument is a count"))
        }
        if boxes.contains(.ai) {
            things.append(countFailed ? String(localized: "your AI items") : String(localized: "\(aiItems) AI items", comment: "The argument is a count"))
        }
        let list = things.formatted(.list(type: .and))
        var sentence: String
        switch range {
        case .lastHour: sentence = String(localized: "This deletes \(list) from the last hour.", comment: "The argument is a list such as 31 page visits and 7 AI items")
        case .today: sentence = String(localized: "This deletes \(list) from today.", comment: "The argument is a list such as 31 page visits and 7 AI items")
        case .allTime: sentence = String(localized: "This deletes \(list).", comment: "The argument is a list such as 31 page visits and 7 AI items")
        }
        if boxes.contains(.ai) { sentence += " " + String(localized: "Kept items stay.") }
        return sentence
    }

    // MARK: Delete

    /// Deletes what the boxes name and nothing else. Website data goes by the client; history and AI items by
    /// `AppModel.clearHistory` (which skips Kept, the open topic, followed topics and running work, and saves
    /// once, and deletes the Agent's run records of the range). All time with AI conversations also clears saved podcasts; All time with history also compacts.
    /// Returns false, with nothing deleted, when the history boxes could not be counted even on a second try.
    @MainActor
    @discardableResult
    func execute(app: AppModel, client: WebsiteDataClient) async -> Bool {
        var history = history
        if countFailed {
            history = await app.historyClearPlan(from: start, to: end, kinds: boxes.historyKinds)
            if history == nil { return false }
        }
        if let history { await app.clearHistory(history, compacting: range == .allTime && boxes.contains(.history)) }
        if range == .allTime, boxes.contains(.ai) { app.podcast.deleteAll() }
        let kinds = boxes.websiteDataKinds
        if !kinds.isEmpty { await client.remove(kinds: kinds, since: start) }
        return true
    }
}
