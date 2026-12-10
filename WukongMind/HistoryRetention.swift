import Foundation

/// The Keep history setting: how long history stays. Per device, in
/// UserDefaults, never in the snapshot and never synced. Forever is the
/// default and does no work.
enum HistoryRetention: Int, CaseIterable {
    case forever = 0
    case days7 = 7
    case days30 = 30
    case days90 = 90

    static let defaultsKey = "wk.historyRetentionDays"

    /// A missing or unknown stored value means Forever.
    static func current(_ defaults: UserDefaults = .standard) -> HistoryRetention {
        HistoryRetention(rawValue: defaults.integer(forKey: defaultsKey)) ?? .forever
    }

    var title: String {
        self == .forever ? String(localized: "Forever", comment: "Keep history option") : String(localized: "\(rawValue) days", comment: "Keep history option; the placeholder is 7, 30 or 90")
    }

    /// Forever is the longest limit.
    func isShorter(than other: HistoryRetention) -> Bool {
        (self == .forever ? Int.max : rawValue) < (other == .forever ? Int.max : other.rawValue)
    }

    /// Items older than this go; nil at Forever.
    func cutoff(now: Date) -> Date? {
        self == .forever ? nil : now.addingTimeInterval(-TimeInterval(rawValue) * 24 * 60 * 60)
    }
}
