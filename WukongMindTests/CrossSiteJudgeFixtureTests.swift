import Foundation
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// The cross-site sections of the shared safety table (docs/wukongmind/safety-fixtures.json): the same file the
/// extension's vitest runs. Expected values come from the extension's own functions, so the two cannot drift.
final class CrossSiteJudgeFixtureTests: XCTestCase {
    #if canImport(WukongMind)
    private struct CrossRow: Decodable {
        let a: String
        let b: String
        let sameSite: Bool
    }

    private struct CallRow: Decodable {
        let name: String
        let tool: String
        let args: [String: JSONValue]
        let pageUrl: String
        let readBeyondPage: Bool?
        let offered: [String]?
        let offeredText: [String]?
        let leaves: Bool?
        let site: String?
        let plaintext: Bool?
    }

    private struct Table: Decodable {
        let crossSite: [CrossRow]
        let leavesSite: [CallRow]
        let grantKey: [CallRow]
    }

    /// leavesSite rows for these tools wait for A5b1c, which ports the run_js code check on the Your step classifiers.
    private let deferredToA5b1c: Set<String> = ["run_js"]

    private func loadTable() throws -> Table {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: root.appendingPathComponent("docs/wukongmind/safety-fixtures.json"))
        return try JSONDecoder().decode(Table.self, from: data)
    }

    private func judged(_ row: CallRow) -> (context: CrossSiteJudge.Context, targets: [String], leaves: Bool) {
        let context = CrossSiteJudge.Context(
            pageURL: row.pageUrl,
            readBeyondPage: row.readBeyondPage ?? false,
            offeredURL: { row.offered?.contains($0) ?? false },
            offeredText: { row.offeredText?.contains($0) ?? false }
        )
        let targets = CrossSiteJudge.targets(tool: row.tool, args: row.args, pageURLs: [row.pageUrl])
        return (context, targets, CrossSiteJudge.leavesPageSite(tool: row.tool, args: row.args, targets: targets, context: context))
    }

    func testCrossSiteRows() throws {
        let rows = try loadTable().crossSite
        XCTAssertGreaterThanOrEqual(rows.count, 10)
        for row in rows {
            XCTAssertEqual(AgentSite.sameSiteAndPort(row.a, row.b), row.sameSite, "sameSiteAndPort(\(row.a), \(row.b))")
            XCTAssertEqual(AgentSite.sameSiteAndPort(row.b, row.a), row.sameSite, "sameSiteAndPort(\(row.b), \(row.a))")
        }
    }

    func testLeavesSiteRows() throws {
        let rows = try loadTable().leavesSite.filter { !deferredToA5b1c.contains($0.tool) }
        XCTAssertGreaterThan(rows.count, 50)
        XCTAssertTrue(rows.contains { $0.leaves == true } && rows.contains { $0.leaves == false })
        for row in rows {
            XCTAssertEqual(judged(row).leaves, row.leaves, "callLeavesPageSite: \(row.name)")
        }
    }

    /// Until A5b1c, run_js always asks and is never granted, whatever its code or page: the fixture rows' expected values
    /// (which judge the code) do not apply yet.
    func testRunJsFailsClosed() throws {
        let table = try loadTable()
        let rows = (table.leavesSite + table.grantKey).filter { deferredToA5b1c.contains($0.tool) }
        XCTAssertGreaterThan(rows.count, 20)
        for row in rows {
            let call = judged(row)
            XCTAssertTrue(call.leaves, "leavesPageSite: \(row.name)")
            XCTAssertEqual(CrossSiteJudge.grantSite(tool: row.tool, args: row.args, targets: call.targets, context: call.context, leavesPageSite: call.leaves), "", "grantSite: \(row.name)")
        }
    }

    func testGrantKeyRows() throws {
        let rows = try loadTable().grantKey
        XCTAssertGreaterThanOrEqual(rows.count, 10)
        XCTAssertTrue(rows.contains { $0.site == "" } && rows.contains { $0.site != "" } && rows.contains { $0.plaintext == true })
        for row in rows {
            let call = judged(row)
            XCTAssertEqual(
                CrossSiteJudge.grantSite(tool: row.tool, args: row.args, targets: call.targets, context: call.context, leavesPageSite: call.leaves),
                row.site, "grantSite: \(row.name)"
            )
            XCTAssertEqual(CrossSiteJudge.grantIsPlaintext(args: row.args, targets: call.targets), row.plaintext, "grantIsPlaintext: \(row.name)")
        }
    }
    #endif
}
