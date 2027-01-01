import Foundation

// MARK: - Which chat live voice may see
//
// - The chat of the tab in front when voice starts. Changing tabs does not send another tab's chat, and New
//   conversation or closing the tab ends it: a reconnect then sends none of its rounds.
// - A conversation that rested goes on with the same chat and is told only what is new in it. When that chat ended or
//   a saved one was deleted, the next tap starts a new conversation: the old one still knows it.
// - Older chats are the finished records in History, so one deleted there is gone here too.
// - An answer that was saved to History and deleted from there is left out, also while its tab still shows it.
// - The consent is read again for every note and look-up. The app has no private browsing.

extension AppModel {
    /// Gives `session` the chat, for as long as the consent for its endpoint stands. After a rest it stays the chat
    /// of before, whichever tab is in front.
    func attachChat(to session: VoiceSession, goingOnWith previous: VoiceChatScope? = nil) {
        let provider: VoiceProvider = session.configuration.endpoint.isVertex ? .vertex : .aiStudio
        let conversationID = previous?.conversationID ?? tabs.currentTab.conversationID
        let savedBefore = savedChats(with: conversationID)
        session.chatScope = { [weak self] in
            VoiceChatScope(conversationID: conversationID, saved: savedBefore.union(self?.savedChats(with: conversationID) ?? []))
        }
        session.chatRecord = { [weak self] in
            guard let self, VoiceConsent.isGranted(provider, in: self.settings) else { return nil }
            return self.voiceChatNote(conversationID: conversationID)
        }
        session.tools.lookUpChats = { [weak self] words in
            guard let self, VoiceConsent.isGranted(provider, in: self.settings) else { return nil }
            let chats = self.agentRuns.filter(\.isFinished)
                .map { VoiceOlderChat(date: $0.createdAt, asked: $0.goal, answer: $0.answer) }
            return VoiceChatRecord.passages(matching: words, in: chats, secrets: self.browserAgentRuntimeConfig.redactedSecrets)
        }
    }

    private var savedChats: Set<UUID> { Set(agentRuns.filter(\.isFinished).map(\.id)) }

    /// Also the archived answers that were continued in this conversation: voice gets them with its rounds.
    private func savedChats(with conversationID: UUID) -> Set<UUID> {
        let session = tabs.tabs.first { $0.conversationID == conversationID }?.agentSession
        session?.loadConversationIfNeeded()
        let runs = session?.runs ?? []
        return savedChats.union(runs.compactMap(\.continuedFrom?.savedID).filter(isArchivedAnswer))
    }

    private func isArchivedAnswer(_ id: UUID) -> Bool { isArchived(key: "a:" + id.uuidString) }

    /// Whether a conversation that rested may go on: the same key and model, and nothing it may have heard of the typed
    /// chat was deleted since. An answer that moved to the archive is still there.
    func canGoOn(with resumption: VoiceSession.Resumption, at now: Date) -> Bool {
        guard case .success(let configuration) = voiceConfiguration(), resumption.usable(by: configuration, at: now) else { return false }
        guard let chat = resumption.chat else { return true }
        return tabs.tabs.contains { $0.conversationID == chat.conversationID }
            && chat.saved.subtracting(savedChats).allSatisfy { archivedEntry(key: "a:" + $0.uuidString) != nil }
    }

    private func voiceChatNote(conversationID: UUID) -> String? {
        var chat: [BrowserAgentRun] = []
        if let session = tabs.tabs.first(where: { $0.conversationID == conversationID })?.agentSession {
            session.loadConversationIfNeeded()
            chat = session.runs
        }
        // An earlier round of this chat is no older chat.
        let older = agentRuns.filter { saved in saved.isFinished && !chat.contains { Self.isRecord(saved, of: $0) } }
        return VoiceChatRecord.note(
            rounds: VoiceChatRecord.rounds(of: chat, isDeleted: isDeletedFromHistory),
            olderTitles: older.sorted { $0.createdAt > $1.createdAt }.map(\.goal),
            secrets: browserAgentRuntimeConfig.redactedSecrets
        )
    }

    /// History had the answer and has no record of it now: the person deleted it there.
    private func isDeletedFromHistory(_ run: BrowserAgentRun) -> Bool {
        if let id = run.continuedFrom?.savedID { return !agentRuns.contains { $0.id == id } && !isArchivedAnswer(id) }
        return !agentRuns.contains { Self.isRecord($0, of: run) } && wasDeletedFromHistory(run)
    }

    /// A continued answer by its id, any other by the start alone: the goal can differ from the prompt shown.
    private static func isRecord(_ saved: AgentRun, of run: BrowserAgentRun) -> Bool {
        if let id = run.continuedFrom?.savedID { return saved.id == id }
        return abs(saved.createdAt.timeIntervalSince(run.startedAt)) < 0.05
    }
}
