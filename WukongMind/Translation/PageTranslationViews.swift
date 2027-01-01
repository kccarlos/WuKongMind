import SwiftUI
#if canImport(Translation)
import Translation
#endif

// MARK: - Page menu

/// "Translate to German" and the other languages, or Show Original. Nothing on a page that is in the reading language
/// already, whose language is unknown, or below iOS 18.
struct PageTranslationMenuItems: View {
    @ObservedObject var translation: PageTranslation
    let readingLanguage: String

    var body: some View {
        if let source = translation.pageLanguage,
           translation.job != nil || !ReadingLanguage.sameLanguage(source, readingLanguage) {
            Section {
                if translation.job != nil {
                    Button(action: translation.showOriginal) {
                        Label {
                            Text("Show original")
                        } icon: {
                            Image(systemName: "arrow.uturn.backward")
                        }
                    }
                    .accessibilityIdentifier("menuShowOriginalPage")
                } else {
                    Button { translation.translate(to: readingLanguage) } label: {
                        Label {
                            Text("Translate to \(ReadingLanguage.displayName(readingLanguage))", comment: "Page menu row: translates the web page in place; the placeholder is a language name")
                        } icon: {
                            Image(systemName: "translate")
                        }
                    }
                    .accessibilityIdentifier("menuTranslatePage")
                }
                Menu {
                    ForEach(others(than: source), id: \.self) { code in
                        Button(ReadingLanguage.displayName(code)) { translation.translate(to: code) }
                    }
                } label: {
                    Label {
                        Text("Other languages", comment: "Page menu row below Translate to …: a submenu with more languages to translate the web page into")
                    } icon: {
                        Image(systemName: "globe")
                    }
                }
                .accessibilityIdentifier("menuTranslatePageOther")
            }
        }
    }

    private func others(than source: String) -> [String] {
        let taken = [source, translation.job?.pair.target ?? readingLanguage]
        return ReadingLanguage.choices.filter { code in !taken.contains { ReadingLanguage.sameLanguage($0, code) } }
    }
}

// MARK: - The translator's place on screen

/// Runs the front tab's translation: Apple's translator works only inside a view that is on screen, and puts its question
/// about a language download there. Invisible; it also shows the translation's messages as toasts.
struct PageTranslationHost: View {
    let app: AppModel
    @ObservedObject var translation: PageTranslation

    var body: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .accessibilityHidden(true)
            .modifier(PageTranslationRunner(translation: translation, job: translation.job))
            .onReceive(translation.notices) { notice in
                app.presentToast(Self.toast(for: notice, showOriginal: { [weak translation] in translation?.showOriginal() }))
            }
    }

    static func toast(for notice: PageTranslation.Notice, showOriginal: @escaping @MainActor () -> Void) -> TabClosedToastState {
        let name = { (code: String) in ReadingLanguage.displayName(code) }
        switch notice {
        case .translating(let pair):
            return .init(message: String(localized: "Translating to \(name(pair.target))…", comment: "Toast while a web page is being translated; the placeholder is a language name"), symbol: "translate")
        case .needsDownload(let pair):
            return .init(
                message: String(localized: "iOS first downloads \(name(pair.source)) and \(name(pair.target)) for translation. Allow it when asked.", comment: "Toast before translating a web page when a language is missing on the device; the placeholders are language names"),
                symbol: "arrow.down.circle"
            )
        case .translated(let pair):
            return .init(
                message: String(localized: "Translated on this device to \(name(pair.target)).", comment: "Translation sheet footer; the placeholder is a language name"),
                action: .init(title: String(localized: "Show original"), run: showOriginal),
                symbol: "translate"
            )
        case .unsupported(let pair):
            return .init(
                message: String(localized: "Translating from \(name(pair.source)) to \(name(pair.target)) isn’t available on this device.", comment: "Translation error; the placeholders are language names"),
                symbol: "exclamationmark.triangle"
            )
        case .cancelled:
            return .init(message: String(localized: "The translation was cancelled. To translate, allow the language download when iOS asks."), symbol: "exclamationmark.triangle")
        case .noText:
            return .init(message: String(localized: "This page has no text to translate.", comment: "Toast after Translate on a web page without text"), symbol: "exclamationmark.triangle")
        case .failed:
            return .init(message: String(localized: "Couldn’t translate this page. It shows the original again.", comment: "Toast when the translation of a web page stopped with an error"), symbol: "exclamationmark.triangle")
        }
    }
}

private struct PageTranslationRunner: ViewModifier {
    let translation: PageTranslation
    let job: PageTranslation.Job?

    func body(content: Content) -> some View {
        #if DEBUG
        if let fake = FakePageTranslator.launched {
            content.task(id: job) { if let job { await translation.run(job, with: fake) } }
        } else {
            real(content)
        }
        #else
        real(content)
        #endif
    }

    @ViewBuilder
    private func real(_ content: Content) -> some View {
        if #available(iOS 18, *) { content.modifier(SystemRunner(translation: translation, job: job)) } else { content }
    }
}

@available(iOS 18, *)
private struct SystemRunner: ViewModifier {
    let translation: PageTranslation
    let job: PageTranslation.Job?
    @State private var configuration: TranslationSession.Configuration?

    func body(content: Content) -> some View {
        content
            .onChange(of: job, initial: true) { _, job in
                guard let job else { return configuration = nil }
                var next = TranslationSession.Configuration(
                    source: Locale.Language(identifier: job.pair.source), target: Locale.Language(identifier: job.pair.target)
                )
                // The same languages again (the next page of a site) start a new run only with a new version.
                if let current = configuration, current.source == next.source, current.target == next.target {
                    next = current
                    next.invalidate()
                }
                configuration = next
            }
            .translationTask(configuration) { session in
                guard let job = translation.job else { return }
                await translation.run(job, with: SystemPageTranslator(session: session))
            }
    }
}

enum SystemPageTranslation {
    @MainActor
    static func support(_ pair: PageTranslation.Pair) async -> PageTranslationSupport {
        #if DEBUG
        if let fake = FakePageTranslator.launched { return fake.support }
        #endif
        guard #available(iOS 18, *) else { return .unsupported }
        let status = await LanguageAvailability().status(
            from: Locale.Language(identifier: pair.source), to: Locale.Language(identifier: pair.target)
        )
        switch status {
        case .installed: return .installed
        case .supported: return .needsDownload
        default: return .unsupported
        }
    }
}

@available(iOS 18, *)
@MainActor
private struct SystemPageTranslator: PageTextTranslator {
    let session: TranslationSession

    func prepare() async throws { try await session.prepareTranslation() }

    func translate(_ texts: [String]) async throws -> [String] {
        let requests = texts.enumerated().map { TranslationSession.Request(sourceText: $1, clientIdentifier: String($0)) }
        var answers = texts
        for response in try await session.translations(from: requests) {
            if let index = response.clientIdentifier.flatMap(Int.init), answers.indices.contains(index) { answers[index] = response.targetText }
        }
        return answers
    }
}

#if DEBUG
/// UI tests and pictures: `-dc-fake-translation installed|needsDownload|unsupported|declined`. The Simulator has no
/// translation languages. Known texts come from `-dc-fake-translations` (JSON); any other gets brackets.
struct FakePageTranslator: PageTextTranslator {
    let support: PageTranslationSupport
    let isDeclined: Bool
    let known: [String: String]

    static let launched: FakePageTranslator? = {
        guard let value = OnboardingDebug.value(after: "-dc-fake-translation") else { return nil }
        let words = OnboardingDebug.value(after: "-dc-fake-translations").flatMap {
            try? JSONDecoder().decode([String: String].self, from: Data($0.utf8))
        }
        return FakePageTranslator(
            support: value == "unsupported" ? .unsupported : value == "installed" ? .installed : .needsDownload,
            isDeclined: value == "declined", known: words ?? [:]
        )
    }()

    func prepare() async throws { if isDeclined { throw CocoaError(.userCancelled) } }
    func translate(_ texts: [String]) async throws -> [String] { texts.map { known[$0] ?? "[\($0)]" } }
}
#endif
