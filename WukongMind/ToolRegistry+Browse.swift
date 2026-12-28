import Foundation

// The tools that move the reader's page through the navigation layer. Voice has one, `browse_move`: the page moves at
// once while the user talks. The rest are the text Agent's (`ReaderToolContext`): a forum topic at a post, focused
// posts, numbered cards, the user's own sites by name, and the chat.

enum BrowseToolName {
    /// Followed a link by its words; no session declares it any more. `YourStep` keeps its rules under this name.
    static let openLink = "open_link"
    static let open = "browse_open"
    static let move = "browse_move"
    static let focus = "browse_focus"
    static let findSite = "find_site"
    static let showCards = "show_cards"
    static let openChat = "open_chat"
}

/// What `browse_move` acts on: the session's navigator, and whether the user can look at the screen.
@MainActor
final class BrowseToolContext {
    weak var navigator: VoiceNavigator?
    /// The page is a recognized forum home or topic: posts and lists can be moved along.
    var isOnForum: Bool
    var eyesFree = false

    init(navigator: VoiceNavigator?, isOnForum: Bool? = nil) {
        self.navigator = navigator
        self.isOnForum = isOnForum ?? (navigator?.pageContext.isForum ?? false)
    }

    func run(_ body: (VoiceNavigator) async -> BrowseResult) async -> String {
        guard let navigator else {
            return Self.encode(BrowseResult(status: .unavailable, shown: "The browser isn't available."), eyesFree: eyesFree)
        }
        return Self.encode(await body(navigator), eyesFree: eyesFree)
    }

    static func encode(_ result: BrowseResult, eyesFree: Bool) -> String {
        JSONValue.encodeCompactJSON(VoiceToolBridge.response(result, eyesFree: eyesFree))
    }

    func move(action: String, post: Int?, navigator: VoiceNavigator) async -> BrowseResult {
        switch action {
        case "back": return navigator.back()
        case "forward": return navigator.forward()
        case "down": return await navigator.scrollPage(.down)
        case "up": return await navigator.scrollPage(.up)
        case "top":
            if isOnForum, navigator.pageContext.topic != nil {
                return await navigator.goToPost(1)
            }
            return await navigator.scrollPage(.top)
        case "bottom":
            if isOnForum, let topic = navigator.pageContext.topic {
                return await navigator.openTopic(.topic(topic.topicID), at: .last, includeContent: true)
            }
            return await navigator.scrollPage(.bottom)
        case "next", "previous", "post":
            guard isOnForum else {
                return BrowseResult(status: .unavailable, shown: VoiceToolBridge.notForumMessage)
            }
            switch action {
            case "next": return await navigator.next()
            case "previous": return await navigator.previous()
            default:
                guard let post else { return BrowseResult(status: .notFound, shown: "No post number was given.") }
                return await navigator.goToPost(post)
            }
        default:
            return BrowseResult(status: .unavailable, shown: "Unknown move \"\(action)\".")
        }
    }
}

/// What the Agent's reader tools act on: the user's own tab, sites and chat (AppModel+Voice.swift).
struct ReaderToolContext: Sendable {
    struct Site: Equatable, Sendable {
        var name: String
        var url: String
    }

    /// The run's tab is the one on screen. The reader tools move what the user looks at, so elsewhere they refuse.
    var isInFront: @MainActor @Sendable () -> Bool
    /// The user's own sites whose name or host has these words, the well-known site of that name, and their search engine's address for them.
    var findSite: @MainActor @Sendable (_ words: String) -> (sites: [Site], searchURL: String?)
    var openTopic: @MainActor @Sendable (_ topicID: String?, BrowseLanding) async -> BrowseResult
    var focus: @MainActor @Sendable (BrowseFocus) async -> BrowseResult
    /// Shows threads or posts of the open forum as numbered cards.
    var showCards: @MainActor @Sendable (_ urls: [URL], _ titles: [String]) -> BrowseResult
    /// Brings the chat forward; false where there is none to open.
    var openChat: @MainActor @Sendable () -> Bool
}

extension ToolRegistry {
    /// `browse_move`, the one browse tool of a voice session (also the bridge's registry when the app gives it no builder).
    static func browseTools(browse: BrowseToolContext) -> [AgentTool] {
        [AgentTool(
            definition: AgentToolDefinition(
                name: BrowseToolName.move,
                description: """
                Move: "back" or "forward" in history, scroll to "top" or "bottom", or one screen "down" or "up" (any page; on a \
                forum topic "top" and "bottom" jump to the first and last post). On a forum, "next" and "previous" move along \
                the current list (cards or focused posts the Agent put on screen), and "post" with post goes to post N. Call it \
                right away. Say in a few words where you are now; at the end of a list or page, say so.
                """,
                parameters: [
                    ToolParameterSchema(
                        name: "action",
                        type: .string,
                        description: "Where to move.",
                        enumValues: ["next", "previous", "back", "forward", "post", "top", "bottom", "down", "up"]
                    ),
                    ToolParameterSchema(name: "post", type: .integer, description: "Post number, with action \"post\".", minimum: 1)
                ],
                required: ["action"]
            ),
            summarizeArguments: { JSONValue.encodeCompactJSON($0) },
            execute: { args in
                ToolExecutionOutput(content: await browse.run { navigator in
                    await browse.move(action: args["action"]?.stringValue ?? "", post: args["post"]?.intValue, navigator: navigator)
                })
            },
            surfaces: [.voice],
            spokenResult: { result, _ in
                if !result.isError, let facts = try? JSONValue.parseObjectJSON(result.output) { return facts }
                return defaultSpokenResult(result)
            }
        )]
    }

    // MARK: The Agent's reader tools

    static let notInFrontMessage = "The user is looking at another tab now, and that one was left alone. Say what you found instead."

    static func readerTools(reader: ReaderToolContext) -> [AgentTool] {
        [findSiteTool(reader), browseOpenTool(reader), browseFocusTool(reader), showCardsTool(reader), openChatTool(reader)]
    }

    private static func findSiteTool(_ reader: ReaderToolContext) -> AgentTool {
        AgentTool(
            definition: AgentToolDefinition(
                name: BrowseToolName.findSite,
                description: """
                Look up a site by the name the user said ("my forum", "BBC") among the sites they keep or visited and the \
                well-known ones, and get their search engine's address for the same words. Always call it before you open a site \
                by name; never write its address from memory. It opens nothing: open the result with `navigate`. When they asked \
                to search the web, or no site matches, open `search_url`, read that page and open the right result from it. If \
                several sites match, take the one with exactly the name they said, else ask which one. An address the user gave \
                ("bbc.com") needs no lookup.
                """,
                parameters: [ToolParameterSchema(name: "words", type: .string, description: "The site's name alone, or the search words, as the user said them.", minLength: 1)],
                required: ["words"]
            ),
            summarizeArguments: { ToolExecutionOutput.defaultSummary(for: $0["words"]?.stringValue ?? "", maxChars: 48) },
            execute: { args in
                let found = await reader.findSite(args["words"]?.textValue ?? "")
                var result: [String: JSONValue] = [
                    "sites": .array(found.sites.map { ["name": .string($0.name), "url": .string($0.url)] })
                ]
                if let searchURL = found.searchURL { result["search_url"] = .string(searchURL) }
                return ToolExecutionOutput(
                    content: JSONValue.encodeCompactJSON(result),
                    summary: found.sites.count == 1 ? found.sites[0].name : "\(found.sites.count) sites"
                )
            }
        )
    }

    private static func browseOpenTool(_ reader: ReaderToolContext) -> AgentTool {
        AgentTool(
            definition: AgentToolDefinition(
                name: BrowseToolName.open,
                description: """
                Show the user a thread of the open forum at a post, highlighted. topic_id: a thread's id; left out: the open \
                thread. at: "post" (with post), "solution" (accepted answer), "last" (newest), "top" (most liked) or "unread" \
                (first unseen). Returns the post it landed on with its text. For any other page use `navigate`.
                """,
                parameters: [
                    ToolParameterSchema(name: "topic_id", type: .string, description: "A thread id; the open thread when left out."),
                    ToolParameterSchema(name: "at", type: .string, description: "Where to land.", enumValues: ["post", "solution", "last", "top", "unread"]),
                    ToolParameterSchema(name: "post", type: .integer, description: "Post number, with at \"post\".", minimum: 1)
                ]
            ),
            summarizeArguments: { args in
                [args["topic_id"]?.textValue, args["at"]?.stringValue, args["post"]?.intValue.map { "#\($0)" }].compactMap { $0 }.joined(separator: " · ")
            },
            execute: { args in
                let post = args["post"]?.intValue.map(BrowseLanding.post)
                let landing: BrowseLanding = switch args["at"]?.stringValue {
                case "solution": .solution
                case "last": .last
                case "top": .top
                case "unread": .firstNew
                default: post ?? .firstNew
                }
                let topic = args["topic_id"]?.textValue.flatMap { $0.contains(where: \.isNumber) ? $0 : nil }
                return await inFront(reader) { await reader.openTopic(topic, landing) }
            }
        )
    }

    private static func browseFocusTool(_ reader: ReaderToolContext) -> AgentTool {
        AgentTool(
            definition: AgentToolDefinition(
                name: BrowseToolName.focus,
                description: """
                Narrow the open forum thread on the user's screen. mode "user" (with user): one author's posts; "op": the opening \
                poster's; "top": the most liked; "posts" (with posts): a tour of those posts; "clear": the whole thread again. The \
                user can then step through the focused posts.
                """,
                parameters: [
                    ToolParameterSchema(name: "mode", type: .string, description: "What to show.", enumValues: ["user", "op", "top", "posts", "clear"]),
                    ToolParameterSchema(name: "user", type: .string, description: "Username, with mode \"user\"."),
                    ToolParameterSchema(name: "posts", type: .array, description: "Post numbers, with mode \"posts\".", itemsType: .integer)
                ],
                required: ["mode"]
            ),
            summarizeArguments: { [$0["mode"]?.stringValue, $0["user"]?.textValue].compactMap { $0 }.joined(separator: " · ") },
            execute: { args in
                let focus: BrowseFocus
                switch args["mode"]?.stringValue {
                case "user":
                    let name = (args["user"]?.textValue ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "@ "))
                    guard !name.isEmpty else { return browseOutput(BrowseResult(status: .notFound, shown: "No username was given.")) }
                    focus = .user(name)
                case "op": focus = .op
                case "top": focus = .top
                case "posts": focus = .posts((args["posts"]?.arrayValue ?? []).compactMap(\.intValue))
                default: focus = .clear
                }
                return await inFront(reader) { await reader.focus(focus) }
            }
        )
    }

    private static func showCardsTool(_ reader: ReaderToolContext) -> AgentTool {
        AgentTool(
            definition: AgentToolDefinition(
                name: BrowseToolName.showCards,
                description: """
                Show threads or posts of the open forum as numbered cards over the page, best first (at most 20), for the user to \
                tap or step through. Use it when they asked to find or search for threads there, with the addresses \
                `search_forum` or `read_topic` gave you. It opens none of them.
                """,
                parameters: [
                    ToolParameterSchema(name: "urls", type: .array, description: "Thread or post addresses, in order.", itemsType: .string),
                    ToolParameterSchema(name: "titles", type: .array, description: "Their titles, in the same order.", itemsType: .string)
                ],
                required: ["urls", "titles"]
            ),
            summarizeArguments: { "\($0["urls"]?.arrayValue?.count ?? 0) cards" },
            execute: { args in
                let urls = (args["urls"]?.arrayValue ?? []).compactMap { $0.stringValue.flatMap(URL.init(string:)) }
                let titles = (args["titles"]?.arrayValue ?? []).compactMap(\.stringValue)
                guard !urls.isEmpty, urls.count == titles.count else {
                    return browseOutput(BrowseResult(status: .notFound, shown: "Give one title for each address."))
                }
                return await inFront(reader) { reader.showCards(urls, titles) }
            }
        )
    }

    private static func openChatTool(_ reader: ReaderToolContext) -> AgentTool {
        AgentTool(
            definition: AgentToolDefinition(
                name: BrowseToolName.openChat,
                description: "Bring this chat to the front, only when the user asked to open or see the chat.",
                parameters: []
            ),
            summarizeArguments: { _ in "" },
            execute: { _ in
                await inFront(reader) {
                    reader.openChat()
                        ? BrowseResult(status: .opened, shown: "The chat is on screen.")
                        : BrowseResult(status: .unavailable, shown: "There is no chat to open here.")
                }
            }
        )
    }

    @MainActor
    private static func inFront(_ reader: ReaderToolContext, _ body: @MainActor () async -> BrowseResult) async -> ToolExecutionOutput {
        guard reader.isInFront() else {
            return ToolExecutionOutput(content: "Error: \(notInFrontMessage)", summary: "Not on screen", isError: true)
        }
        return browseOutput(await body())
    }

    private static func browseOutput(_ result: BrowseResult) -> ToolExecutionOutput {
        let isError = [.notFound, .unavailable, .failed].contains(result.status)
        return ToolExecutionOutput(
            content: (isError ? "Error: " : "") + [result.shown, result.content].compactMap { $0 }.joined(separator: "\n\n"),
            summary: ToolExecutionOutput.defaultSummary(for: result.shown, maxChars: 72),
            isError: isError
        )
    }
}

extension BrowseResult {
    /// The user went to another tab while the Agent's reader tool was waiting.
    static var tabLeft: BrowseResult { BrowseResult(status: .unavailable, shown: ToolRegistry.notInFrontMessage) }
}
