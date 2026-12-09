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

    /// Items older than this go; nil at Forever.
    func cutoff(now: Date) -> Date? {
        self == .forever ? nil : now.addingTimeInterval(-TimeInterval(rawValue) * 24 * 60 * 60)
    }
}
