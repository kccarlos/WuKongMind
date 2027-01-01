import Foundation

/// Continue on a saved answer: a new tab on its page, with the question, the answer and the sources as the chat so
/// far. Nothing is sent until the user asks.
extension AppModel {
    /// It has an answer, and a page to open: the chat belongs to a page.
    func canContinueSavedAnswer(_ run: AgentRun) -> Bool {
        !SavedAnswerView.mainAnswer(of: run).isEmpty && savedAnswerHome(run) != nil
    }

    func continueSavedAnswer(_ run: AgentRun) async {
        guard let home = savedAnswerHome(run) else { return }
        guard tabs.canOpenTab else {
            presentError(BrowserTabs.personTabLimitMessage)
            return
        }
        let page = await lastPage(of: run) ?? home
        guard let tab = tabs.openTab(url: page) else { return }
        let sources = SavedAnswerView.sources(of: run, sessions: sessions, parse: linkParser(for: run))
        let notes = run.research == nil ? nil : await researchStore.load(run.id.uuidString)?.notesForChat
        tab.agentSession.restoreConversation(Self.conversation(continuing: run, sources: sources, researchNotes: notes))
        // Saved with the tab from now on.
        tab.agentSession.onConversationChanged?()
        savedAnswerRunID = nil
        dismissHistoryIfNeeded()
        assistantMode = .browserAgent
        panelRoute = .topic
        showAIView()
    }

    private func savedAnswerHome(_ run: AgentRun) -> URL? {
        ([run.siteURL] + run.sources.map(\.url)).lazy.compactMap(URL.init(string:)).first(where: ForumBrowserModel.isBrowsableURL)
    }

    /// A saved answer knows its site, not its page. History knows the page: the site's last one before the question,
    /// at most a day before it.
    private func lastPage(of run: AgentRun) async -> URL? {
        guard let host = HistoryHost.of(run.siteURL) else { return nil }
        let asked = HistoryTimelineCursor(at: run.createdAt.timeIntervalSince1970, source: .item, id: 0)
        let visit = await historyStore().timeline(type: .pages, host: host, after: asked, limit: 1).rows.first
        guard let visit, run.createdAt.timeIntervalSince(visit.at) < 24 * 60 * 60, let url = URL(string: visit.ref),
              ForumBrowserModel.isBrowsableURL(url), ForumSite.parse(siteURL: run.siteURL) == nil || ForumSite.isSameForum(url: url, siteURL: run.siteURL)
        else { return nil }
        return url
    }

    /// The chat as it stood: one finished turn for the question, one for each follow-up of an old Research run.
    static func conversation(continuing run: AgentRun, sources: [AgentSources.Source], researchNotes: String? = nil) -> SavedAgentConversation {
        var turns = [(question: run.goal, answer: SavedAnswerView.mainAnswer(of: run))]
        for message in run.followUps {
            if message.role == .user { turns.append((message.content, "")) } else { turns[turns.count - 1].answer = message.content }
        }
        var conversation = SavedAgentConversation(messages: [], runs: [], tokenUsage: .zero, history: [])
        for (index, turn) in turns.enumerated() where !turn.answer.isEmpty {
            let at = run.createdAt.addingTimeInterval(Double(index))
            var entry = BrowserAgentRun(
                id: UUID(), prompt: turn.question, toolCalls: [], assistantText: turn.answer,
                state: .completed(steps: 0, duration: 0), tokenUsage: .zero, startedAt: at, duration: 0
            )
            entry.savedToHistory = true
            if index == 0 { entry.research = run.research }
            entry.continuedFrom = ContinuedAnswer(
                savedID: run.id, siteURL: run.siteURL, knownLinks: run.knownLinks, sources: index == 0 ? sources.map(SavedSource.init) : []
            )
            conversation.runs.append(entry)
            conversation.messages += [
                BrowserAgentMessage(role: .user, text: turn.question, runID: entry.id, createdAt: at),
                BrowserAgentMessage(role: .assistant, text: turn.answer, runID: entry.id, createdAt: at)
            ]
            let note = index == 0 ? "From an answer saved on \(run.createdAt.formatted(.iso8601)). Its pages may have changed since, and \(researchNotes == nil ? "what was read then is not kept" : "of what was read then only notes are kept").\n\n" : ""
            conversation.history += [
                .user("\(note)\(index == 0 ? sourceNote(sources) + (researchNotes ?? "") : "")The user's message:\n\(turn.question)"),
                .assistant(text: turn.answer, toolCalls: [])
            ]
        }
        return conversation
    }

    /// The sources for the model. Their titles are words of web pages: wrapped like a tool result, one short line each,
    /// and never in the assistant's own message.
    private static func sourceNote(_ sources: [AgentSources.Source]) -> String {
        guard !sources.isEmpty else { return "" }
        let lines = sources.map { source in
            let title = source.title.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            return "- \(title.count > 100 ? String(title.prefix(100)) + "…" : title): \(source.url.absoluteString)\(source.cited ? "" : " (read, not cited)")"
        }
        return "The sources of that answer, as saved:\n"
            + UntrustedWebContent.wrap(lines.joined(separator: "\n"), toolName: "saved_sources") + "\n\n"
    }
}
