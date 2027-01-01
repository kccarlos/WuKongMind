import Combine
import Foundation
import WebKit

// MARK: - Translate a web page in place (iOS 18+, on the device)
//
// - `PageTranslationScript`  finds the texts and replaces them in the page
// - `PageTranslation`        one tab's state: the page's language, what it is translated into, and the work
// - `PageTextTranslator`     Apple's translator (PageTranslationViews.swift), or a fake in tests
//
// Only Apple's translator gets the texts, on the device. The Agent reads the words on the screen, with a note; a click
// or typing is judged and done on the page's own words (`withOriginalText`).

/// Translates from one language into another.
@MainActor
protocol PageTextTranslator {
    /// Asks for the language download when it is missing; throws when the person says no.
    func prepare() async throws
    /// One answer per text, in the same order.
    func translate(_ texts: [String]) async throws -> [String]
}

enum PageTranslationSupport: Equatable, Sendable { case installed, needsDownload, unsupported }

@MainActor
final class PageTranslation: ObservableObject {
    struct Pair: Equatable, Sendable {
        let source: String
        let target: String
    }

    /// The translation of one document. The view on screen runs it, because Apple's translator lives in a view.
    struct Job: Equatable, Identifiable {
        let id = UUID()
        let pair: Pair
        /// A page reached by a link on the same site goes on without a message.
        var isQuiet = false
    }

    enum Notice: Equatable {
        case translating(Pair), needsDownload(Pair), translated(Pair)
        case unsupported(Pair), cancelled, noText, failed
    }

    /// Nil while unknown, and on a page without text: then the menu offers nothing.
    @Published private(set) var pageLanguage: String?
    @Published private(set) var job: Job?
    /// Words on the page are translated.
    private var isShowing = false
    /// A page kept for Back may still be translated: not known until its script has answered.
    private var isLooking = false
    /// The last job that translated something: its first words have been announced.
    private var begunJob: UUID?
    let notices = PassthroughSubject<Notice, Never>()

    var support: @MainActor (Pair) async -> PageTranslationSupport
    private let bridge: AgentBridge
    private let isAvailable: Bool
    /// Pages of this host go on being translated, until Show Original.
    private var followed: (host: String, target: String)?
    private var task: Task<Void, Never>?

    static let world = WKContentWorld.world(name: PageTranslationScript.worldName)

    init(
        bridge: AgentBridge, isAvailable: Bool = ReadingLanguage.isTranslationAvailable,
        support: @escaping @MainActor (Pair) async -> PageTranslationSupport = SystemPageTranslation.support
    ) {
        self.bridge = bridge
        self.isAvailable = isAvailable
        self.support = support
    }

    /// What is on the page now, for the Agent's note.
    var shownPair: Pair? { isShowing ? job?.pair : nil }

    // MARK: The person's choices

    func translate(to target: String) {
        guard let source = pageLanguage else { return }
        let pair = Pair(source: source, target: target)
        // The words change on the page itself: the Reader over it goes.
        bridge.onPageInFront?()
        task?.cancel()
        task = Task {
            let found = await support(pair)
            guard !Task.isCancelled else { return }
            guard found != .unsupported else { return notices.send(.unsupported(pair)) }
            followed = bridge.webView?.url?.host().map { ($0, target) }
            notices.send(found == .needsDownload ? .needsDownload(pair) : .translating(pair))
            job = Job(pair: pair)
        }
    }

    func showOriginal() {
        bridge.onPageInFront?()
        task?.cancel()
        isLooking = false
        followed = nil
        if job != nil { job = nil }
        task = Task {
            _ = try? await call("t.stop();")
            // Until then a click still has to hold the translation back.
            if !Task.isCancelled { isShowing = false }
        }
    }

    // MARK: The page

    /// The web view shows another document (also by Back). The script goes in now and answers when the page has text.
    func pageCommitted() {
        guard isAvailable else { return }
        task?.cancel()
        isShowing = false
        if job != nil { job = nil }
        if pageLanguage != nil { pageLanguage = nil }
        if let followed, followed.host != bridge.webView?.url?.host() { self.followed = nil }
        isLooking = true
        task = Task {
            await look()
            if !Task.isCancelled { isLooking = false }
        }
    }

    /// The next commit cancels this call, so it needs no end of its own (`endsWithPage`).
    private func look() async {
        guard let found = try? await callInstalling("return await t.probe(limit);", ["limit": 10_000], timeout: 15, endsWithPage: false) as? [String: Any],
              !Task.isCancelled else { return }
        if let source = found["source"] as? String, let target = found["target"] as? String {
            // Kept for Back, still translated.
            pageLanguage = source
            if followed?.target == target {
                isShowing = true
                job = Job(pair: Pair(source: source, target: target), isQuiet: true)
            } else {
                // Turned off on a later page.
                isShowing = true
                _ = try? await call("t.stop();")
                if !Task.isCancelled { isShowing = false }
            }
            return
        }
        let sample = found["sample"] as? String ?? "", named = found["lang"] as? String ?? ""
        let language = await Task.detached(priority: .utility) { Self.language(of: sample, named: named) }.value
        guard !Task.isCancelled, let language else { return }
        pageLanguage = language
        guard let followed, !ReadingLanguage.sameLanguage(language, followed.target) else { return }
        let pair = Pair(source: language, target: followed.target)
        let isReady = await support(pair) == .installed
        if isReady, !Task.isCancelled { job = Job(pair: pair, isQuiet: true) }
    }

    /// The text decides; the page's own `lang` only where the text is too short. Only a language the system knows.
    nonisolated static func language(of sample: String, named: String) -> String? {
        guard sample.contains(where: \.isLetter) else { return nil }
        guard let code = ReadingLanguage.detect(sample) ?? (named.isEmpty ? nil : named) else { return nil }
        let language = Locale.Language(identifier: code)
        guard let base = language.languageCode, base.isISOLanguage, base != .unidentified else { return nil }
        guard base == .chinese else { return base.identifier }
        let script = Locale.Language(identifier: language.maximalIdentifier).script
        return script == .hanTraditional ? "zh-Hant" : "zh-Hans"
    }

    // MARK: The work

    private static let batch = (count: 40, length: 2_500, wait: 20_000)

    /// Translates until the page or the job ends, or the caller is cancelled (another tab is in front; the job then
    /// starts again where it was).
    func run(_ job: Job, with translator: any PageTextTranslator) async {
        guard job == self.job else { return }
        var failures = 0
        do {
            try await translator.prepare()
            guard job == self.job, !Task.isCancelled else { return }
            let pair = job.pair
            _ = try await callInstalling(
                "return t.start(source, target, spaces);",
                ["source": pair.source, "target": pair.target, "spaces": Self.hasNoSpaces(pair.source) && !Self.hasNoSpaces(pair.target)]
            )
            while job == self.job, !Task.isCancelled {
                let found = try await next()
                guard job == self.job, !Task.isCancelled else { return }
                guard !found.isEmpty else {
                    if begunJob != job.id, !job.isQuiet { return give(.noText, on: job) }
                    continue
                }
                let foreign = await Task.detached(priority: .userInitiated) { Self.foreign(found, to: pair.target) }.value
                var answers = Dictionary(uniqueKeysWithValues: found.map { ($0.id, $0.text) })
                do {
                    let translated = foreign.isEmpty ? [] : try await translator.translate(foreign.map(\.text))
                    for (unit, text) in zip(foreign, translated) where !text.isEmpty { answers[unit.id] = text }
                    failures = 0
                } catch {
                    // One odd text must not end the page; two batches in a row, or the first one, mean it does not work.
                    failures += 1
                    if Task.isCancelled || begunJob != job.id || failures > 1 { throw error }
                }
                guard job == self.job, !Task.isCancelled else { return }
                let isFirst = begunJob != job.id && !foreign.isEmpty
                if !foreign.isEmpty { (isShowing, begunJob) = (true, job.id) }
                _ = try await call("t.apply(answers);", ["answers": answers.map { [$0.key, $0.value] as [Any] }])
                if isFirst, !job.isQuiet, job == self.job { notices.send(.translated(pair)) }
            }
        } catch is AgentBridgeError {
            // The page went away or does not answer; the next one starts its own job.
        } catch {
            guard !Task.isCancelled else { return }
            let isNo = error is CancellationError || (error as NSError).code == NSUserCancelledError
            give(isNo ? .cancelled : .failed, on: job)
        }
    }

    private func give(_ notice: Notice, on job: Job) {
        guard job == self.job else { return }
        showOriginal()
        notices.send(notice)
    }

    private struct Unit: Sendable {
        let id: Int
        let text: String
    }

    private func next() async throws -> [Unit] {
        // Nothing at all yet: say so soon.
        let limit = begunJob == job?.id ? Self.batch.wait : 3_000
        let arguments: [String: Any] = ["count": Self.batch.count, "length": Self.batch.length, "limit": limit]
        let found: Any?
        do {
            found = try await call("return await t.next(count, length, limit);", arguments, timeout: 40)
        } catch AgentBridgeError.timedOut {
            return []
        }
        return (found as? [[String: Any]] ?? []).compactMap { item in
            guard let id = item["id"] as? Int, let text = item["text"] as? String else { return nil }
            return Unit(id: id, text: text)
        }
    }

    /// Without the texts that are in the wanted language already (an English quote on a German page).
    private nonisolated static func foreign(_ units: [Unit], to target: String) -> [Unit] {
        units.filter { unit in
            guard unit.text.count >= 20, let language = ReadingLanguage.detect(unit.text) else { return true }
            return !ReadingLanguage.sameLanguage(language, target)
        }
    }

    private nonisolated static func hasNoSpaces(_ language: String) -> Bool {
        ["zh", "ja", "th"].contains(Locale.Language(identifier: language).languageCode?.identifier ?? "")
    }

    // MARK: For the Agent's page actions

    /// Runs `act` on the page's own words. The checks before a click or typing (payment, send, delete, private fields)
    /// know words of some languages only, and the facts on a card must be the page's, so no translation comes between.
    func withOriginalText<T>(_ act: () async throws -> T) async throws -> T {
        guard isShowing || isLooking else { return try await act() }
        let isHeld: Any?
        do { isHeld = try await call("return t.hold();") } catch AgentBridgeError.pageReplaced { return try await act() }
        guard isHeld as? Bool == true else { return try await act() }
        // Also when the run was stopped meanwhile.
        defer { Task { _ = try? await call("t.release();") } }
        return try await act()
    }

    // MARK: Calls

    @discardableResult
    private func call(_ body: String, _ arguments: [String: Any] = [:], timeout: TimeInterval = 10) async throws -> Any? {
        try await bridge.callAsyncJS(
            script: PageTranslationScript.call(body), arguments: arguments, world: Self.world, timeout: timeout, endsWithPage: true
        )
    }

    private func callInstalling(
        _ body: String, _ arguments: [String: Any], timeout: TimeInterval = 10, endsWithPage: Bool = true
    ) async throws -> Any? {
        try await bridge.callAsyncJS(
            script: PageTranslationScript.install + "\n" + PageTranslationScript.call(body),
            arguments: arguments, world: Self.world, timeout: timeout, endsWithPage: endsWithPage
        )
    }
}
