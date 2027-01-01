import Foundation

/// A research while it goes on: what was opened and found so far. Every page is on disk before the next one is opened.
@MainActor
final class ResearchRun: ObservableObject {
    enum SearchResult: Equatable {
        case hits([PageLink])
        /// A robot check or a consent page of the engine: only the person can go on.
        case asksThePerson
        case failed(ResearchProblem)
    }

    @Published private(set) var record: ResearchRecord
    /// The address being opened or read.
    @Published private(set) var current: String?

    let pages: ResearchPaging
    private let store: ResearchStore
    private let notes: ResearchNoteTaker
    /// Takes cookies and the person's keys out of a page's text before it is sent.
    private let scrub: @MainActor (String, URL) async -> String
    private let now: () -> Date
    /// The long lines of each page read, to know the same article on a second site. Not kept on disk.
    private var lines: [String: Set<String>] = [:]

    init(
        record: ResearchRecord, pages: ResearchPaging, store: ResearchStore, notes: ResearchNoteTaker,
        scrub: @escaping @MainActor (String, URL) async -> String = { text, _ in text }, now: @escaping () -> Date = Date.init
    ) {
        self.record = record
        self.pages = pages
        self.store = store
        self.notes = notes
        self.scrub = scrub
        self.now = now
    }

    // MARK: Searching

    func search(_ url: URL) async throws -> SearchResult {
        current = url.absoluteString
        defer { current = nil }
        let visit = try await pages.visit(url, forLinks: true)
        if ResearchLinks.asksThePerson(search: url, landed: visit.url, status: visit.status, hits: visit.links), visit.problem == nil {
            return .asksThePerson
        }
        if visit.links.isEmpty, let problem = visit.problem { return .failed(problem) }
        let given = visit.links.map(\.url.absoluteString)
        record.given += given.filter { !record.given.contains($0) }
        await save()
        return .hits(visit.links)
    }

    // MARK: Reading

    /// The page as it was read before, or nil when it has to be opened.
    func known(_ url: URL) -> ResearchPage? {
        let key = ResearchLinks.key(url)
        return record.summary.pages.first { page in
            guard [page.asked, page.url].contains(where: { URL(string: $0).map(ResearchLinks.key) == key }) else { return false }
            // What went wrong on the way may go right now.
            return page.problem.flatMap(ResearchProblem.init(rawValue:))?.mayPass != true
        }
    }

    func read(_ url: URL) async throws -> ResearchPage {
        if let known = known(url) { return known }
        current = url.absoluteString
        defer { current = nil }
        let visit = try await pages.visit(url, forLinks: false)
        // It counts for the address whose text was read: the one asked for may have led elsewhere, be it by the person's hand.
        var asked = url
        if visit.problem == nil, let landed = URL(string: visit.url), !ResearchLinks.isSamePlace(landed, url) {
            if let known = known(landed) { return known }
            asked = landed
        }
        var page = ResearchPage(asked: asked.absoluteString, url: visit.url, title: visit.title, outcome: .failed, problem: visit.problem?.rawValue)
        var found: ResearchNotes?
        if visit.problem == nil {
            let own = Self.longLines(visit.text)
            if let same = sameText(as: own, landed: visit.url) {
                page.outcome = same.outcome
                page.sameAs = same.url
            } else {
                let text = await scrub(visit.text, URL(string: visit.url) ?? url)
                let (answer, tokens) = try await notes.notes(question: record.question, title: visit.title, url: visit.url, text: text)
                record.summary.tokens += tokens
                switch answer {
                case .wall: page.problem = ResearchProblem.wall.rawValue
                case .noAnswer: page.problem = ResearchProblem.noAnswer.rawValue
                case .notes(let notes):
                    page.outcome = notes.isEmpty ? .nothing : .read
                    found = notes
                    lines[page.asked] = own
                }
            }
        }
        record.summary.pages.removeAll { $0.asked == page.asked }
        record.summary.pages.append(page)
        if let found, !found.isEmpty { record.notes[page.asked] = found }
        await save()
        return page
    }

    func notes(of page: ResearchPage) -> ResearchNotes? { record.notes[page.asked] }

    /// A page another tool read. It takes the place of a try that failed.
    func add(read address: String, title: String) {
        guard let url = URL(string: address), ResearchLinks.isPage(url) else { return }
        let key = ResearchLinks.key(url)
        func isIt(_ other: String) -> Bool { URL(string: other).map(ResearchLinks.key) == key }
        guard !record.summary.pages.contains(where: { $0.outcome != .failed && (isIt($0.asked) || isIt($0.url)) }) else { return }
        record.summary.pages.removeAll { isIt($0.asked) }
        record.summary.pages.append(ResearchPage(asked: address, url: address, title: title, outcome: .read))
        Task { await save() }
    }

    /// What the Agent's own requests used.
    func add(tokens: Int) { record.summary.tokens += tokens }

    /// The report is written: from now on the notes live as long as the answer does.
    func finish() {
        record.isAnswered = true
        Task { await save() }
    }

    func save() async {
        record.updatedAt = Date(timeIntervalSince1970: now().timeIntervalSince1970.rounded(.down))
        await store.save(record)
    }

    // MARK: The same article twice

    private func sameText(as own: Set<String>, landed: String) -> ResearchPage? {
        let key = URL(string: landed).map(ResearchLinks.key)
        return record.summary.pages.first { page in
            guard page.outcome != .failed, page.sameAs == nil else { return false }
            if URL(string: page.url).map(ResearchLinks.key) == key { return true }
            guard own.count >= 3, let other = lines[page.asked], other.count >= 3 else { return false }
            return own.intersection(other).count * 5 >= min(own.count, other.count) * 4
        }
    }

    /// The paragraphs of a text, without menus and captions. A Chinese one of the same content is about a third as long.
    private static func longLines(_ text: String) -> Set<String> {
        Set(text.split(whereSeparator: \.isNewline).map { ResearchNoteTaker.plain(String($0)) }.filter { $0.utf8.count >= 80 })
    }
}
