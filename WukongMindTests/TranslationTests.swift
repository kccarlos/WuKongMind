import SwiftUI
import UIKit
import XCTest
@testable import WukongMind

/// Translation (C3): the reading language setting, when the Translate
/// button shows (NaturalLanguage detects the text's language; same
/// language or iOS 17 means no button), and how Markdown is split so a
/// translation keeps its headings, lists, tables and code. The Translation
/// framework itself needs a device, so it isn't called here.
final class TranslationTests: XCTestCase {
    private let english = "The printer kept shifting layers until the belts were tightened and the stepper current was raised a little."
    private let simplified = "打印机一直出现层偏移，直到把皮带拉紧并把步进电机的电流稍微调高之后才解决。"
    private let traditional = "印表機一直出現層偏移，直到把皮帶拉緊並把步進馬達的電流稍微調高之後才解決。"
    private let japanese = "ベルトを締めてステッピングモーターの電流を少し上げるまで、プリンターは層ずれを起こし続けました。"

    func testTheReadingLanguageDefaultsToTheAppLanguage() {
        XCTAssertEqual(ReadingLanguage.resolved("", appLanguage: "zh-Hant"), "zh-Hant")
        XCTAssertEqual(ReadingLanguage.resolved("  ", appLanguage: "en"), "en")
        XCTAssertEqual(ReadingLanguage.resolved("ja", appLanguage: "en"), "ja")
        XCTAssertEqual(AppSettings().readingLanguage, "")
        XCTAssertTrue(ReadingLanguage.choices.contains("zh-Hans"))
        XCTAssertEqual(ReadingLanguage.displayName("ja", interfaceLanguage: "en"), "Japanese")
    }

    func testLanguagesCompareByLanguageAndScript() {
        XCTAssertTrue(ReadingLanguage.sameLanguage("en", "en-GB"))
        XCTAssertTrue(ReadingLanguage.sameLanguage("pt", "pt-BR"))
        XCTAssertTrue(ReadingLanguage.sameLanguage("zh-Hant", "zh-TW"))
        XCTAssertFalse(ReadingLanguage.sameLanguage("zh-Hans", "zh-Hant"))
        XCTAssertFalse(ReadingLanguage.sameLanguage("en", "ja"))
    }

    func testTheSourceLanguageIsDetected() {
        XCTAssertEqual(ReadingLanguage.detect(english), "en")
        XCTAssertEqual(ReadingLanguage.detect(simplified), "zh-Hans")
        XCTAssertEqual(ReadingLanguage.detect(traditional), "zh-Hant")
        XCTAssertEqual(ReadingLanguage.detect(japanese), "ja")
        XCTAssertNil(ReadingLanguage.detect("12345 !!"))
    }

    func testTheButtonShowsOnlyForAnotherLanguageOnIOS18() {
        XCTAssertFalse(ReadingLanguage.offersTranslation(of: english, into: "en", isAvailable: true), "already in the reading language")
        XCTAssertFalse(ReadingLanguage.offersTranslation(of: english, into: "en-GB", isAvailable: true))
        XCTAssertTrue(ReadingLanguage.offersTranslation(of: english, into: "zh-Hans", isAvailable: true))
        XCTAssertTrue(ReadingLanguage.offersTranslation(of: simplified, into: "zh-Hant", isAvailable: true), "another script is another language")
        XCTAssertFalse(ReadingLanguage.offersTranslation(of: traditional, into: "zh-Hant", isAvailable: true))
        XCTAssertTrue(ReadingLanguage.offersTranslation(of: japanese, into: "en", isAvailable: true))
        XCTAssertFalse(ReadingLanguage.offersTranslation(of: japanese, into: "en", isAvailable: false), "iOS 17: no button")
        XCTAssertFalse(ReadingLanguage.offersTranslation(of: "", into: "en", isAvailable: true), "nothing to translate")
        XCTAssertTrue(ReadingLanguage.offersTranslation(of: "ok", into: "zh-Hans", isAvailable: true), "unsure: the system detects it")
        if #available(iOS 18, *) {
            XCTAssertTrue(ReadingLanguage.isTranslationAvailable)
        } else {
            XCTAssertFalse(ReadingLanguage.isTranslationAvailable)
        }
    }

    func testPostsAlreadyInTheReadingLanguageAreLeftOut() {
        let posts = [
            TranslationSource(id: "1", heading: "#1", text: english),
            TranslationSource(id: "2", heading: "#2", text: japanese),
            TranslationSource(id: "3", heading: "#3", text: simplified)
        ]
        XCTAssertEqual(ReadingLanguage.needingTranslation(posts, into: "en").map(\.id), ["2", "3"])
        XCTAssertEqual(ReadingLanguage.needingTranslation(Array(posts.prefix(1)), into: "en"), [], "all in English: nothing to translate")
        XCTAssertEqual(ReadingLanguage.needingTranslation(posts, into: "ko").map(\.id), ["1", "2", "3"])
    }

    func testMarkdownKeepsItsMarkersAndCode() {
        let markdown = """
        ## Gist
        - The **fix** is tightening belts.
        1. Check current
        > A quote here

        ```
        stepper_x: 40
        ```
        ---
        | Part | Value |
        |---|---|
        | Belt | 40 |
        """
        let segments = TranslationText.segments(of: markdown)
        let requests = TranslationText.requests(segments).map(\.text)
        XCTAssertEqual(requests, ["Gist", "The **fix** is tightening belts.", "Check current", "A quote here", "Part", "Value", "Belt"])

        let translated = Dictionary(uniqueKeysWithValues: TranslationText.requests(segments).map { ($0.index, "<\($0.text)>") })
        XCTAssertEqual(TranslationText.assemble(segments, translations: translated), """
        ## <Gist>
        - <The **fix** is tightening belts.>
        1. <Check current>
        > <A quote here>

        ```
        stepper_x: 40
        ```
        ---
        | <Part> | <Value> |
        |---|---|
        | <Belt> | 40 |
        """)
        XCTAssertEqual(TranslationText.assemble(segments, translations: [:]), markdown, "untranslated pieces come back as they were")
    }

    /// The answer for a text the button no longer shows arrives last, after the one for the new text:
    /// it must neither show the button for the new text nor take it away.
    @MainActor
    func testTranslateButtonCancelledDetachedTaskDoesNotWriteStaleOffersState() async throws {
        final class Shown: ObservableObject {
            @Published var text: String
            init(_ text: String) { self.text = text }
        }
        struct Host: View {
            let app: AppModel
            @ObservedObject var shown: Shown
            let detections: HeldDetections
            var body: some View {
                TranslateButton(app: app, title: "Title", text: shown.text, detectsOffer: { text, _ in await detections.detect(text) })
                    .fixedSize()
            }
        }

        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        let app = AppModel(store: store)
        app.settings.readingLanguage = "en"

        let spanish = "Esta es una discusión muy detallada en español sobre las respuestas del foro."
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let size = CGSize(width: 240, height: 80)

        // Digits need no detection; English is detected and gets no button; other Spanish text gets one.
        // A new view for each row: SwiftUI can drop a second `.task(id:)` change within one frame.
        for (next, offers) in [("12345", false), (english, false), (spanish + " Gracias.", true)] {
            let shown = Shown(spanish)
            let detections = HeldDetections()
            let window = scene.map(UIWindow.init(windowScene:)) ?? UIWindow(frame: CGRect(origin: .zero, size: size))
            window.frame = CGRect(origin: .zero, size: size)
            let host = UIHostingController(rootView: Host(app: app, shown: shown, detections: detections))
            window.rootViewController = host
            window.makeKeyAndVisible()
            defer {
                window.isHidden = true
                window.rootViewController = nil
            }
            /// Measures after the run loop has laid out and committed every change made before the call.
            @MainActor func isButtonShown() async -> Bool {
                host.view.setNeedsLayout()
                await withCheckedContinuation { committed in
                    // Runs last before the run loop sleeps, so after Core Animation's commit.
                    let observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue, false, .max) { _, _ in
                        committed.resume()
                    }
                    CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
                }
                return host.sizeThatFits(in: size).width > 30
            }

            await detections.started(spanish)
            shown.text = next
            let detected = await TranslateButton.detectOffer(of: next, into: "en")
            XCTAssertEqual(detected, offers, next)
            if next != "12345" {
                await detections.started(next)
                await detections.answer(next, detected)
            }
            let before = await isButtonShown()
            XCTAssertEqual(before, offers, "Precondition: the button for \(next)")

            await detections.answer(spanish, true)
            let after = await isButtonShown()
            XCTAssertEqual(after, offers, "The cancelled detection changed the button for \(next)")
        }
    }

    /// Holds every detection the Translate button starts until the test answers it.
    @MainActor
    private final class HeldDetections {
        private var held: [String: CheckedContinuation<Bool, Never>] = [:]
        private var onStart: [String: CheckedContinuation<Void, Never>] = [:]
        private var onAnswered: [String: CheckedContinuation<Void, Never>] = [:]

        func detect(_ text: String) async -> Bool {
            let answer = await withCheckedContinuation { continuation in
                held[text] = continuation
                onStart.removeValue(forKey: text)?.resume()
            }
            // The button uses the answer in this same main-actor turn, so the test goes on after that.
            onAnswered.removeValue(forKey: text)?.resume()
            return answer
        }

        func started(_ text: String) async {
            guard held[text] == nil else { return }
            await withCheckedContinuation { onStart[text] = $0 }
        }

        /// Returns after the button has dealt with the answer.
        func answer(_ text: String, _ offers: Bool) async {
            await withCheckedContinuation {
                onAnswered[text] = $0
                held.removeValue(forKey: text)?.resume(returning: offers)
            }
        }
    }
}
