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
