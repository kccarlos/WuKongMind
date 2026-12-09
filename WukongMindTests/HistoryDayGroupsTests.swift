import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// Day grouping of the History list (design-history-page.md section 3): newest first, one group per calendar day.
final class HistoryDayGroupsTests: XCTestCase {
    private var calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        return calendar
    }()
    private let locale = Locale(identifier: "en_GB")

    private func date(_ year: Int, _ month: Int, _ day: Int, _ hour: Int = 12, _ minute: Int = 0) -> Date {
        calendar.date(from: DateComponents(year: year, month: month, day: day, hour: hour, minute: minute))!
    }

    private func row(_ id: Int64, _ at: Date) -> HistoryRow {
        HistoryRow(source: .visit, rowID: id, at: at, title: "Row \(id)", host: "a.example", ref: "https://a.example/\(id)", key: "", kind: nil, kept: false)
    }

    func testRowsOnOneDayShareAGroupAndNewDaysStartNewOnes() {
        let rows = [row(1, date(2026, 12, 9, 14)), row(2, date(2026, 12, 9, 9)), row(3, date(2026, 12, 8, 18)), row(4, date(2026, 12, 4, 21))]
        let groups = HistoryDayGroups.groups(rows, calendar: calendar)
        XCTAssertEqual(groups.map { $0.rows.map(\.rowID) }, [[1, 2], [3], [4]])
        XCTAssertEqual(groups.map(\.day), [date(2026, 12, 9, 0), date(2026, 12, 8, 0), date(2026, 12, 4, 0)])
    }

    func testNoRowsNoGroups() {
        XCTAssertTrue(HistoryDayGroups.groups([], calendar: calendar).isEmpty)
    }

    func testTheMidnightBoundarySplitsTwoMinutes() {
        let rows = [row(1, date(2026, 12, 9, 0, 1)), row(2, date(2026, 12, 8, 23, 59))]
        XCTAssertEqual(HistoryDayGroups.groups(rows, calendar: calendar).count, 2)
    }

    func testTitlesAreTodayYesterdayThenTheDate() {
        let now = date(2026, 12, 9, 15)
        func title(_ day: Date) -> String { HistoryDayGroups.title(for: day, now: now, calendar: calendar, locale: locale) }
        XCTAssertEqual(title(date(2026, 12, 9, 0)), "Today")
        XCTAssertEqual(title(date(2026, 12, 8, 0)), "Yesterday")
        XCTAssertEqual(title(date(2026, 12, 4, 0)), "Friday 4 December")
    }

    func testAnotherYearAddsTheYearAndTheNewYearEdgeIsYesterday() {
        let now = date(2026, 1, 1, 8)
        func title(_ day: Date) -> String { HistoryDayGroups.title(for: day, now: now, calendar: calendar, locale: locale) }
        XCTAssertEqual(title(date(2025, 12, 31, 0)), "Yesterday")
        let older = title(date(2025, 12, 4, 0))
        XCTAssertTrue(older.contains("Thursday") && older.contains("4 December") && older.hasSuffix("2025"), older)
    }
}
