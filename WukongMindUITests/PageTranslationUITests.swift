import XCTest

/// Translate in the page menu, with a fake translator (the Simulator has no translation languages). What is replaced:
/// `PageTranslationTests`.
final class PageTranslationUITests: DCUITestCase {
    private static let words = [
        "Der alte Hafen": "The old harbour",
        "Die Fähre fährt jeden Morgen um acht Uhr hinaus auf das Meer, und am Abend kommt sie mit den Fischern zurück.":
            "The ferry goes out to sea every morning at eight, and comes back with the fishermen in the evening.",
        "Weiter zum Markt": "On to the market",
        "Der Markt": "The market",
        "Auf dem Markt gibt es jeden Samstag frischen Fisch, warmes Brot und viele Blumen aus den Gärten der Umgebung.":
            "Every Saturday the market has fresh fish, warm bread and many flowers from the gardens nearby."
    ]

    private func open(_ server: FixtureWordPressServer, fake: String, _ extra: [String] = []) throws -> XCUIApplication {
        let words = String(decoding: try JSONEncoder().encode(Self.words), as: UTF8.self)
        return launch(["-dc-open", server.baseURL + "/hafen/", "-dc-fake-translation", fake, "-dc-fake-translations", words] + extra)
    }

    func testTranslateTheNextPageAndShowOriginal() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = try open(server, fake: "installed")
        XCTAssertTrue(waitOrDump(app.webViews.staticTexts["Der alte Hafen"].firstMatch, timeout: Self.webKitLimit, in: app))
        openForumMenu(in: app)
        let translate = app.buttons["Translate to English"].firstMatch
        XCTAssertTrue(waitOrDump(translate, timeout: 20, in: app), "The menu has no Translate row.")
        XCTAssertTrue(app.buttons["Other languages"].firstMatch.exists)
        capture("translate-menu")
        translate.tap()
        XCTAssertTrue(waitOrDump(app.webViews.staticTexts["The old harbour"].firstMatch, timeout: Self.webKitLimit, in: app), "The page is not translated.")
        XCTAssertTrue(waitOrDump(app.buttons["Show original"].firstMatch, timeout: 15, in: app), "No message.")
        capture("translate-page")
        app.webViews.links["On to the market"].firstMatch.tap()
        XCTAssertTrue(waitOrDump(app.webViews.staticTexts["The market"].firstMatch, timeout: Self.webKitLimit, in: app), "The next page is not translated.")
        openForumMenu(in: app)
        let original = app.collectionViews.buttons["Show original"].firstMatch
        XCTAssertTrue(waitOrDump(original, timeout: 20, in: app), "The menu has no Show original row.")
        capture("translate-menu-on")
        original.tap()
        XCTAssertTrue(waitOrDump(app.webViews.staticTexts["Der Markt"].firstMatch, timeout: Self.webKitLimit, in: app), "The original is not back.")
        // The page before was translated when it was left: Back must not bring that up again.
        openForumMenu(in: app)
        app.buttons["Back"].firstMatch.tap()
        XCTAssertTrue(waitOrDump(app.webViews.staticTexts["Der alte Hafen"].firstMatch, timeout: Self.webKitLimit, in: app), "Back shows a translation.")
    }

    func testAnUnsupportedLanguageSaysSo() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = try open(server, fake: "unsupported")
        XCTAssertTrue(waitOrDump(app.webViews.staticTexts["Der alte Hafen"].firstMatch, timeout: Self.webKitLimit, in: app))
        openForumMenu(in: app)
        let translate = app.buttons["Translate to English"].firstMatch
        XCTAssertTrue(waitOrDump(translate, timeout: 20, in: app), "The menu has no Translate row.")
        translate.tap()
        XCTAssertTrue(waitOrDump(app.staticTexts["Translating from German to English isn’t available on this device."].firstMatch, timeout: 15, in: app), "No message.")
        XCTAssertTrue(app.webViews.staticTexts["Der alte Hafen"].firstMatch.exists)
    }
}
