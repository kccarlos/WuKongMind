import Network
import UIKit
import WebKit
import XCTest
@testable import WukongMind

final class LinkPolicyTests: XCTestCase {
    private func nav(
        _ url: String, main: Bool = true, tapped: Bool = true, method: String? = "GET", page: String? = nil
    ) -> LinkPolicy.Navigation {
        .init(url: URL(string: url)!, targetIsMainFrame: main, isLinkActivated: tapped, httpMethod: method, pageHost: page)
    }

    func testTappedHTTPSLinkLoadsInPlaceByDefault() {
        XCTAssertEqual(LinkPolicy.decide(nav("https://x.com/home"), settings: .init()), .reloadInPlace)
    }

    func testTypedOrScriptNavigationIsAllowed() {
        XCTAssertEqual(LinkPolicy.decide(nav("https://x.com", tapped: false), settings: .init()), .allow)
    }

    func testFormPostSubFrameAndNonMainFrameAreLeftAlone() {
        XCTAssertEqual(LinkPolicy.decide(nav("https://x.com", method: "POST"), settings: .init()), .allow)
        XCTAssertEqual(LinkPolicy.decide(nav("https://x.com", main: false), settings: .init()), .allow)
    }

    func testGlobalSettingAllowsAppLinks() {
        let on = LinkSettings(openInApps: true)
        XCTAssertEqual(LinkPolicy.decide(nav("https://x.com/home"), settings: on), .allow)
    }

    func testSiteOverrideBeatsGlobalAndMatchesSubdomains() {
        let off = LinkSettings(openInApps: false, siteOverrides: ["x.com": true])
        XCTAssertEqual(LinkPolicy.decide(nav("https://www.x.com/a"), settings: off), .allow)
        XCTAssertEqual(LinkPolicy.decide(nav("https://mobile.x.com/a"), settings: off), .allow)
        XCTAssertEqual(LinkPolicy.decide(nav("https://example.com/a"), settings: off), .reloadInPlace)
        let on = LinkSettings(openInApps: true, siteOverrides: ["x.com": false])
        XCTAssertEqual(LinkPolicy.decide(nav("https://x.com/a"), settings: on), .reloadInPlace)
        XCTAssertEqual(LinkPolicy.decide(nav("https://other.org/a"), settings: on), .allow)
    }

    func testAppSchemeAlwaysPromptsUnlessTappedWithSettingOn() {
        let url = URL(string: "twitter://timeline")!
        XCTAssertEqual(LinkPolicy.decide(nav("twitter://timeline", tapped: false), settings: .init()), .promptOpenApp(url))
        XCTAssertEqual(LinkPolicy.decide(nav("twitter://timeline"), settings: .init()), .promptOpenApp(url))
        XCTAssertEqual(LinkPolicy.decide(nav("twitter://timeline", tapped: false), settings: .init(openInApps: true)), .promptOpenApp(url))
        XCTAssertEqual(LinkPolicy.decide(nav("twitter://timeline"), settings: .init(openInApps: true)), .openExternally(url))
    }

    func testSystemSchemesAndInPageSchemes() {
        let mail = URL(string: "mailto:a@b.c")!
        XCTAssertEqual(LinkPolicy.decide(nav("mailto:a@b.c"), settings: .init()), .openExternally(mail))
        XCTAssertEqual(LinkPolicy.decide(nav("mailto:a@b.c", tapped: false), settings: .init()), .cancel)
        XCTAssertEqual(LinkPolicy.decide(nav("about:blank", tapped: false), settings: .init()), .allow)
        XCTAssertEqual(LinkPolicy.decide(nav("javascript:void(0)"), settings: .init()), .cancel)
    }

    func testSafariHandoffSchemeLoadsTheWebURL() {
        XCTAssertEqual(
            LinkPolicy.decide(nav("x-safari-https://x.com/a?b=1", tapped: false), settings: .init()),
            .loadWebURL(URL(string: "https://x.com/a?b=1")!)
        )
    }

    func testHandoffAndUntappedAppSchemeFromSubframeAreCancelled() {
        XCTAssertEqual(LinkPolicy.decide(nav("x-safari-https://evil.example", main: false, tapped: false), settings: .init()), .cancel)
        XCTAssertEqual(LinkPolicy.decide(nav("twitter://x", main: false, tapped: false), settings: .init()), .cancel)
    }

    func testPageHostOverrideAppliesToHTTPSAndAppSchemes() {
        let url = URL(string: "twitter://timeline")!
        let globalOnSiteOff = LinkSettings(openInApps: true, siteOverrides: ["x.com": false])
        XCTAssertEqual(LinkPolicy.decide(nav("twitter://timeline", page: "x.com"), settings: globalOnSiteOff), .promptOpenApp(url))
        XCTAssertEqual(LinkPolicy.decide(nav("https://x.com/a", page: "x.com"), settings: globalOnSiteOff), .reloadInPlace)
        let globalOffSiteOn = LinkSettings(openInApps: false, siteOverrides: ["x.com": true])
        XCTAssertEqual(LinkPolicy.decide(nav("twitter://timeline", page: "www.x.com"), settings: globalOffSiteOn), .openExternally(url))
        XCTAssertEqual(LinkPolicy.decide(nav("https://t.co/a", page: "x.com"), settings: globalOffSiteOn), .allow)
    }

    func testUserAgentLooksLikeSafari() {
        let os = OperatingSystemVersion(majorVersion: 26, minorVersion: 1, patchVersion: 0)
        let phone = LinkPolicy.userAgent(osVersion: os, isPad: false)
        XCTAssertTrue(phone.contains("iPhone; CPU iPhone OS 26_1"))
        XCTAssertTrue(phone.contains("Version/26.1 Mobile/15E148 Safari/"))
        let pad = LinkPolicy.userAgent(osVersion: os, isPad: true)
        XCTAssertTrue(pad.contains("Macintosh") && pad.contains("Version/26.1 Safari/"))
    }

    func testOverrideMatchingGlobalIsCleared() {
        var settings = AppSettings()
        settings.appLinkSiteOverrides["x.com"] = true
        XCTAssertEqual(settings.appLinkSiteOverrides.count, 1)
        let decoded = try? JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(settings))
        XCTAssertEqual(decoded?.appLinkSiteOverrides, ["x.com": true])
        XCTAssertEqual(decoded?.openLinksInApps, false)
    }

    // MARK: - Per-site view (desktop site, text size)

    private func policy(_ overrides: [String: SiteView], isPad: Bool = false) -> SiteViewPolicy {
        SiteViewPolicy(overrides: overrides, isPad: isPad)
    }

    func testSiteViewHostWalkExactWwwSubdomainAndNoHost() {
        let flip = SiteView(flipsContentMode: true)
        let p = policy(["example.com": flip, "m.example.com": SiteView(textPercent: 150)])
        XCTAssertEqual(p.view(forHost: "example.com").contentMode, .desktop)
        XCTAssertEqual(p.view(forHost: "WWW.Example.com").contentMode, .desktop)
        XCTAssertEqual(p.view(forHost: "a.b.example.com").contentMode, .desktop, "parent covers deep subdomains")
        // A setting on the subdomain wins over the parent's.
        XCTAssertEqual(p.view(forHost: "m.example.com").pageZoom, 1.5)
        XCTAssertEqual(p.view(forHost: "m.example.com").contentMode, .mobile)
        // Unrelated host, nil, and an empty host get the defaults.
        for host in ["other.com", nil, ""] as [String?] {
            XCTAssertEqual(p.view(forHost: host), policy([:]).view(forHost: "x.com"))
        }
        XCTAssertEqual(p.view(forHost: "x.com").contentMode, .recommended)
        XCTAssertEqual(p.view(forHost: "x.com").pageZoom, 1)
    }

    func testSiteViewIPadFlipsTheDefault() {
        let flip = ["x.com": SiteView(flipsContentMode: true)]
        let phone = policy(flip).view(forHost: "x.com")
        XCTAssertEqual(phone.contentMode, .desktop)
        XCTAssertEqual(phone.userAgent, LinkPolicy.userAgent(isPad: true))
        let pad = policy(flip, isPad: true).view(forHost: "x.com")
        XCTAssertEqual(pad.contentMode, .mobile)
        XCTAssertEqual(pad.userAgent, LinkPolicy.userAgent(isPad: false))
        // Text only: the device's own layout and user agent, set explicitly.
        let text = ["x.com": SiteView(textPercent: 125)]
        XCTAssertEqual(policy(text).view(forHost: "x.com").contentMode, .mobile)
        XCTAssertEqual(policy(text, isPad: true).view(forHost: "x.com").contentMode, .desktop)
        XCTAssertEqual(policy(text).view(forHost: "x.com").pageZoom, 1.25)
    }

    /// An app on its own empty state file: `AppModel()` reads and writes the simulator's real saved state, which a UI test
    /// that set a text size on a loopback host leaves behind.
    @MainActor
    private func isolatedApp() -> AppModel {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("LinkPolicyTests-\(UUID().uuidString).json")
        addTeardownBlock { try? FileManager.default.removeItem(at: file) }
        return AppModel(store: PersistentStore(fileURL: file, keys: InMemoryProviderKeyStore()))
    }

    @MainActor
    func testSiteViewSettersRemoveTheEntryAtDefaults() {
        let app = isolatedApp()
        let url = URL(string: "https://www.example.com/a")
        app.setDesktop(true, on: url, isPad: false)
        app.setTextPercent(150, on: url)
        XCTAssertEqual(app.settings.siteViewOverrides, ["example.com": SiteView(flipsContentMode: true, textPercent: 150)])
        XCTAssertEqual(app.siteView(for: url), SiteView(flipsContentMode: true, textPercent: 150))
        app.setTextPercent(100, on: url)
        XCTAssertEqual(app.settings.siteViewOverrides.count, 1)
        app.setDesktop(false, on: url, isPad: false)
        XCTAssertTrue(app.settings.siteViewOverrides.isEmpty)
        // iPad: "mobile" is the flipped one.
        app.setDesktop(false, on: url, isPad: true)
        XCTAssertEqual(app.settings.siteViewOverrides["example.com"]?.flipsContentMode, true)
        app.setDesktop(true, on: url, isPad: true)
        XCTAssertTrue(app.settings.siteViewOverrides.isEmpty)
    }

    @MainActor
    func testSiteViewSubdomainEditsStartFromTheInheritedEntry() {
        let app = isolatedApp()
        app.settings.siteViewOverrides["example.com"] = SiteView(flipsContentMode: true)
        let sub = URL(string: "https://m.example.com")
        app.setTextPercent(200, on: sub)
        XCTAssertEqual(app.settings.siteViewOverrides["m.example.com"], SiteView(flipsContentMode: true, textPercent: 200))
        XCTAssertEqual(app.settings.siteViewOverrides["example.com"], SiteView(flipsContentMode: true))
        // Going back to the default on the subdomain must not fall back to the parent's flip.
        app.setTextPercent(100, on: sub)
        app.setDesktop(false, on: sub, isPad: false)
        XCTAssertEqual(app.settings.siteViewOverrides["m.example.com"], SiteView())
        XCTAssertEqual(app.siteView(for: sub), SiteView())
    }

    @MainActor
    func testSiteViewTextPercentClampsToNearestPresetAndIgnoresNoHost() {
        let app = isolatedApp()
        let url = URL(string: "https://x.com")
        for (given, stored) in [(1, 50), (130, 125), (140, 150), (9999, 300), (-5, 50)] {
            app.setTextPercent(given, on: url)
            XCTAssertEqual(app.siteView(for: url).textPercent, stored, "\(given)")
        }
        for noHost in [nil, URL(string: "about:blank")] {
            app.setTextPercent(150, on: noHost)
            app.setDesktop(true, on: noHost, isPad: false)
            XCTAssertEqual(app.siteView(for: noHost), SiteView())
        }
        XCTAssertEqual(app.settings.siteViewOverrides.keys.sorted(), ["x.com"])
    }

    func testSiteViewOldStateLoadsAndRoundTrips() throws {
        let old = try JSONDecoder().decode(AppSettings.self, from: Data("{}".utf8))
        XCTAssertEqual(old.siteViewOverrides, [:])
        var settings = AppSettings()
        settings.siteViewOverrides["x.com"] = SiteView(flipsContentMode: true, textPercent: 175)
        let decoded = try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(settings))
        XCTAssertEqual(decoded.siteViewOverrides, ["x.com": SiteView(flipsContentMode: true, textPercent: 175)])
    }

    // MARK: - Settings › Sites with their own setting

    func testSiteSettingRowsJoinBothDictionariesOneRowPerHost() {
        var settings = AppSettings()
        settings.appLinkSiteOverrides = ["b.com": true, "both.com": false]
        settings.siteViewOverrides = [
            "a.com": SiteView(textPercent: 125),
            "both.com": SiteView(flipsContentMode: true, textPercent: 150),
        ]
        let rows = settings.siteSettingRows(isPad: false)
        XCTAssertEqual(rows.map(\.host), ["a.com", "b.com", "both.com"])
        XCTAssertEqual(rows.map(\.summary), [
            "Text 125%", "Opens apps", "Stays in WukongMind · Desktop site · Text 150%",
        ])
    }

    func testSiteSettingRowNamesTheLayoutTheSiteGets() {
        var settings = AppSettings()
        settings.siteViewOverrides = ["x.com": SiteView(flipsContentMode: true)]
        XCTAssertEqual(settings.siteSettingRows(isPad: false).map(\.summary), ["Desktop site"])
        XCTAssertEqual(settings.siteSettingRows(isPad: true).map(\.summary), ["Mobile site"])
    }

    func testSiteSettingRowsAreEmptyWithNoOverrides() {
        XCTAssertTrue(AppSettings().siteSettingRows(isPad: false).isEmpty)
        var settings = AppSettings()
        settings.siteViewOverrides = ["x.com": SiteView()]
        XCTAssertTrue(settings.siteSettingRows(isPad: false).isEmpty, "an entry at the defaults has nothing to list")
    }

    func testResetSiteSettingsClearsBothDictionariesForThatHostOnly() {
        var settings = AppSettings()
        settings.appLinkSiteOverrides = ["both.com": true, "keep.com": true]
        settings.siteViewOverrides = ["both.com": SiteView(textPercent: 150), "keep.com": SiteView(textPercent: 75)]
        settings.resetSiteSettings(forHost: "both.com")
        XCTAssertEqual(settings.appLinkSiteOverrides, ["keep.com": true])
        XCTAssertEqual(settings.siteViewOverrides, ["keep.com": SiteView(textPercent: 75)])
        settings.resetSiteSettings(forHost: "keep.com")
        XCTAssertTrue(settings.siteSettingRows(isPad: false).isEmpty)
    }

    @MainActor
    func testSettingsResetClearsPerSiteViews() {
        let app = AppModel()
        app.settings.siteViewOverrides = ["x.com": SiteView(textPercent: 150)]
        app.resetSettings()
        XCTAssertTrue(app.settings.siteViewOverrides.isEmpty)
    }
}

/// A site's layout and text size on real navigations of a web view (design-desktop-site-text-size.md §5):
/// the user agent a loopback server sees, and the page's zoom. 127.0.0.1 has a setting, localhost has none.
@MainActor
final class SiteViewWiringTests: XCTestCase {
    private var server: UserAgentServer!
    private var browser: ForumBrowserModel!
    private var window: UIWindow!
    private var directory: URL!

    override func setUp() async throws {
        try await super.setUp()
        server = try UserAgentServer()
        try await server.start()
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("SiteView-\(UUID().uuidString)")
        browser = ForumBrowserModel(
            contentRules: ContentRuleLibrary(store: nil, directory: nil),
            websiteDataStore: WKWebsiteDataStore.nonPersistent()
        )
        browser.downloadFolder = directory.appendingPathComponent("Downloads")
        browser.downloadStore = DownloadStore(fileURL: directory.appendingPathComponent("downloads.json"))
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        window = scene.map(UIWindow.init(windowScene:)) ?? UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        let root = UIViewController()
        browser.webView.frame = window.bounds
        root.view.addSubview(browser.webView)
        window.rootViewController = root
        window.makeKeyAndVisible()
    }

    override func tearDown() async throws {
        browser.stopLoading()
        browser.webView.removeFromSuperview()
        window.isHidden = true
        window = nil
        browser = nil
        server.stop()
        server = nil
        try? FileManager.default.removeItem(at: directory)
        try await super.tearDown()
    }

    func testEachNavigationTakesItsSitesUserAgentAndTextSize() async throws {
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        browser.linkSettings.siteViewOverrides = ["127.0.0.1": SiteView(flipsContentMode: true, textPercent: 150)]

        // A redirect from a site without a setting to one with it.
        browser.load(server.url("localhost", "/redirect"))
        try await arrive("127.0.0.1", zoom: 1.5)
        XCTAssertEqual(server.agent("localhost", "/redirect").contains("Macintosh"), isPad, "no setting: the device's own")
        XCTAssertEqual(server.agent("127.0.0.1", "/page").contains("Macintosh"), !isPad, "the redirect target's setting")

        // The very first request of a navigation carries it, and a site without a setting does not.
        browser.load(server.url("localhost", "/page"))
        try await arrive("localhost", zoom: 1)
        XCTAssertEqual(server.agent("localhost", "/page").contains("Macintosh"), isPad)
        browser.load(server.url("127.0.0.1", "/second"))
        try await arrive("127.0.0.1", zoom: 1.5)
        XCTAssertEqual(server.agent("127.0.0.1", "/second").contains("Macintosh"), !isPad)

        // Back restores each site's own size.
        browser.goBack()
        try await arrive("localhost", zoom: 1)
        browser.goBack()
        try await arrive("127.0.0.1", zoom: 1.5)

        // A navigation that becomes a download leaves the page's size alone.
        browser.load(server.url("localhost", "/file"))
        let saved = try await eventually { await self.browser.downloadStore.load().first?.state == .finished }
        XCTAssertTrue(saved, "the file never downloaded")
        XCTAssertEqual(browser.webView.pageZoom, 1.5)

        // A new size from the menu applies to the open page with no request.
        let requests = server.count
        browser.linkSettings.siteViewOverrides["127.0.0.1"]?.textPercent = 200
        browser.applyPageZoom()
        XCTAssertEqual(browser.webView.pageZoom, 2)
        XCTAssertEqual(server.count, requests)
    }

    private func arrive(_ host: String, zoom: CGFloat) async throws {
        let done = try await eventually {
            self.browser.webView.url?.host == host && !self.browser.webView.isLoading && self.browser.webView.pageZoom == zoom
        }
        XCTAssertTrue(done, "expected \(host) at \(zoom), got \(String(describing: browser.webView.url)) at \(browser.webView.pageZoom)")
    }

    private func eventually(_ condition: () async -> Bool) async throws -> Bool {
        let deadline = Date().addingTimeInterval(60)
        while Date() < deadline {
            if await condition() { return true }
            try await Task.sleep(for: .milliseconds(50))
        }
        return await condition()
    }
}

/// Loopback server that records each request's host and user agent.
private final class UserAgentServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "SiteViewWiringTests.server")
    private var requests: [(host: String, path: String, agent: String)] = []
    private var port: UInt16 = 0

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
    }

    var count: Int { queue.sync { requests.count } }

    func url(_ host: String, _ path: String) -> URL { URL(string: "http://\(host):\(port)\(path)")! }

    func agent(_ host: String, _ path: String) -> String {
        queue.sync { requests.last { $0.host == host && $0.path == path }?.agent ?? "" }
    }

    func start() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            nonisolated(unsafe) var resumed = false
            listener.stateUpdateHandler = { [weak self] state in
                guard !resumed, let self else { return }
                switch state {
                case .ready:
                    resumed = true
                    self.port = self.listener.port?.rawValue ?? 0
                    continuation.resume()
                case .failed(let error):
                    resumed = true
                    continuation.resume(throwing: error)
                default:
                    break
                }
            }
            listener.newConnectionHandler = { [weak self] in self?.handle($0) }
            listener.start(queue: queue)
        }
    }

    func stop() { listener.cancel() }

    private func handle(_ connection: NWConnection) {
        connection.start(queue: queue)
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, _, _ in
            guard let self, let data, let text = String(data: data, encoding: .utf8) else { return connection.cancel() }
            let lines = text.components(separatedBy: "\r\n")
            let parts = lines[0].split(separator: " ")
            let path = parts.count > 1 ? String(parts[1]) : "/"
            func header(_ name: String) -> String {
                lines.first { $0.lowercased().hasPrefix(name + ":") }.map {
                    String($0.dropFirst(name.count + 1)).trimmingCharacters(in: .whitespaces)
                } ?? ""
            }
            let host = String(header("host").split(separator: ":").first ?? "")
            self.requests.append((host, path, header("user-agent")))

            var head = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n"
            var body = "<!doctype html><title>Page</title><p>page</p>"
            if path == "/redirect" {
                head = "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:\(self.port)/page\r\n"
                body = ""
            } else if path == "/file" {
                head = "HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nContent-Disposition: attachment; filename=\"a.zip\"\r\n"
                body = "PK"
            }
            head += "Content-Length: \(body.utf8.count)\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
            connection.send(content: Data((head + body).utf8), completion: .contentProcessed { _ in connection.cancel() })
        }
    }
}
