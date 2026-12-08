import XCTest
@testable import WukongMind

/// The Website data page's state, against a fake client (the real store is covered by WebsiteDataClientTests).
@MainActor
final class WebsiteDataModelTests: XCTestCase {
    private final class FakeClient: WebsiteDataClient {
        struct Failure: Error {}
        var sites: [WebsiteDataSite]
        var failsFetch = false
        private(set) var removedRecords: [[WebsiteDataSite]] = []
        private(set) var removedKinds: [Set<WebsiteDataKind>] = []
        private(set) var removedSince: [Date] = []

        init(_ sites: [WebsiteDataSite]) { self.sites = sites }

        func records() async throws -> [WebsiteDataSite] {
            if failsFetch { throw Failure() }
            return sites
        }

        func remove(records: [WebsiteDataSite], kinds: Set<WebsiteDataKind>) async {
            removedRecords.append(records)
            removedKinds.append(kinds)
            sites.removeAll { site in records.contains { $0.id == site.id } }
        }

        func remove(kinds: Set<WebsiteDataKind>, since date: Date) async {
            removedKinds.append(kinds)
            removedSince.append(date)
            sites = []
        }
    }

    private let amazon = WebsiteDataSite(name: "amazon.com", kinds: [.cookies, .siteStorage, .cache])
    private let example = WebsiteDataSite(name: "example.com", kinds: [.cookies])
    private let tracker = WebsiteDataSite(name: "tracker.test", kinds: [.cache])

    func testNothingIsReadUntilLoad() async {
        let client = FakeClient([amazon])
        let model = WebsiteDataModel(client: client)
        XCTAssertEqual(model.phase, .loading)
        XCTAssertEqual(model.sites, [])
        await model.load()
        XCTAssertEqual(model.phase, .loaded)
        XCTAssertEqual(model.sites, [amazon])
    }

    func testEmptyStoreIsLoadedWithNoSites() async {
        let model = WebsiteDataModel(client: FakeClient([]))
        await model.load()
        XCTAssertEqual(model.phase, .loaded)
        XCTAssertEqual(model.sites, [])
    }

    func testFailedFetchCanBeRetried() async {
        let client = FakeClient([amazon])
        client.failsFetch = true
        let model = WebsiteDataModel(client: client)
        await model.load()
        XCTAssertEqual(model.phase, .failed)
        XCTAssertEqual(model.sites, [])
        client.failsFetch = false
        await model.load()
        XCTAssertEqual(model.phase, .loaded)
        XCTAssertEqual(model.sites, [amazon])
    }

    func testRemovingASiteRemovesAllKindsAndItsRowOnly() async {
        let client = FakeClient([amazon, example, tracker])
        let model = WebsiteDataModel(client: client)
        await model.load()
        await model.remove(example)
        XCTAssertEqual(client.removedRecords, [[example]])
        XCTAssertEqual(client.removedKinds, [Set(WebsiteDataKind.allCases)])
        XCTAssertEqual(model.sites, [amazon, tracker])
        XCTAssertTrue(model.removing.isEmpty)
    }

    func testRemoveAllClearsEveryKindForAllTime() async {
        let client = FakeClient([amazon, example])
        let model = WebsiteDataModel(client: client)
        await model.load()
        await model.removeAll()
        XCTAssertEqual(client.removedKinds, [Set(WebsiteDataKind.allCases)])
        XCTAssertEqual(client.removedSince, [.distantPast])
        XCTAssertEqual(model.sites, [])
        XCTAssertEqual(model.phase, .loaded)
        XCTAssertTrue(model.removing.isEmpty)
    }

    func testSearchFiltersByNameIgnoringCaseAndKeepsTheOrder() async {
        let model = WebsiteDataModel(client: FakeClient([amazon, example, tracker]))
        await model.load()
        XCTAssertEqual(model.sites(matching: ""), [amazon, example, tracker])
        XCTAssertEqual(model.sites(matching: "  "), [amazon, example, tracker])
        XCTAssertEqual(model.sites(matching: "EXAMPLE"), [example])
        XCTAssertEqual(model.sites(matching: "a"), [amazon, example, tracker])
        XCTAssertEqual(model.sites(matching: "zzz"), [])
    }

    func testKindsCaptionFollowsTheBoardOrder() {
        XCTAssertEqual(WebsiteDataSite(name: "a", kinds: [.cache, .cookies, .siteStorage]).kindsCaption, "Cookies · Site storage · Cache")
        XCTAssertEqual(WebsiteDataSite(name: "a", kinds: [.cache, .siteStorage]).kindsCaption, "Site storage · Cache")
    }
}
