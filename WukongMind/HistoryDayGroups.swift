import Foundation

/// The rows of one calendar day of the History list, in the order they were given.
struct HistoryDayGroup: Identifiable, Equatable {
    let day: Date
    let rows: [HistoryRow]
    var id: Date { day }
}

/// Pure day grouping for the History list (design-history-page.md section 3): rows arrive newest first, so a group
/// is a run of rows on one day. The view builds the groups when rows change, never in `body`.
enum HistoryDayGroups {
    static func groups(_ rows: [HistoryRow], calendar: Calendar = .current) -> [HistoryDayGroup] {
        var groups: [HistoryDayGroup] = []
        var current: [HistoryRow] = []
        var currentDay: Date?
        for row in rows {
            let day = calendar.startOfDay(for: row.at)
            if day != currentDay, let currentDay, !current.isEmpty {
                groups.append(HistoryDayGroup(day: currentDay, rows: current))
                current = []
            }
            currentDay = day
            current.append(row)
        }
        if let currentDay, !current.isEmpty { groups.append(HistoryDayGroup(day: currentDay, rows: current)) }
        return groups
    }

    /// "Today", "Yesterday", then "Friday 4 December" (the year is added for another year than `now`'s).
    static func title(for day: Date, now: Date = Date(), calendar: Calendar = .current, locale: Locale = .current) -> String {
        if calendar.isDate(day, inSameDayAs: now) { return String(localized: "Today", comment: "History day header") }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(day, inSameDayAs: yesterday) {
            return String(localized: "Yesterday", comment: "History day header")
        }
        var style = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone).weekday(.wide).day().month(.wide)
        if !calendar.isDate(day, equalTo: now, toGranularity: .year) { style = style.year() }
        return day.formatted(style)
    }
}
