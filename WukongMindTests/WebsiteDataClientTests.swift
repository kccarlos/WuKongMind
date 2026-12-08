import WebKit
import XCTest
@testable import WukongMind

/// Website data client: a real non-persistent `WKWebsiteDataStore` for what WebKit reports and removes,
/// and the mapping of WebKit types to kinds.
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

    func testSubdomainsShareOneRecordAndThirdPartyGetsItsOwn() async throws {
        await seedThreeHosts()
        let sites = try await client.records()
        XCTAssertEqual(sites.map(\.name), ["example.com", "tracker.test"])
        XCTAssertEqual(sites.map(\.kinds), [[.cookies], [.cookies]])
    }

    func testEmptyStoreHasNoRecords() async throws {
        let sites = try await client.records()
        XCTAssertEqual(sites, [])
    }

    func testRemoveOneRecordKeepsTheOther() async throws {
        await seedThreeHosts()
        let sites = try await client.records()
        await client.remove(records: [sites[0]], kinds: [.cookies, .siteStorage, .cache])
        let left = try await client.records()
        XCTAssertEqual(left.map(\.name), ["tracker.test"])
    }

    func testRemovingOnlyCacheKeepsCookies() async throws {
        await seedThreeHosts()
        await client.remove(kinds: [.cache], since: .distantPast)
        let sites = try await client.records()
        XCTAssertEqual(sites.count, 2)
        await client.remove(records: sites, kinds: [.cache])
        let left = try await client.records()
        XCTAssertEqual(left.count, 2)
        XCTAssertEqual(left.map(\.kinds), [[.cookies], [.cookies]])
    }

    func testRemoveWithNoKindsOrRecordsDoesNothing() async throws {
        await seedThreeHosts()
        let sites = try await client.records()
        await client.remove(records: sites, kinds: [])
        await client.remove(records: [], kinds: [.cookies])
        await client.remove(kinds: [], since: .distantPast)
        let left = try await client.records()
        XCTAssertEqual(left.count, 2)
    }

    /// What "modified since" removes: a cookie counts as modified when it was set, so a date after it removes
    /// nothing and a date before it removes it. WebKit decides this per type; this pins it for cookies.
    func testRemoveSinceDateRemovesOnlyDataModifiedAfterIt() async throws {
        await seedThreeHosts()
        await client.remove(kinds: [.cookies], since: Date().addingTimeInterval(3600))
        let kept = try await client.records()
        XCTAssertEqual(kept.count, 2)
        await client.remove(kinds: [.cookies], since: Date().addingTimeInterval(-3600))
        let gone = try await client.records()
        XCTAssertEqual(gone, [])
    }

    func testAllTimeRemovesEveryKind() async throws {
        await seedThreeHosts()
        await client.remove(kinds: Set(WebsiteDataKind.allCases), since: .distantPast)
        let gone = try await client.records()
        XCTAssertEqual(gone, [])
    }

    // MARK: Mapping

    func testWebKitTypesMapToKinds() {
        let site = WebsiteDataSite(name: "a.com", webKitTypes: [
            WKWebsiteDataTypeCookies, WKWebsiteDataTypeIndexedDBDatabases, WKWebsiteDataTypeMemoryCache,
        ])
        XCTAssertEqual(site.kinds, [.cookies, .siteStorage, .cache])
        XCTAssertEqual(WebsiteDataSite(name: "b.com", webKitTypes: [WKWebsiteDataTypeLocalStorage]).kinds, [.siteStorage])
        XCTAssertEqual(WebsiteDataSite(name: "d.com", webKitTypes: [WKWebsiteDataTypeFetchCache, WKWebsiteDataTypeMediaKeys]).kinds, [.siteStorage])
        XCTAssertEqual(WebsiteDataSite(name: "c.com", webKitTypes: ["unknown"]).kinds, [])
    }

    func testKindsMapToDisjointWebKitTypes() {
        XCTAssertEqual(WebsiteDataKind.webKitTypes(for: []), [])
        XCTAssertEqual(WebsiteDataKind.webKitTypes(for: [.cache]), [WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache])
        let all = WebsiteDataKind.allCases.reduce(0) { $0 + $1.webKitTypes.count }
        XCTAssertEqual(WebsiteDataKind.webKitTypes(for: Set(WebsiteDataKind.allCases)).count, all)
        XCTAssertEqual(WebsiteDataKind.webKitTypes(for: Set(WebsiteDataKind.allCases)), WKWebsiteDataStore.allWebsiteDataTypes())
    }

    // MARK: Agent cookie read

    private func makeApp(direct: Bool) async -> AppModel {
        await setCookie("forum.example.com")
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        let app = AppModel(
            store: PersistentStore(fileURL: folder.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            browser: ForumBrowserModel(websiteDataStore: store, startsUnloaded: true),
            workspaceDirectory: folder.appendingPathComponent("Documents", isDirectory: true)
        )
        app.usesDirectForumRequests = direct
        return app
    }

    /// Direct requests send no cookies, so the agent's cookie read (after every tool call, to redact them) asks WebKit for none.
    func testDirectRequestsReadNoCookiesFromTheWebViewStore() async {
        let app = await makeApp(direct: true)
        let cookies = await app.agentHTTPClient.environment.cookies()
        XCTAssertEqual(cookies, [])
    }

    /// Normal browsing still reads the store, so redaction and `http_request` see the signed-in cookies.
    func testNormalBrowsingStillReadsTheWebViewStoreCookies() async {
        let app = await makeApp(direct: false)
        let cookies = await app.agentHTTPClient.environment.cookies()
        XCTAssertEqual(cookies.map(\.name), ["sid"])
    }
}
