import AppIntents
import Foundation

// Ask the Agent, Search the Web and Open Link for Siri, Shortcuts, Spotlight and the Action button. Running one is the
// person's own order, so the question is sent like one typed in the app, with the same consent. What the app then does:
// AppModel+BrowserIntents.swift.

struct AskAgentIntent: AppIntent {
    static let title: LocalizedStringResource = "Ask the Agent"
    static let description = IntentDescription(
        "Asks the Agent in WukongMind, in a new tab. With a link, about that page. Without one, the Agent starts in an empty tab.",
        categoryName: "Browse"
    )
    static let openAppWhenRun = true

    @Parameter(title: "Question", requestValueDialog: IntentDialog("What do you want to ask?"))
    var question: String

    @Parameter(title: "Link", description: "A web page’s address. Leave empty to ask without a page.")
    var url: URL?

    init() {}

    init(question: String, url: URL? = nil) {
        self.question = question
        self.url = url
    }

    static var parameterSummary: some ParameterSummary {
        Summary("Ask the Agent \(\.$question)") {
            \.$url
        }
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        let trimmed = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw SystemEntryError.emptyQuestion }
        SystemEntry.send(.askAgent(question: trimmed, url: try url.map(SystemEntry.webLink)))
        return .result()
    }
}

struct SearchWebIntent: AppIntent {
    static let title: LocalizedStringResource = "Search the Web"
    static let description = IntentDescription(
        "Searches the web in WukongMind, in a new tab, with the search engine chosen in Settings.",
        categoryName: "Browse"
    )
    static let openAppWhenRun = true

    @Parameter(title: "Search Words", requestValueDialog: IntentDialog("What do you want to search for?"))
    var words: String

    init() {}

    init(words: String) {
        self.words = words
    }

    static var parameterSummary: some ParameterSummary {
        Summary("Search the web for \(\.$words)")
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        let trimmed = words.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw SystemEntryError.emptySearch }
        SystemEntry.send(.search(trimmed))
        return .result()
    }
}

struct OpenLinkIntent: AppIntent {
    static let title: LocalizedStringResource = "Open Link"
    static let description = IntentDescription("Opens a web page in WukongMind, in a new tab.", categoryName: "Browse")
    static let openAppWhenRun = true

    @Parameter(title: "Link", requestValueDialog: IntentDialog("Which link do you want to open?"))
    var url: URL

    init() {}

    init(url: URL) {
        self.url = url
    }

    static var parameterSummary: some ParameterSummary {
        Summary("Open \(\.$url)")
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        SystemEntry.send(.openLink(try SystemEntry.webLink(url)))
        return .result()
    }
}

extension SystemEntry {
    /// Only http and https; an address typed without them gets https.
    static func webLink(_ url: URL) throws -> URL {
        if IncomingLink.isWebURL(url) { return url }
        if url.scheme == nil, let link = URL(string: "https://" + url.absoluteString), link.host?.contains(".") == true { return link }
        throw SystemEntryError.notAWebLink
    }
}
