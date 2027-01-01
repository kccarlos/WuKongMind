import XCTest
@testable import WukongMind

/// Checks the String Catalogs in the source tree (the built app only has the
/// compiled .strings files): every string is translated into Simplified and
/// Traditional Chinese, format specifiers agree, and counts have plural
/// variations. `scripts/i18n/check-catalogs.py` reports the same problems
/// from the command line; see docs/DEVELOPMENT.md#localization.
final class LocalizationCatalogTests: XCTestCase {
    private static let languages = ["zh-Hans", "zh-Hant"]
    private static let catalogPaths = [
        "WukongMind/Localizable.xcstrings",
        "WukongMind/InfoPlist.xcstrings",
        "WukongMind/AppShortcuts.xcstrings",
        "WukongMindShare/Localizable.xcstrings",
        "WukongMindShare/InfoPlist.xcstrings",
        "WukongMindWidgets/Localizable.xcstrings"
    ]

    /// The repository root, from this file's compile-time path.
    private static var repositoryRoot: URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    }

    private struct Catalog {
        var path: String
        var strings: [String: [String: Any]]
    }

    private func catalogs() throws -> [Catalog] {
        try Self.catalogPaths.map { path in
            let url = Self.repositoryRoot.appendingPathComponent(path)
            guard FileManager.default.fileExists(atPath: url.path) else {
                throw XCTSkip("Source catalogs aren't reachable from this test run (\(path)).")
            }
            let json = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
            XCTAssertEqual(json?["sourceLanguage"] as? String, "en", path)
            return Catalog(path: path, strings: json?["strings"] as? [String: [String: Any]] ?? [:])
        }
    }

    /// Every string unit of a localization: the plain one, or each plural /
    /// device case.
    private func units(_ localization: Any?) -> [[String: Any]] {
        guard let localization = localization as? [String: Any] else { return [] }
        var result: [[String: Any]] = []
        if let unit = localization["stringUnit"] as? [String: Any] { result.append(unit) }
        for variation in (localization["variations"] as? [String: [String: Any]] ?? [:]).values {
            for variationCase in variation.values { result += units(variationCase) }
        }
        return result
    }

    private func pluralCases(_ localization: Any?) -> Set<String>? {
        guard let variations = (localization as? [String: Any])?["variations"] as? [String: Any],
              let plural = variations["plural"] as? [String: Any] else { return nil }
        return Set(plural.keys)
    }

    /// Format specifiers without positional indices, sorted: "%1$@ · %2$lld"
    /// → ["%@", "%lld"]. Translations may reorder arguments.
    static func specifiers(_ text: String) -> [String] {
        let pattern = #"%(?:\d+\$)?(?:ll|l|h)?[@dDuUxXoOfeEgGcCsSaAp]"#
        let cleaned = text.replacingOccurrences(of: "%%", with: "")
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return [] }
        let range = NSRange(cleaned.startIndex..., in: cleaned)
        return regex.matches(in: cleaned, range: range).compactMap { match in
            Range(match.range, in: cleaned).map {
                String(cleaned[$0]).replacingOccurrences(of: #"\d+\$"#, with: "", options: .regularExpression)
            }
        }.sorted()
    }

    private func translatableEntries(_ catalog: Catalog) -> [(String, [String: Any])] {
        catalog.strings.filter { $0.value["shouldTranslate"] as? Bool != false }.sorted { $0.key < $1.key }
    }

    // MARK: (a) Complete

    func testEveryStringIsTranslatedIntoBothChineseScripts() throws {
        for catalog in try catalogs() {
            XCTAssertFalse(catalog.strings.isEmpty, "\(catalog.path) is empty")
            for (key, entry) in catalog.strings {
                let state = entry["extractionState"] as? String
                XCTAssertNotEqual(state, "stale", "\(catalog.path): \(key.debugDescription) is no longer in the code; run scripts/i18n/sync-catalogs.sh")
            }
            for (key, entry) in translatableEntries(catalog) {
                let localizations = entry["localizations"] as? [String: Any] ?? [:]
                for language in Self.languages {
                    let found = units(localizations[language])
                    XCTAssertFalse(found.isEmpty, "\(catalog.path): \(key.debugDescription) has no \(language) translation")
                    for unit in found {
                        XCTAssertEqual(unit["state"] as? String, "translated",
                                       "\(catalog.path): \(key.debugDescription) [\(language)] isn't marked translated")
                        XCTAssertFalse((unit["value"] as? String ?? "").isEmpty,
                                       "\(catalog.path): \(key.debugDescription) [\(language)] is empty")
                    }
                }
            }
        }
    }

    // MARK: (b) Format specifiers

    func testFormatSpecifiersMatchEnglish() throws {
        for catalog in try catalogs() {
            for (key, entry) in translatableEntries(catalog) {
                let localizations = entry["localizations"] as? [String: Any] ?? [:]
                let englishValues = units(localizations["en"]).compactMap { $0["value"] as? String }
                let expected = Self.specifiers(englishValues.last ?? key)
                // A key with its own English value may be an identifier
                // ("forumPill.prefixAndName"); otherwise the value keeps the
                // key's specifiers.
                if englishValues.isEmpty || key.contains("%") {
                    XCTAssertEqual(Self.specifiers(key), expected,
                                   "\(catalog.path): English value of \(key.debugDescription) changes its specifiers")
                }
                for language in Self.languages {
                    for unit in units(localizations[language]) {
                        let value = unit["value"] as? String ?? ""
                        XCTAssertEqual(Self.specifiers(value), expected,
                                       "\(catalog.path): \(key.debugDescription) [\(language)] = \(value.debugDescription)")
                    }
                }
            }
        }
    }

    // MARK: (c) Plurals

    /// Keys whose count governs an English noun ("%lld posts", "Read %lld
    /// posts", "%lld new replies in a watched topic.").
    private static let countedNoun = try! NSRegularExpression(
        pattern: #"%(?:\d+\$)?lld (?:new |newer |chat |saved |synced |pinned |middle )?(?:posts|topics|steps|forums|messages|sources|items|replies|models|lines|points)\b"#
    )

    func testCountsHavePluralVariations() throws {
        var checked = 0
        for catalog in try catalogs() {
            for (key, entry) in translatableEntries(catalog) {
                let localizations = entry["localizations"] as? [String: Any] ?? [:]
                let englishPlural = pluralCases(localizations["en"])
                let range = NSRange(key.startIndex..., in: key)
                if Self.countedNoun.firstMatch(in: key, range: range) != nil {
                    checked += 1
                    XCTAssertEqual(englishPlural, ["one", "other"],
                                   "\(catalog.path): \(key.debugDescription) needs English one/other plural variations")
                }
                guard englishPlural != nil else { continue }
                for language in Self.languages {
                    // Chinese has a single plural category: "other" (or a
                    // plain string).
                    let cases = pluralCases(localizations[language])
                    XCTAssertTrue(cases == nil ? !units(localizations[language]).isEmpty : cases!.contains("other"),
                                  "\(catalog.path): \(key.debugDescription) [\(language)] lacks the plural \"other\" case")
                }
            }
        }
        XCTAssertGreaterThan(checked, 10, "expected the count keys to be found")
    }

    func testTheBuiltAppHasBothChineseLocalizations() {
        let localizations = Set(Bundle.main.localizations)
        XCTAssertTrue(localizations.isSuperset(of: ["en", "zh-Hans", "zh-Hant"]), "\(localizations)")
        XCTAssertEqual(Bundle.main.developmentLocalization, "en")
    }

    func testEnglishPluralsResolveThroughTheCatalog() throws {
        guard AppLanguage.current == "en" else { throw XCTSkip("The test host isn't running in English.") }
        XCTAssertEqual(String(localized: "\(1) posts"), "1 post")
        XCTAssertEqual(String(localized: "\(3) posts"), "3 posts")
        XCTAssertEqual(String(localized: "Read \(1) posts"), "Read 1 post")
    }

    func testChineseTranslationsResolveFromTheBundle() throws {
        let footerKey = "WukongMind works with %@ sites. It is an independent app and is not affiliated with or endorsed by Civilized Discourse Construction Kit, Inc. Discourse is a trademark of its respective owner."
        for (language, expected, expectedAppLanguage, expectedFooter) in [
            ("zh-Hans", "站点", "应用语言（%@）", "WukongMind 适用于 %@ 网站。它是一款独立 App，与 Civilized Discourse Construction Kit, Inc. 无关联，也未获其认可。Discourse 是其各自所有者的商标。"),
            ("zh-Hant", "網站", "應用語言（%@）", "WukongMind 適用於 %@ 網站。它是一款獨立 App，與 Civilized Discourse Construction Kit, Inc. 無關聯，也未獲其認可。Discourse 是其各自所有者的商標。")
        ] {
            let path = try XCTUnwrap(Bundle.main.path(forResource: language, ofType: "lproj"))
            let bundle = try XCTUnwrap(Bundle(path: path))
            XCTAssertEqual(bundle.localizedString(forKey: "Sites", value: nil, table: nil), expected)
            // The page menu and the Scripts page once showed these in English.
            for key in ["Find on Page", "Scripts for this site", "Not learned", "Lets Siri suggest forum topics you read"] {
                XCTAssertNotEqual(bundle.localizedString(forKey: key, value: nil, table: nil), key, language)
            }
            XCTAssertEqual(bundle.localizedString(forKey: "App language (%@)", value: nil, table: nil), expectedAppLanguage)
            XCTAssertEqual(bundle.localizedString(forKey: footerKey, value: nil, table: nil), expectedFooter)
        }
        if AppLanguage.current == "en" {
            XCTAssertEqual(
                String(localized: "WukongMind works with \(SiteRecognizers.platformNames()) sites. It is an independent app and is not affiliated with or endorsed by Civilized Discourse Construction Kit, Inc. Discourse is a trademark of its respective owner."),
                "WukongMind works with Discourse, WordPress, and Hacker News sites. It is an independent app and is not affiliated with or endorsed by Civilized Discourse Construction Kit, Inc. Discourse is a trademark of its respective owner."
            )
        }
    }

    // MARK: Siri phrases and intent placeholders

    /// `${applicationName}` / `${forum}`: App Intents placeholders survive
    /// translation, and every Siri phrase names the app in every language.
    func testIntentPlaceholdersAreKeptAndPhrasesNameTheApp() throws {
        func placeholders(_ text: String) -> [String] {
            let regex = try! NSRegularExpression(pattern: #"\$\{[A-Za-z]+\}"#)
            return regex.matches(in: text, range: NSRange(text.startIndex..., in: text))
                .compactMap { Range($0.range, in: text).map { String(text[$0]) } }.sorted()
        }
        var phrases = 0
        for catalog in try catalogs() {
            for (key, entry) in translatableEntries(catalog) where key.contains("${") {
                let localizations = entry["localizations"] as? [String: Any] ?? [:]
                for language in Self.languages {
                    for unit in units(localizations[language]) {
                        let value = unit["value"] as? String ?? ""
                        XCTAssertEqual(placeholders(value), placeholders(key), "\(catalog.path): \(key) [\(language)] = \(value)")
                    }
                }
                if catalog.path.hasSuffix("AppShortcuts.xcstrings") {
                    phrases += 1
                    XCTAssertTrue(key.contains("${applicationName}"), key)
                }
            }
        }
        XCTAssertEqual(phrases, 12)
    }

    func testSiriPhrasesResolveInChineseFromTheBundle() throws {
        for (language, expected) in [("zh-Hans", "和${applicationName}聊天"), ("zh-Hant", "和${applicationName}聊天")] {
            let path = try XCTUnwrap(Bundle.main.path(forResource: language, ofType: "lproj"))
            let bundle = try XCTUnwrap(Bundle(path: path))
            XCTAssertEqual(bundle.localizedString(forKey: "Talk to ${applicationName}", value: nil, table: "AppShortcuts"), expected)
            XCTAssertNotEqual(bundle.localizedString(forKey: "Summarize Link", value: nil, table: nil), "Summarize Link")
        }
    }

    // MARK: AI answer language

    func testAnswersFollowTheAppLanguage() {
        // English: unchanged behavior (summaries follow the discussion,
        // chat follows the question).
        XCTAssertTrue(PromptBuilder.summarySystem(custom: "", discussion: DiscourseAdapter().discussion, appLanguage: "en").contains("same language as the discussion"))
        XCTAssertTrue(PromptBuilder.chatSystem(custom: "", source: "s", summary: "", discussion: DiscourseAdapter().discussion, appLanguage: "en")
            .contains("same language as the user's question"))
        // Chinese app: answers default to the app's language; prompts stay English.
        let hans = PromptBuilder.summarySystem(custom: "", discussion: DiscourseAdapter().discussion, appLanguage: "zh-Hans")
        XCTAssertTrue(hans.contains("Respond in Simplified Chinese"))
        XCTAssertTrue(hans.contains("Discourse forum discussion"))
        XCTAssertTrue(PromptBuilder.chatSystem(custom: "", source: "s", summary: "", discussion: DiscourseAdapter().discussion, appLanguage: "zh-Hant")
            .contains("Respond in Traditional Chinese"))
        XCTAssertTrue(PromptBuilder.questionLanguageInstruction(appLanguage: "zh-Hant")
            .contains("unless the user writes in another language"))
    }
}
