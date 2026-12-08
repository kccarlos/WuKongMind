import WebKit
import XCTest
@testable import WukongMind

/// Website data client: a real non-persistent `WKWebsiteDataStore` for what WebKit reports and removes,
/// and a fake client for the mapping.
@MainActor
final class WebsiteDataClientTests: XCTestCase {
    private var store: WKWebsiteDataStore!
    private var client: LiveWebsiteDataClient!

    override func setUp() {
        store = WKWebsiteDataStore.nonPersistent()
        client = LiveWebsiteDataClient(store: store)
    }

    private func setCookie(_ domain: String, name: String = "sid") async {
        let cookie = HTTPCookie(properties: [
            .domain: domain, .path: "/", .name: name, .value: "1",
            .expires: Date().addingTimeInterval(3600),
        ])!
        await store.httpCookieStore.setCookie(cookie)
    }

    private func seedThreeHosts() async {
        await setCookie("forum.example.com")
        await setCookie("www.example.com")
        await setCookie("tracker.test")
    }

    // MARK: Real store

    func testSubdomainsShareOneRecordAndThirdPartyGetsItsOwn() async {
        await seedThreeHosts()
        let sites = await client.records()
        XCTAssertEqual(sites.map(\.name), ["example.com", "tracker.test"])
        XCTAssertEqual(sites.map(\.kinds), [[.cookies], [.cookies]])
    }

    func testEmptyStoreHasNoRecords() async {
        let sites = await client.records()
        XCTAssertEqual(sites, [])
    }

    func testRemoveOneRecordKeepsTheOther() async {
        await seedThreeHosts()
        let sites = await client.records()
        await client.remove(records: [sites[0]], kinds: [.cookies, .siteStorage, .cache])
        let left = await client.records()
        XCTAssertEqual(left.map(\.name), ["tracker.test"])
    }

    func testRemovingOnlyCacheKeepsCookies() async {
        await seedThreeHosts()
        await client.remove(kinds: [.cache], since: .distantPast)
        let sites = await client.records()
        XCTAssertEqual(sites.count, 2)
        await client.remove(records: sites, kinds: [.cache])
        let left = await client.records()
        XCTAssertEqual(left.count, 2)
        XCTAssertEqual(left.map(\.kinds), [[.cookies], [.cookies]])
    }

    func testRemoveWithNoKindsOrRecordsDoesNothing() async {
        await seedThreeHosts()
        let sites = await client.records()
        await client.remove(records: sites, kinds: [])
        await client.remove(records: [], kinds: [.cookies])
        await client.remove(kinds: [], since: .distantPast)
        let left = await client.records()
        XCTAssertEqual(left.count, 2)
    }

    /// What "modified since" removes: a cookie counts as modified when it was set, so a date after it removes
    /// nothing and a date before it removes it. WebKit decides this per type; this pins it for cookies.
    func testRemoveSinceDateRemovesOnlyDataModifiedAfterIt() async {
        await seedThreeHosts()
        await client.remove(kinds: [.cookies], since: Date().addingTimeInterval(3600))
        let kept = await client.records()
        XCTAssertEqual(kept.count, 2)
        await client.remove(kinds: [.cookies], since: Date().addingTimeInterval(-3600))
        let gone = await client.records()
        XCTAssertEqual(gone, [])
    }

    func testAllTimeRemovesEveryKind() async {
        await seedThreeHosts()
        await client.remove(kinds: Set(WebsiteDataKind.allCases), since: .distantPast)
        let gone = await client.records()
        XCTAssertEqual(gone, [])
    }

    // MARK: Mapping

    func testWebKitTypesMapToKinds() {
        let site = WebsiteDataSite(name: "a.com", webKitTypes: [
            WKWebsiteDataTypeCookies, WKWebsiteDataTypeIndexedDBDatabases, WKWebsiteDataTypeMemoryCache,
        ])
        XCTAssertEqual(site.kinds, [.cookies, .siteStorage, .cache])
        XCTAssertEqual(WebsiteDataSite(name: "b.com", webKitTypes: [WKWebsiteDataTypeLocalStorage]).kinds, [.siteStorage])
        XCTAssertEqual(WebsiteDataSite(name: "c.com", webKitTypes: ["unknown"]).kinds, [])
    }

    func testKindsMapToDisjointWebKitTypes() {
        XCTAssertEqual(WebsiteDataKind.webKitTypes(for: []), [])
        XCTAssertEqual(WebsiteDataKind.webKitTypes(for: [.cache]), [WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache])
        let all = WebsiteDataKind.allCases.reduce(0) { $0 + $1.webKitTypes.count }
        XCTAssertEqual(WebsiteDataKind.webKitTypes(for: Set(WebsiteDataKind.allCases)).count, all)
    }

    func testFakeClientServesTheProtocol() async {
        let fake = FakeWebsiteDataClient(sites: [WebsiteDataSite(name: "a.com", kinds: [.cookies, .cache])])
        var client: WebsiteDataClient = fake
        let before = await client.records()
        await client.remove(records: before, kinds: [.cookies])
        client = fake
        XCTAssertEqual(fake.removed.map(\.0.name), ["a.com"])
        XCTAssertEqual(fake.removed.map(\.1), [[.cookies]])
    }
}

@MainActor
final class FakeWebsiteDataClient: WebsiteDataClient {
    var sites: [WebsiteDataSite]
    var removed: [(WebsiteDataSite, Set<WebsiteDataKind>)] = []
    var removedSince: [(Set<WebsiteDataKind>, Date)] = []

    init(sites: [WebsiteDataSite]) { self.sites = sites }

    func records() async -> [WebsiteDataSite] { sites }
    func remove(records: [WebsiteDataSite], kinds: Set<WebsiteDataKind>) async {
        removed += records.map { ($0, kinds) }
    }
    func remove(kinds: Set<WebsiteDataKind>, since date: Date) async { removedSince.append((kinds, date)) }
}
