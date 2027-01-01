import Foundation
import SwiftUI

// MARK: - Assistant helpers (UI engineer C)
//
// - `assistantPageState`           page state the Assistant shows (`.topic` while a topic is selected)
// - `assistantForum`               forum of the page (directory entry or ad hoc), else `currentForum`
// - `forumInfo(siteURL:)`          directory entry for a site URL, or a placeholder built from it
// - `manageForums`                 forums that own saved data, pinned first (Manage grouping)
// - `AgentSources.extract(run:sessions:)` numbered [S1]… sources (topics and posts) of an agent answer

extension AppModel {
    /// What the Assistant body shows. A selected topic wins (UI-test seeds keep
    /// a topic while the browser reports another page).
    var assistantPageState: PageContext.State {
        currentTopic != nil ? .topic : pageContext.state
    }

    /// The forum the Assistant header names.
    var assistantForum: Forum? {
        if let siteURL = pageContext.siteURL ?? currentTopic?.siteURL {
            return forumInfo(siteURL: siteURL)
        }
        return currentForum
    }

    func forumInfo(siteURL: String) -> Forum {
        if let forum = forum(for: siteURL) { return forum }
        // Not in the directory: the page's recognized site, else a display-only placeholder.
        if pageContext.siteURL == siteURL {
            return Forum(siteURL: siteURL, kind: pageContext.site ?? .unknown, name: pageContext.forumName, iconURL: pageContext.iconURL)
        }
        return Forum(siteURL: siteURL, kind: .unknown, name: ForumSite.displayName(siteURL: siteURL, name: nil))
    }

    /// Forums with saved summaries, chats, agent runs, watched topics or
    /// activity: pinned ones in the user's order, then the rest by name.
    var manageForums: [Forum] {
        var siteURLs = Set(sessions.values.map(\.siteURL))
        siteURLs.formUnion(activities.map(\.siteURL))
        siteURLs.formUnion(agentRuns.filter(isForumRecord).map(\.siteURL))
        siteURLs.formUnion(watchedTopics.map(\.siteURL))
        siteURLs.remove("")
        let known = siteURLs.map(forumInfo(siteURL:))
        let pinned = known.filter(\.isPinned).sorted { $0.pinOrder < $1.pinOrder }
        let others = known.filter { !$0.isPinned }.sorted {
            $0.displayName.localizedCaseInsensitiveCompare($1.displayName) == .orderedAscending
        }
        return pinned + others
    }

}

// MARK: - Agent sources

/// The topics and posts an agent answer relies on, numbered in order of first
/// citation. The agent cites as `[title](url)`, a post as `/t/slug/id/N`;
/// topics it read but did not cite follow.
///
/// Folding rule: a link to a post is its own source, so different posts of
/// one topic are different sources and the same post cited twice is one. A
/// link to the topic itself (no post number) means the whole topic: it reuses
/// that topic's first source, whatever its level, and only a topic not cited
/// yet becomes a new topic-level source. A topic read but not cited is added
/// at topic level unless it is already a source.
enum AgentSources {
    struct Source: Identifiable, Equatable {
        var number: Int
        var title: String
        var url: URL
        /// Its topic when the run knows it (the link's own, else the run's
        /// `knownLinks`); a platform's slug link carries none.
        var topicID: String?
        /// The cited post; nil when the source is the whole topic.
        var postNumber: Int?
        var cited: Bool

        var id: Int { number }
        var label: String { "S\(number)" }
    }

    /// A link on the run's site → its topic and post (the adapter's `links.parse`),
    /// nil for a link that is not a topic of that site (`AppModel.linkParser(siteURL:)`).
    struct Parse {
        /// The forum's base path, which its topics' keys include.
        var basePath = ""
        var parse: (URL) -> SiteLink?

        init(basePath: String = "", parse: @escaping (URL) -> SiteLink?) {
            self.basePath = basePath
            self.parse = parse
        }

        func callAsFunction(_ url: URL) -> SiteLink? { parse(url) }
    }

    /// A page address in its one spelling for `AgentRun.knownLinks`: the
    /// adapter's topic page, scheme and host lowercased, no fragment, no
    /// trailing slash.
    static func knownKey(_ url: URL, links: any SiteLinks) -> String {
        let page = links.topicPageURL(url)
        guard var components = URLComponents(url: page, resolvingAgainstBaseURL: false) else { return page.absoluteString }
        components.scheme = components.scheme?.lowercased()
        components.host = components.host?.lowercased()
        components.fragment = nil
        while components.path.count > 1, components.path.hasSuffix("/") { components.path.removeLast() }
        return components.string ?? page.absoluteString
    }

    /// A Markdown link `[title](url)`: the only form that counts as a source
    /// (gate 2: a plain-text URL is zero sources). A title may hold one level
    /// of brackets, as in "[Targeted] Chase Travel: …".
    private static let linkPattern = try? NSRegularExpression(
        pattern: #"\[((?:[^\[\]\n]|\[[^\[\]\n]*\])+)\]\((https?://[^)\s]+)\)"#
    )

    /// Same topic regardless of slug, post number, or query: the topic key
    /// (host, base path, id), so two forums on one host stay apart.
    static func topicIdentity(of url: URL, parse: Parse) -> String {
        guard let link = parse(url),
              let siteURL = ForumSite.siteURL(fromPage: url, basePath: parse.basePath),
              let key = ForumSite.topicKey(siteURL: siteURL, topicID: link.topicID)
        else {
            return url.absoluteString
        }
        return key
    }

    /// The source a link folds into, by the rule above.
    static func source(for url: URL, in sources: [Source], parse: Parse) -> Source? {
        let topic = topicIdentity(of: url, parse: parse)
        if let post = parse(url)?.postNumber {
            return sources.first { topicIdentity(of: $0.url, parse: parse) == topic && $0.postNumber == post }
        }
        return sources.first { topicIdentity(of: $0.url, parse: parse) == topic }
    }

    /// A topic a run read or summarized: the topics that follow the cited
    /// sources as "read, not cited".
    struct Visit: Equatable, Sendable {
        var url: URL
        var topicID: String?
        var title: String?

        init(url: URL, topicID: String?, title: String? = nil) {
            self.url = url
            self.topicID = topicID
            self.title = title
        }
    }

    /// The old Research run's visits: the topics its steps read, titled from
    /// the saved sessions.
    static func visits(of run: AgentRun?, sessions: [String: TopicSession]) -> [Visit] {
        (run?.steps ?? []).compactMap { step in
            guard let topicKey = step.topicKey, let session = sessions[topicKey] else { return nil }
            return Visit(url: session.url, topicID: session.topicID, title: session.title)
        }
    }

    /// The Agent run's visits: one per thread shape its forum and capability
    /// results carried (lists are search results, not reads).
    static func visits(of shapes: [ForumShape]) -> [Visit] {
        shapes.compactMap { shape in
            guard case .thread(let thread) = shape, let url = URL(string: thread.url) else { return nil }
            return Visit(url: url, topicID: thread.id, title: thread.title)
        }
    }

    /// The Research run's other texts that cite sources: its first answer and
    /// the assistant's follow-ups.
    static func citingTexts(of run: AgentRun?) -> [String] {
        var texts: [String] = []
        if let initial = run?.initialAnswer, !initial.isEmpty { texts.append(initial) }
        return texts
    }

    static func followUpTexts(of run: AgentRun?) -> [String] {
        run?.followUps.filter { $0.role == .assistant }.map(\.content) ?? []
    }

    static func extract(
        from answer: String,
        visits: [Visit],
        before earlierTexts: [String] = [],
        after laterTexts: [String] = [],
        parse: Parse
    ) -> [Source] {
        var sources: [Source] = []
        for text in earlierTexts + [answer] + laterTexts {
            for (title, url) in links(in: text) where source(for: url, in: sources, parse: parse) == nil {
                sources.append(Source(
                    number: sources.count + 1,
                    title: title,
                    url: url,
                    topicID: parse(url)?.topicID,
                    postNumber: parse(url)?.postNumber,
                    cited: true
                ))
            }
        }
        for visit in visits {
            let topic = topicIdentity(of: visit.url, parse: parse)
            guard !sources.contains(where: { topicIdentity(of: $0.url, parse: parse) == topic }) else { continue }
            sources.append(Source(
                number: sources.count + 1,
                title: visit.title ?? visit.url.host ?? visit.url.absoluteString,
                url: visit.url, topicID: visit.topicID, cited: false
            ))
        }
        return sources
    }

    /// The old Research answer's sources: its own texts and its read topics.
    static func extract(from answer: String, run: AgentRun?, sessions: [String: TopicSession], parse: Parse) -> [Source] {
        extract(
            from: answer, visits: visits(of: run, sessions: sessions),
            before: citingTexts(of: run), after: followUpTexts(of: run), parse: parse
        )
    }

    /// Rewrites each `[title](url)` citation as `title [S1](url)`, so the
    /// Markdown view renders the number as a tappable chip.
    static func annotate(_ answer: String, sources: [Source], parse: Parse) -> String {
        guard let linkPattern, !sources.isEmpty else { return answer }
        return MarkdownCodeSpans.mapLines(answer) { line, codeRanges in
            let nsLine = line as NSString
            var result = ""
            var cursor = 0
            for match in linkPattern.matches(in: line, range: NSRange(location: 0, length: nsLine.length))
            where !MarkdownCodeSpans.overlapsEndpoint(match.range, codeRanges: codeRanges) {
                let title = nsLine.substring(with: match.range(at: 1))
                let urlText = nsLine.substring(with: match.range(at: 2))
                guard let url = URL(string: urlText), let number = source(for: url, in: sources, parse: parse)?.number else { continue }
                result += nsLine.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
                // A bare "[S1](url)" or a title that is just the URL keeps only the chip.
                let trimmed = title.trimmingCharacters(in: .whitespaces)
                if trimmed.range(of: #"^S\d+$"#, options: .regularExpression) == nil, trimmed != urlText {
                    result += "\(trimmed) "
                }
                result += "[S\(number)](\(urlText))"
                cursor = match.range.location + match.range.length
            }
            return result + nsLine.substring(from: cursor)
        }
    }

    private static func links(in text: String) -> [(String, URL)] {
        guard let linkPattern else { return [] }
        var found: [(String, URL)] = []
        _ = MarkdownCodeSpans.mapLines(text) { line, codeRanges in
            let nsLine = line as NSString
            for match in linkPattern.matches(in: line, range: NSRange(location: 0, length: nsLine.length))
            where !MarkdownCodeSpans.overlapsEndpoint(match.range, codeRanges: codeRanges) {
                let title = nsLine.substring(with: match.range(at: 1))
                if let url = URL(string: nsLine.substring(with: match.range(at: 2))) {
                    found.append((title, url))
                }
            }
            return line
        }
        return found
    }
}

// MARK: - DEBUG sample data (screenshots / QA)

#if DEBUG
/// Everything a DEBUG seed replaces (applied by `AppModel.applyDebugSeed`).
struct AssistantDebugSeed {
    var forums: [Forum]
    var sessions: [TopicSession]
    var activities: [WorkRecord]
    var agentRuns: [AgentRun]
    var watchedTopics: [WatchedTopic]
    var currentTopic: ForumTopic?
    var currentForum: Forum?
    var pageContext: PageContext
}

/// Launch arguments (need no API key or network):
///
/// - `-dc-sample`                      multi-forum sample data (required for the others)
/// - `-dc-page-state <state>`          loading | notForum | maybe | forumHome | topic (default)
/// - `-dc-topic meta|openai`           which sample topic is open (default meta)
/// - `-dc-assistant-mode <mode>`       summary | chat | agent
/// - `-dc-open-history`                opens History
/// - `-dc-open-saved-answer`           opens History on a saved Agent answer (sample forum record)
/// - `-dc-no-provider`                 leaves the AI provider unconfigured
/// - `-dc-agent-model <provider>:<model>` a different Ask the forum model (e.g.
///                                     `deepseek:deepseek-v4-flash`), with a placeholder key
/// - `-dc-no-agent-key`                with `-dc-agent-model`: that provider has no key
/// - `-dc-summary-running`             a summary in progress (streaming text)
/// - `-dc-agent-running`               the agent run is still working
/// - `-dc-answer-ready`                the run not selected (on the other forum) just
///                                     finished: "Answer ready" shows
/// - `-dc-no-summary`                  the open topic has no summary yet
/// - `-dc-fake-summary`                Create summary streams the sample summary (no network, no AI)
/// - `-dc-fake-summary-fails`          with `-dc-fake-summary`: the first run fails, Retry works
/// - `-dc-fake-summary-slow`           with `-dc-fake-summary`: the run holds at 7% until Cancel
/// - `-dc-fake-summary-slow-rerun`     with `-dc-fake-summary`: only the second run holds at 7% (a re-run on a finished card)
/// - `-dc-not-following`               the open topic is not followed (suggestion row shows Notify me)
/// - `-dc-scroll-sources`              Agent: scrolls to the answer's sources
/// - `-dc-stale-summary`               the openai topic's summary is behind (stale notice)
/// - `-dc-forums-home`                 keeps the Forums home up (no sample page load)
/// - with `-dc-apple-intelligence on-device|pcc`, sample runs are labeled Apple Intelligence
enum AssistantDebug {
    static var arguments: [String] { ProcessInfo.processInfo.arguments }
    static var isActive: Bool { arguments.contains("-dc-sample") }
    static func has(_ flag: String) -> Bool { arguments.contains(flag) }
    static func value(_ flag: String) -> String? {
        guard let index = arguments.firstIndex(of: flag), index + 1 < arguments.count else { return nil }
        return arguments[index + 1]
    }

    static let sampleAnthropicModels: [DiscoveredModel] = [
        DiscoveredModel(id: "claude-fable-5-2", displayName: "Claude Fable 5.2"),
        DiscoveredModel(id: "claude-haiku-5-5", displayName: "Claude Haiku 5.5"),
        DiscoveredModel(id: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5"),
        DiscoveredModel(id: "claude-opus-5-5", displayName: "Claude Opus 5.5"),
        DiscoveredModel(id: "claude-fable-5-1", displayName: "Claude Fable 5.1"),
        DiscoveredModel(id: "claude-opus-5", displayName: "Claude Opus 5"),
        DiscoveredModel(id: "claude-sonnet-5", displayName: "Claude Sonnet 5"),
        DiscoveredModel(id: "claude-fable-5", displayName: "Claude Fable 5"),
        DiscoveredModel(id: "claude-opus-4-8", displayName: "Claude Opus 4.8"),
        DiscoveredModel(id: "claude-opus-4-7", displayName: "Claude Opus 4.7"),
        DiscoveredModel(id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6"),
        DiscoveredModel(id: "claude-opus-4-6", displayName: "Claude Opus 4.6"),
        DiscoveredModel(id: "claude-opus-4-5-20251101", displayName: "Claude Opus 4.5"),
        DiscoveredModel(id: "claude-haiku-4-5-20251001", displayName: "Claude Haiku 4.5"),
        DiscoveredModel(id: "claude-sonnet-4-5-20250929", displayName: "Claude Sonnet 4.5")
    ]

    static func sampleModels(for provider: AIProvider) -> [DiscoveredModel] {
        switch provider {
        case .anthropic:
            sampleAnthropicModels
        case .vertexAI:
            AIProvider.vertexAIModels.map { DiscoveredModel(id: $0) }
        case .gemini:
            [
                DiscoveredModel(id: provider.defaultModel),
                DiscoveredModel(id: GeminiLive.model, displayName: "Gemini Live 1", mayBeLive: true),
                DiscoveredModel(id: "gemini-4-live", displayName: "Gemini 4 Live", mayBeLive: true),
                DiscoveredModel(id: "gemini-3.8-live", displayName: "Gemini 3.8 Live", mayBeLive: true)
            ]
        default:
            [DiscoveredModel(id: provider.defaultModel)]
        }
    }
}

extension AppModel {
    func seedAssistantSample() {
        let now = Date()
        // With `-dc-apple-intelligence on-device|pcc`, the sample runs are
        // labeled as Apple Intelligence runs (for screenshots).
        let sampleBackend = AppleIntelligenceClient.debugStatus?.backend
        let sampleProvider: AIProvider = sampleBackend == nil ? .anthropic : .appleIntelligence
        let sampleModel = sampleBackend?.label ?? "claude-sonnet-4-5"
        // `-dc-agent-model provider:model`: Ask the forum uses another model.
        let sampleAgent = AssistantDebug.value("-dc-agent-model").flatMap { value -> ModelSelection? in
            let parts = value.split(separator: ":", maxSplits: 1).map(String.init)
            guard parts.count == 2, let provider = AIProvider(rawValue: parts[0].lowercased()) else { return nil }
            return ModelSelection(provider: provider, model: parts[1])
        } ?? ModelSelection(provider: sampleProvider, model: sampleModel)
        func ago(_ minutes: Double) -> Date { now.addingTimeInterval(-minutes * 60) }
        func sampleHome(_ forum: Forum) -> URL? { sites.adapter(for: forum.kind)?.links.homeURL(siteURL: forum.siteURL) }
        // The sample's words in the app's language (SampleContent.swift).
        let text = SampleContent.current
        let kind = SiteKind.discourse

        let meta = Forum(
            siteURL: text.meta.siteURL, kind: kind, name: text.meta.name,
            isPinned: true, pinOrder: 0, lastVisitedAt: ago(2)
        )
        // Real public forums, as in the extension's screenshots; the topics,
        // posts and usernames are invented (SampleContent.swift).
        let openAI = Forum(
            siteURL: text.openAI.siteURL, kind: kind, name: text.openAI.name,
            isPinned: true, pinOrder: 1, lastVisitedAt: ago(30)
        )
        // Visited, not pinned (Home's Recent; no sample topics there).
        let hackerNews = Forum(
            siteURL: HackerNewsRecognizer.siteURL, kind: .hackerNews, name: "Hacker News",
            lastVisitedAt: ago(60 * 3)
        )

        func topic(_ forum: Forum, _ id: String, _ slug: String, _ title: String) -> ForumTopic {
            ForumTopic(
                siteURL: forum.siteURL,
                topicID: id,
                url: URL(string: "\(forum.siteURL)/t/\(slug)/\(id)")!,
                title: title
            )
        }
        func session(
            _ topic: ForumTopic, posts: Int, summarized: Int? = nil, summary: String,
            chat: [(ChatRole, String)] = [], kept: Bool = false, updated: Double
        ) -> TopicSession {
            var value = TopicSession(siteURL: topic.siteURL, topicID: topic.topicID, url: topic.url, title: topic.title)
            value.seedSource("Sample post and replies for \(topic.title).")
            value.summary = summary
            value.history = chat.enumerated().map { index, message in
                ChatMessage(role: message.0, content: message.1, createdAt: ago(updated - Double(index)))
            }
            value.kept = kept
            value.totalPosts = posts
            value.summaryPostCount = summarized ?? posts
            value.provider = sampleProvider
            value.model = sampleModel
            value.createdAt = ago(updated + 30)
            value.updatedAt = ago(updated)
            value.summaryUpdatedAt = ago(updated)
            value.chatUpdatedAt = chat.isEmpty ? nil : ago(updated)
            value.openedByUserAt = ago(updated)
            return value
        }

        // The extension's topic IDs, so both products link the same addresses.
        let tips = topic(meta, "241807", "new-user-tips-read-this-before-your-first-post", text.tipsTitle)
        let notifications = topic(meta, "229140", "category-specific-notification-defaults", text.notificationsTitle)
        let workingOn = topic(meta, "187233", "what-are-you-working-on-2026-edition", text.workingOnTitle)
        let streaming = topic(openAI, "1093417", "streaming-function-calls-with-the-responses-api", text.streamingTitle)
        let rateLimitErrors = topic(openAI, "1088142", "rate-limit-errors-only-during-streamed-tool-calls",
                                    text.rateLimitErrorsTitle)
        let backoffGuide = topic(openAI, "1071920", "guide-exponential-backoff-with-retry-after", text.backoffGuideTitle)
        let batching = topic(openAI, "1080655", "batching-several-tool-calls-in-one-turn", text.batchingTitle)
        let higherLimit = topic(openAI, "1064310", "how-to-request-a-higher-rate-limit", text.higherLimitTitle)
        let longThreads = topic(openAI, "1079884", "best-practices-for-long-running-assistant-threads",
                                text.longThreadsTitle)

        var sessions = [
            session(tips, posts: 88, summary: text.tipsSummary, chat: text.tipsChat, kept: true, updated: 6),
            session(notifications, posts: 20, summary: text.notificationsSummary, updated: 60 * 9),
            session(workingOn, posts: 3_412, summary: text.workingOnSummary, updated: 60 * 26),
            session(streaming, posts: 13, summarized: AssistantDebug.has("-dc-stale-summary") ? 10 : nil,
                    summary: text.streamingSummary, chat: text.streamingChat, kept: true, updated: 45),
            session(rateLimitErrors, posts: 42, summary: text.rateLimitErrorsSummary, updated: 60 * 2),
            session(longThreads, posts: 32, summary: text.longThreadsSummary, updated: 60 * 5)
        ]

        // The Meta topic opens unless `-dc-topic` says otherwise.
        let topicChoice = AssistantDebug.value("-dc-topic") ?? "meta"
        let openTopic = topicChoice == "openai" ? streaming : tips
        if AssistantDebug.has("-dc-no-summary"),
           let index = sessions.firstIndex(where: { $0.topicKey == openTopic.topicKey }) {
            sessions[index].summary = ""
            sessions[index].history = []
            sessions[index].summaryPostCount = nil
        }

        // Agent runs: a finished run with a sourced answer, and an older one.
        var run = AgentRun(
            siteURL: openAI.siteURL,
            goal: text.agentGoal,
            provider: sampleAgent.provider,
            model: sampleAgent.model
        )
        run.createdAt = ago(20)
        run.updatedAt = ago(18)
        run.completedAt = ago(18)
        run.result = .completed
        let sources = [rateLimitErrors, backoffGuide, batching, higherLimit]
        run.topicIDs = sources.map(\.topicID)
        func read(_ topic: ForumTopic, posts: Int, thought: Int, at minutes: Double) -> AgentStep {
            AgentStep(tool: "read_topic", arguments: ["topic_id": topic.topicID],
                      thought: text.agentThoughts[thought], outcome: String(localized: "Read \(posts) posts"),
                      topicID: topic.topicID, topicKey: topic.topicKey,
                      startedAt: ago(minutes), finishedAt: ago(minutes - 0.1))
        }
        run.steps = [
            AgentStep(tool: "search_forum", arguments: ["query": text.agentSearchQuery],
                      thought: text.agentThoughts[0], outcome: String(localized: "\(6) topics"),
                      startedAt: ago(20), finishedAt: ago(20)),
            read(rateLimitErrors, posts: 42, thought: 1, at: 19.6),
            read(backoffGuide, posts: 18, thought: 2, at: 19.3),
            AgentStep(tool: "search_forum", arguments: ["query": text.agentSecondSearchQuery],
                      thought: text.agentThoughts[3], outcome: String(localized: "\(4) topics"),
                      startedAt: ago(19), finishedAt: ago(19)),
            read(batching, posts: 27, thought: 4, at: 18.8),
            read(higherLimit, posts: 9, thought: 5, at: 18.5),
            AgentStep(tool: "final_answer", thought: text.agentThoughts[6], outcome: String(localized: "Answered"),
                      startedAt: ago(18.2), finishedAt: ago(18))
        ]
        let urls = sources.map(\.url.absoluteString)
        run.answer = text.agentAnswer(urls[0], urls[1], urls[2], urls[3])
        run.initialAnswer = run.answer
        run.followUps = [
            ChatMessage(role: .user, content: text.agentFollowUpQuestion, createdAt: ago(17)),
            ChatMessage(role: .assistant, content: text.agentFollowUpAnswer, createdAt: ago(16))
        ]
        var olderRun = AgentRun(
            siteURL: meta.siteURL,
            goal: text.olderGoal,
            provider: sampleAgent.provider,
            model: sampleAgent.model
        )
        olderRun.result = .completed
        olderRun.createdAt = ago(60 * 4)
        olderRun.completedAt = ago(60 * 4)
        olderRun.answer = text.olderAnswer
        olderRun.initialAnswer = olderRun.answer
        olderRun.steps = [
            AgentStep(tool: "search_forum", arguments: ["query": text.olderSearchQuery], outcome: String(localized: "\(3) topics")),
            AgentStep(tool: "final_answer", outcome: String(localized: "Answered"))
        ]
        olderRun.topicIDs = [tips.topicID]

        // Saved Agent answers: one from a forum, one from an ordinary page.
        func savedAnswer(_ site: String, goal: String, answer: String, sources: [SavedSource], minutes: Double) -> AgentRun {
            var value = AgentRun(
                siteURL: site, goal: goal, provider: sampleAgent.provider, model: sampleAgent.model
            )
            value.loop = .agent
            value.result = .completed
            value.answer = answer
            value.initialAnswer = answer
            value.sources = sources
            value.createdAt = ago(minutes)
            value.completedAt = ago(minutes)
            return value
        }
        let closet = topic(meta, "101", "quiet-closet", "Which home server for a quiet closet? Fanless builds compared").url.absoluteString
        let emmc = topic(meta, "102", "emmc-died", "eMMC died after 20 months, what now?").url.absoluteString
        let n100 = topic(meta, "103", "n100-m2", "N100 boards with M.2: the short list").url.absoluteString
        let fanless = savedAnswer(
            meta.siteURL,
            goal: "Which fanless boxes do people regret?",
            answer: "Mostly the ones with **soldered eMMC storage**. Two owners say theirs wore out within two years of logging [S1](\(closet)/14) [S2](\(emmc)).\n\n- Boxes with an M.2 slot are the usual fix: swap the drive, keep the box [S3](\(n100)/3).\n- Throttling in a warm closet is a complaint, not a regret; a timed USB fan solves it [S1](\(closet)/14).",
            sources: [
                SavedSource(number: 1, title: "Which home server for a quiet closet? Fanless builds compared", url: "\(closet)/14", topicID: "101", postNumber: 14),
                SavedSource(number: 2, title: "eMMC died after 20 months, what now?", url: emmc, topicID: "102"),
                SavedSource(number: 3, title: "N100 boards with M.2: the short list", url: "\(n100)/3", topicID: "103", postNumber: 3)
            ],
            minutes: 90
        )
        let pageAnswer = savedAnswer(
            "https://news.example.com",
            goal: "Summarize the story about the new ferry line",
            answer: "The article reports that a new ferry line opens next spring, linking the harbour district with the airport in 18 minutes ([Harbour timetable](https://ferry.example.com/timetable)). Tickets start at 4 euros ([City budget 2027](https://city.example.com/budget)), and the city expects about 2,000 riders a day. Critics in the comments worry about noise near the old pier.",
            sources: [], // saved before the links of such answers were kept
            minutes: 200
        )

        var activities: [WorkRecord] = []
        func record(_ type: WorkType, _ topic: ForumTopic, _ minutes: Double, status: WorkStatus = .completed, text: String = String(localized: "Completed")) -> WorkRecord {
            var value = WorkRecord(type: type, siteURL: topic.siteURL, topicID: topic.topicID,
                                   title: topic.title, url: topic.url, provider: sampleProvider, model: sampleModel)
            value.status = status
            value.statusText = text
            value.createdAt = ago(minutes + 2)
            value.updatedAt = ago(minutes)
            value.completedAt = status.isTerminal ? ago(minutes) : nil
            return value
        }
        activities.append(record(.summary, tips, 6, text: String(localized: "Summarized \(88) posts")))
        activities.append(record(.chat, streaming, 45, text: String(localized: "Answered")))
        activities.append(record(.summary, longThreads, 120, status: .failed, text: String(localized: "Failed")))

        // Running samples advance like real jobs (every half second).
        var sampleTickers: [@MainActor (Int) -> Void] = []
        var currentRun = run
        if AssistantDebug.has("-dc-agent-running") {
            currentRun.result = nil
            currentRun.completedAt = nil
            currentRun.answer = ""
            currentRun.initialAnswer = ""
            currentRun.followUps = []
            currentRun.steps = Array(run.steps.prefix(4))
            currentRun.steps[3].finishedAt = nil
            currentRun.steps[3].outcome = ""
            var agentRecord = WorkRecord(
                type: .agent, siteURL: openAI.siteURL, topicID: "agent:" + run.id.uuidString,
                title: run.goal, url: sampleHome(openAI)!, provider: sampleAgent.provider, model: sampleAgent.model
            )
            agentRecord.status = .running
            agentRecord.statusText = text.agentRunningStatus
            progress.set(WorkProgress.agent(completedSteps: 3, maxSteps: 8, within: 0.1), for: agentRecord.id)
            activities.insert(agentRecord, at: 0)
            sampleTickers.append { [weak self] tick in
                // Reading, then summarizing, the step's topic.
                let within = min(0.1 + Double(tick) * 0.04, 0.95)
                self?.debugAdvanceSample(
                    recordID: agentRecord.id,
                    progress: WorkProgress.agent(completedSteps: 3, maxSteps: 8, within: within)
                )
            }
        }
        if AssistantDebug.has("-dc-summary-running") {
            let summaryRecord = record(.summary, openTopic, 0, status: .running, text: text.summaryRunningStatus)
            progress.set(0.62, for: summaryRecord.id)
            activities.insert(summaryRecord, at: 0)
            sampleTickers.append { [weak self] tick in
                // Parts 4…7 of 7, then the final pass, as a real run reports them.
                var tracker = SummaryProgressTracker()
                let part = min(3 + tick / 4, 7)
                if part < 7 {
                    tracker.apply(.batchStarted(level: 1, index: part, count: 7))
                    tracker.apply(.streamed(characters: (tick % 4) * 300))
                } else {
                    tracker.apply(.finalStarted(combining: true))
                    tracker.apply(.streamed(characters: (tick - 16) * 250))
                }
                self?.debugAdvanceSample(
                    recordID: summaryRecord.id,
                    progress: min(0.15 + 0.85 * tracker.fraction, SummaryProgressTracker.ceiling),
                    statusText: tracker.statusText
                )
            }
            streams.set(text.summaryStream, for: summaryRecord.id)
        }
        var watchedMeta = WatchedTopic(siteURL: meta.siteURL, topicID: tips.topicID, url: tips.url,
                                       title: tips.title, knownPostCount: 88)
        watchedMeta.newReplies = 3
        watchedMeta.lastCheckedAt = ago(8)
        var watchedStream = WatchedTopic(siteURL: openAI.siteURL, topicID: streaming.topicID, url: streaming.url,
                                         title: streaming.title, knownPostCount: 13)
        watchedStream.lastCheckedAt = ago(40)
        var watchedWorkingOn = WatchedTopic(siteURL: meta.siteURL, topicID: workingOn.topicID, url: workingOn.url,
                                            title: workingOn.title, knownPostCount: 3_412)
        watchedWorkingOn.newReplies = 1
        watchedWorkingOn.lastCheckedAt = ago(90)

        // Page state.
        let state = AssistantDebug.value("-dc-page-state").flatMap(PageContext.State.init(rawValue:)) ?? .topic
        let openForum = openTopic.siteURL == openAI.siteURL ? openAI : meta
        var context: PageContext
        var selected: ForumTopic?
        switch state {
        case .topic:
            selected = openTopic
            context = PageContext(url: openTopic.url, site: kind, siteURL: openForum.siteURL,
                                  forumName: openForum.name, topic: openTopic, state: .topic)
        case .forumHome:
            context = PageContext(url: sampleHome(openForum), site: kind, siteURL: openForum.siteURL,
                                  forumName: openForum.name, state: .forumHome)
        case .notForum:
            context = PageContext(url: URL(string: "https://www.apple.com/newsroom/"), state: .notForum)
        case .maybe:
            context = PageContext(url: URL(string: "https://forum.example.org/t/welcome-to-our-community/1234"), state: .maybe)
        case .loading:
            context = PageContext(url: nil, state: .loading)
        }

        // The run on the open forum is the selected one (below); the other
        // one finished a minute ago and is unseen.
        let readyRun = openForum.siteURL == openAI.siteURL ? olderRun : currentRun
        if AssistantDebug.has("-dc-answer-ready"), !AssistantDebug.has("-dc-agent-running") {
            var readyRecord = WorkRecord(
                type: .agent, siteURL: readyRun.siteURL, topicID: "agent:" + readyRun.id.uuidString,
                title: readyRun.goal, url: sampleHome(openAI)!, provider: sampleAgent.provider, model: sampleAgent.model
            )
            readyRecord.status = .completed
            readyRecord.statusText = String(localized: "Answered")
            readyRecord.createdAt = ago(3)
            readyRecord.completedAt = ago(1)
            activities.insert(readyRecord, at: 0)
        }

        applyDebugSeed(AssistantDebugSeed(
            forums: [meta, openAI, hackerNews],
            sessions: sessions,
            activities: activities,
            agentRuns: [currentRun, olderRun, fanless, pageAnswer],
            watchedTopics: [watchedMeta, watchedStream, watchedWorkingOn].filter {
                !AssistantDebug.has("-dc-not-following") || $0.topicKey != openTopic.topicKey
            },
            currentTopic: selected,
            currentForum: openForum,
            pageContext: context
        ))

        // Keep the seeded page state: later page loads must not replace it.
        browser.onPageContextChanged = { _ in }
        browser.ignoresNavigationFailures = true
        browser.homeSiteURL = openForum.siteURL
        // `-dc-forums-home` keeps the Forums home up: no page load at all.
        // A topic shows the sample's own page at the topic's address (invented
        // posts and usernames, nothing loaded), so no real person appears.
        if let url = context.url, !AssistantDebug.has("-dc-forums-home") {
            if state == .maybe {
                browser.loadSamplePage("<h1>Welcome to our community</h1>", at: url)
            } else if state == .topic {
                let isOpenAI = openForum.siteURL == openAI.siteURL
                browser.loadSamplePage(text.topicPageHTML(
                    forum: isOpenAI ? text.openAI : text.meta, title: openTopic.title,
                    page: isOpenAI ? text.streamingPage : text.tipsPage
                ), at: url)
            } else {
                browser.load(url)
            }
        }

        settings.hasCompletedOnboarding = true
        if !AssistantDebug.has("-dc-ask-terms") {
            settings.acceptedTermsVersion = TermsOfUse.currentVersion
        }
        var sampleSettings = settings
        sampleSettings.scriptsModel = nil
        sampleSettings.setModel(ModelSelection(provider: sampleProvider, model: sampleModel), for: .assistant)
        if !AssistantDebug.has("-dc-no-provider") {
            // `-dc-agent-model` names the Agent's model since the old Ask the forum role went (One loop 14).
            if AssistantDebug.value("-dc-agent-model") != nil, sampleAgent.supportsToolCalling {
                sampleSettings.setModel(sampleAgent, for: .browserAgent)
            } else if sampleProvider.supportsToolCalling {
                sampleSettings.setModel(ModelSelection(provider: sampleProvider, model: sampleModel), for: .browserAgent)
            } else if sampleAgent.supportsToolCalling {
                sampleSettings.setModel(sampleAgent, for: .browserAgent)
            }
        }
        if AssistantDebug.has("-dc-developer-mode") {
            sampleSettings.agentDeveloperMode = true
        }
        // In memory only: never sent anywhere unless the user starts work.
        if AssistantDebug.has("-dc-no-provider") {
            sampleSettings.setModel(ModelSelection(provider: .anthropic, model: sampleModel), for: .browserAgent)
            for provider in AIProvider.allCases where provider.requiresAPIKey {
                var configuration = sampleSettings.configuration(for: provider)
                configuration.apiKey = ""
                sampleSettings.setConfiguration(configuration, for: provider)
            }
        } else if sampleProvider == .anthropic {
            var configuration = sampleSettings.configuration(for: .anthropic)
            configuration.apiKey = "sample-key"
            sampleSettings.setConfiguration(configuration, for: .anthropic)
        }
        if sampleAgent.provider != sampleProvider, sampleAgent.provider.requiresAPIKey {
            var configuration = sampleSettings.configuration(for: sampleAgent.provider)
            configuration.apiKey = AssistantDebug.has("-dc-no-agent-key") || AssistantDebug.has("-dc-no-provider") ? "" : "sample-key"
            sampleSettings.setConfiguration(configuration, for: sampleAgent.provider)
        }
        // The sample has agreed to send content unless a test checks the consent page.
        if !AssistantDebug.has("-dc-ask-ai-consent") {
            for provider in AIProvider.allCases where provider.requiresDataConsent {
                sampleSettings.aiConsent[provider.rawValue] = .allowed(now)
            }
        }
        if sampleAgent != ModelSelection(provider: sampleProvider, model: sampleModel) {
            sampleSettings.favoriteModels = [ModelSelection(provider: sampleProvider, model: sampleModel), sampleAgent]
                .compactMap(FavoriteModel.init(selection:))
        }
        settings = sampleSettings
        if !AssistantDebug.has("-dc-no-provider") {
            if sampleProvider == .anthropic {
                discoveredModels[.anthropic] = AssistantDebug.sampleAnthropicModels
            }
            if sampleAgent.provider != sampleProvider,
               !AssistantDebug.has("-dc-no-agent-key"),
               sampleAgent.provider.requiresAPIKey {
                discoveredModels[sampleAgent.provider] = AssistantDebug.sampleModels(for: sampleAgent.provider)
            }
        }
        if !AssistantDebug.has("-dc-no-provider"),
           !AssistantDebug.has("-dc-no-agent-key"),
           AssistantDebug.value("-dc-browser-agent-demo") == nil,
           !AssistantDebug.has("-dc-browser-agent-live-key"),
           AssistantDebug.value("-dc-browser-agent-live-prompt") == nil {
            browserAgent.configureDebugModelClient(BrowserAgentDemoClient(mode: .forumSample))
        }

        if let mode = AssistantDebug.value("-dc-assistant-mode")?.lowercased() {
            assistantMode = AssistantMode.allCases.first { $0.rawValue.lowercased() == mode } ?? .summary
        }
        if AssistantDebug.has("-dc-open-history") { panelRoute = .history }
        if AssistantDebug.has("-dc-open-saved-answer") {
            // `-dc-open-saved-answer research`: the old Research run instead; `page`: the ordinary page's answer.
            savedAnswerRunID = switch AssistantDebug.value("-dc-open-saved-answer") {
            case "research": currentRun.id
            case "page": pageAnswer.id
            default: fanless.id
            }
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(1))
                self.openPanelRoute(.history)
            }
        }
        if AssistantDebug.has("-dc-answer-ready") { router.answersSeenAt = ago(5) }
        if !sampleTickers.isEmpty {
            let tickers = sampleTickers
            Task { @MainActor in
                for tick in 1...120 {
                    try? await Task.sleep(for: .milliseconds(500))
                    tickers.forEach { $0(tick) }
                }
            }
        }
        // Show the Assistant pane on iPhone once the UI is up (sent twice in
        // case the first arrives before ContentView observes it). Not on a
        // first run: the page shows with the drawer closed and its tip.
        guard !AssistantDebug.has("-dc-drawer-first-run") else { return }
        Task { @MainActor [weak self] in
            for delay in [500, 1200] {
                try? await Task.sleep(for: .milliseconds(delay))
                self?.requestAssistant()
            }
        }
    }
}
#endif

