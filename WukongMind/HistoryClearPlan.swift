import Foundation

struct HistoryClearPlan: Sendable, Equatable {
    let from: Date
    let to: Date
    let visits: Int
    let itemKeys: [String]
    var count: Int { visits + itemKeys.count }

    static func make(from: Date, to: Date, protected: Set<String>, store: HistoryStore) async -> HistoryClearPlan? { nil }

    func execute(on store: HistoryStore) async -> Int { 0 }
}
