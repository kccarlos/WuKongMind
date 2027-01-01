import Foundation

// MARK: - Live voice (WukongMind/Voice)
//
// AppModel is the voice layer's navigator: the tools call the navigation
// layer (AppModel+Navigation.swift) and the silent context reads the page.
// `VoiceController` (Voice/VoiceController.swift) starts sessions from the
// browser bar's microphone through `makeVoiceSession`.

extension AgentHandOff {
    /// The user edited the sentence just spoken: the Agent and the voice (`live`, when one is on) go on from the new
    /// words, and nothing runs for the old ones. False when the new words went nowhere, so the box keeps them.
    func correctSpoken(_ id: UUID, to text: String, in agent: BrowserAgentSession, live: VoiceSession?) -> Bool {
        guard let correction = agent.correctSpoken(id, to: text) else { return false }
        if correction.startedRun {
            // `start` stops the hand-off's own run, and keeps what it did for the cancel report. A waiting card goes
            // with it, unanswered.
            if !isRunning { agent.stop() }
        } else if let live {
            live.correct(forVoice(correction), agentHasIt: false)
            return true
        } else if agent.add(correction.meant) {
            return true
        }
        let hasStarted = start(correction.meant, corrects: true) == nil
        guard let live else { return hasStarted }
        let told = forVoice(correction)
        if hasStarted { live.tools.watchCorrectedHandOff(told.meant, turn: live.developerLog?.turnOfMessage[id]) }
        // A refused hand-off (the run limit) is voice's to explain.
        live.correct(told, agentHasIt: hasStarted)
        return true
    }

    /// Typed words: what looks like a password stays with the Agent. At a second edit, `heard` is typed too.
    private func forVoice(_ correction: SpokenCorrection) -> SpokenCorrection {
        var told = correction
        told.heard = VoiceChatSecrets.removed(from: correction.heard, known: secrets())
        told.meant = VoiceChatSecrets.removed(from: correction.meant, known: secrets())
        return told
    }
}

extension AppModel: VoiceNavigator {
    /// The posts on screen (at most `limit`) with their text, for Translate
    /// Posts on Screen.
    func postsOnScreenWithText(limit: Int) async -> [BrowsePostText] {
        guard let ref = currentTopicRef else { return [] }
        let posts = await postsOnScreen()
        var texts: [BrowsePostText] = []
        for post in posts.prefix(limit) {
            if let text = await postText(post.number, in: ref, facts: topicOverviews[ref.topicKey]?.facts) {
                texts.append(text)
            }
        }
        return texts
    }

    /// Translate Posts on Screen: up to eight posts.
    func postsToTranslate() async -> [BrowsePostText] {
        await postsOnScreenWithText(limit: 8)
    }

    // MARK: Hand-off (hand_off_to_agent)

    var isHandingOff: Bool { agentHandOff.isRunning }
    func startHandOff(_ request: String) -> String? { agentHandOff.start(request) }
    func handOffOutcome() async -> VoiceHandOffOutcome { await agentHandOff.outcome() }
    func cancelHandOff() -> String? { agentHandOff.cancel() }
    var handOffProgress: String? { agentHandOff.progress }

    /// The keyboard came up in the chat: voice stops hearing at once. On the iPhone it hears again when the drawer
    /// closes (`aiViewVisibilityChanged`); the split panel stays, so there the end of typing is enough.
    func composerFocusChanged(_ focused: Bool) {
        if focused || !router.usesDrawer { voice.session?.setPausedForTyping(focused) }
    }

    /// The user edited the sentence just spoken (`AgentHandOff.correctSpoken`).
    func correctSpoken(_ id: UUID, to text: String) -> Bool {
        // The sentence may have been the yes itself: what is about to be sent waits for a new answer.
        confirmationsInterrupted()
        let isCorrected = agentHandOff.correctSpoken(id, to: text, in: browserAgent, live: voice.isActive ? voice.session : nil)
        if isCorrected { voiceLog.corrected(id, to: text) }
        return isCorrected
    }

    var handOffWaitingCard: HandOffWaitingCard? {
        guard agentHandOff.isRunning else { return nil }
        let agent = agentHandOff.agent
        if let provider = agent.awaitingConsentProvider {
            return HandOffWaitingCard(id: "consent-\(provider.rawValue)", asks: "Permission to use \(provider.displayName)")
        }
        if let card = tabs.tabs.first(where: { $0.agentSession === agent })?.confirmations.pending.first {
            return HandOffWaitingCard(id: card.id.uuidString, asks: card.label ?? card.question)
        }
        // The review sheet is the app's, not the tab's: it is this run's when the run is at a script tool.
        if let id = scriptImporter.agentApprovalID,
           let tool = agent.runs.last?.toolCalls.last(where: \.isRunning)?.toolName, ["script_save", "script_update"].contains(tool) {
            return HandOffWaitingCard(id: id.uuidString, asks: "Review the script and choose whether to save it")
        }
        return nil
    }

    /// Only a read-aloud: any other playlist in the player goes on.
    func pauseReadAloud() {
        guard podcast.player.playlist?.id.hasPrefix(PodcastController.readAloudPlaylistID("")) == true else { return }
        podcast.player.pause()
    }

    /// Only a read-aloud, as above. The chunks still being made are dropped, so none starts after the stop.
    func stopReadAloud() -> Bool {
        let isLoaded = podcast.player.playlist?.id.hasPrefix(PodcastController.readAloudPlaylistID("")) == true
        guard isLoaded || podcast.readAloudID != nil else { return false }
        podcast.cancelReadAloud()
        pauseReadAloud()
        return true
    }

    /// The page's site, else the registry's fallback.
    var voiceSite: VoiceSite {
        sites.voiceSite(for: pageContext.site)
    }

    var pageTitle: String? {
        if let topicTitle = pageContext.topic?.title.trimmingCharacters(in: .whitespacesAndNewlines), !topicTitle.isEmpty {
            return topicTitle
        }
        let webTitle = BrowseText.pageTitle(browser.webView.title)
        if !webTitle.isEmpty {
            return webTitle
        }
        let current = browser.pageTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        return current.isEmpty || current == ForumBrowserModel.defaultPageTitle ? nil : current
    }

    func voiceTopicBrief() async -> VoiceTopicBrief? {
        guard let ref = currentTopicRef else { return nil }
        let overview = await topicOverview(siteURL: ref.siteURL, topicID: ref.topicID)
        let facts = overview?.facts
        let opening = facts != nil ? await postText(1, in: ref, facts: facts)?.text : nil
        let top = (facts?.posts ?? [])
            .filter { ($0.likeCount ?? 0) > 0 }
            .sorted { ($0.likeCount ?? 0) > ($1.likeCount ?? 0) }
            .prefix(5)
            .map { VoiceTopicBrief.Post(number: $0.number, username: $0.username, likes: $0.likeCount) }
        let solution = facts?.acceptedAnswer.map { answer in
            let username = answer.username ?? facts?.posts.first { $0.number == answer.postNumber }?.username ?? "someone"
            return VoiceTopicBrief.Post(number: answer.postNumber, username: username)
        }
        let summary = sessions[ref.topicKey].flatMap { session in
            let trimmed = session.summary.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : session.summary
        }
        return VoiceTopicBrief(
            topicKey: ref.topicKey,
            title: ref.title ?? overview?.title ?? "",
            forumName: pageContext.forumName,
            opening: opening,
            openingPoster: facts?.openingPoster,
            postCount: facts?.postsCount ?? overview?.postCount,
            solution: solution,
            topPosts: Array(top),
            summary: summary
        )
    }

    func postsOnScreen() async -> [VisiblePost] {
        await browser.postsOnScreen()
    }

    var openTopicID: String? {
        guard !browser.isForumsHomeRequested, pageContext.state == .topic else { return nil }
        return pageContext.topic?.topicID
    }

    var hasOpenPage: Bool {
        !browser.showsForumsHome && (browser.webView.url != nil || browser.currentURL != nil)
    }

    var openPageIsLearnedThread: Bool {
        guard !browser.isForumsHomeRequested, let url = pageContext.url?.absoluteString else { return false }
        return LearnedThreadReader.canReadOpenThread(url, learned: makeLearnedSiteContext(), scriptStore: scriptStore)
    }

    func pageReadableText() async -> String? {
        guard hasOpenPage,
              let body = (try? await browser.agentBridge.readablePageText())?
                  .trimmingCharacters(in: .whitespacesAndNewlines),
              !body.isEmpty else { return nil }
        guard let rawTitle = pageTitle?
            .replacingOccurrences(of: #"https?://\S+"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines),
            !rawTitle.isEmpty else {
            return body
        }
        let firstLine = body.components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty } ?? ""
        let titleAlreadyLeads = firstLine.caseInsensitiveCompare(rawTitle) == .orderedSame
            || firstLine.localizedCaseInsensitiveContains(rawTitle)
            || (firstLine.count >= max(8, rawTitle.count / 2) && rawTitle.localizedCaseInsensitiveContains(firstLine))
        return titleAlreadyLeads ? body : "\(rawTitle)\n\n\(body)"
    }

    /// Queues the topic's summary in the existing pipeline and waits for it
    /// (at most two minutes).
    func quickSummary(topicKey: String) async -> String? {
        if let saved = sessions[topicKey], !saved.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return saved.summary
        }
        guard let topic = pageContext.topic, topic.topicKey == topicKey else { return nil }
        enqueueSummary(for: topic)
        for _ in 0..<120 {
            try? await Task.sleep(for: .seconds(1))
            if Task.isCancelled { return nil }
            if let session = sessions[topicKey], !session.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return session.summary
            }
            if !activities.contains(where: { $0.topicKey == topicKey && $0.type == .summary && !$0.status.isTerminal }) {
                return nil
            }
        }
        return nil
    }

    // MARK: Session

    /// Providers the user can talk to: those with a key.
    var availableVoiceProviders: [VoiceProvider] {
        if VoiceDebug.isFake { return [.aiStudio] }
        return VoiceProvider.allCases.filter { !settings.configuration(for: $0.keyProvider).apiKey.isEmpty }
    }

    /// The provider a session would use: the chosen one, else one with a key.
    var voiceProvider: VoiceProvider? {
        let available = availableVoiceProviders
        return available.contains(settings.voice.provider) ? settings.voice.provider : available.first
    }

    /// The browser bar shows the microphone when voice is enabled on this device.
    var showsVoiceButton: Bool {
        settings.voiceEnabled
    }

    /// Checks which of the loaded Gemini models can hold the conversation. False when some couldn't be checked, nil
    /// when the page or the key is gone. A key for another address is not sent to Google just to check.
    func checkVoiceModels(again: Bool = false, with check: VoiceModelCheck? = nil) async -> Bool? {
        let check = check ?? VoiceModelCheck()
        let models = discoveredModels[.gemini] ?? []
        let configuration = settings.configuration(for: .gemini)
        let apiKey = configuration.apiKey
        #if DEBUG
        if AssistantDebug.isActive, apiKey == "sample-key" {
            voiceModelVerdicts = Dictionary(uniqueKeysWithValues: models.filter { $0.mayBeLive == true }.map { ($0.id, .suitable) })
            return true
        }
        #endif
        guard URL(string: configuration.baseURL)?.host() == URL(string: AIProvider.gemini.defaultBaseURL)?.host() else { return true }
        voiceModelVerdicts = check.saved(apiKey: apiKey)
        let verdicts = await check.verdicts(for: models, apiKey: apiKey, again: again)
        guard !Task.isCancelled, apiKey == settings.configuration(for: .gemini).apiKey else { return nil }
        voiceModelVerdicts = verdicts
        return models.allSatisfy { $0.mayBeLive != true || verdicts[$0.id] != nil }
    }

    /// The configuration for a session with the chosen provider (falling
    /// back to the one with a key), or why there can't be one.
    func voiceConfiguration() -> Result<VoiceSession.Configuration, VoiceSession.Failure> {
        guard settings.voiceEnabled else { return .failure(.disabled) }
        guard let provider = voiceProvider else { return .failure(.noKey) }
        if !VoiceDebug.isFake, !VoiceConsent.isGranted(provider, in: settings) {
            return .failure(.consentRequired)
        }
        if VoiceDebug.isFake {
            return .success(VoiceSession.Configuration(endpoint: .aiStudio, apiKey: "fake-key", settings: settings.voice))
        }
        let configuration = settings.configuration(for: provider.keyProvider)
        let endpoint: GeminiLive.Endpoint
        switch provider {
        case .aiStudio:
            endpoint = .aiStudio
        case .vertex:
            let project = GeminiLive.Endpoint.vertexProject(fromBaseURL: configuration.baseURL)
                ?? settings.voice.vertexProject.trimmingCharacters(in: .whitespacesAndNewlines)
            endpoint = .vertex(project: project, location: GeminiLive.Endpoint.vertexLocation)
        }
        return .success(VoiceSession.Configuration(
            endpoint: endpoint,
            apiKey: configuration.apiKey,
            model: settings.voiceModel(for: provider),
            settings: settings.voice
        ))
    }

    /// A session on the current page, wired to the page changes. The caller
    /// starts it (on the user's tap) and keeps it.
    func makeVoiceSession(
        audio: VoiceAudioIO,
        clock: VoiceClock = SystemVoiceClock(),
        transport: @escaping LiveTransportFactory = { WebSocketLiveTransport() },
        goingOnWith previous: VoiceSession.Resumption? = nil
    ) -> Result<VoiceSession, VoiceSession.Failure> {
        voiceConfiguration().map { configuration in
            var configuration = configuration
            #if DEBUG
            // A UI test on a slow machine takes longer than the quiet that ends voice; the test about it moves the clock.
            if VoiceDebug.isFake { configuration.settings.idleTimeout = VoiceDebug.stepsClock ? VoiceSettings.defaultIdleTimeout : .infinity }
            let usageStore: VoiceUsageStore? = suppressesPersistence ? nil : VoiceUsageStore()
            #else
            let usageStore: VoiceUsageStore? = VoiceUsageStore()
            #endif
            let session = VoiceSession(
                configuration: configuration,
                transport: transport,
                audio: audio,
                navigator: self,
                clock: clock,
                usage: usageStore
            )
            voiceLog.isRecording = settings.agentDeveloperMode
            voiceLog.holdsSound = settings.agentDeveloperMode && settings.keepsVoiceMissSound
            voiceLog.secrets = { [weak self] in self?.browserAgentRuntimeConfig.redactedSecrets ?? [] }
            voiceLog.chat = { [weak self] in self?.tabs.currentTab.conversationID }
            followTurns(clock: clock, voiceModel: configuration.model)
            session.developerLog = voiceLog
            session.secrets = voiceLog.secrets
            session.tools.registryBuilder = { [weak self] browse in
                self?.voiceToolRegistry(browse: browse) ?? ToolRegistry(tools: ToolRegistry.browseTools(browse: browse))
            }
            session.tools.authorizeProvider = { [weak self] provider, baseURL in
                guard let self else { throw AssistantError.aiConsentRequired(provider) }
                try await self.authorizeSending(to: provider, baseURL: baseURL, mayAsk: true)
            }
            attachChat(to: session, goingOnWith: previous?.chat)
            // Voice turns join the one conversation (design-one-loop.md "Voice").
            session.onTranscript = { [weak self] role, text, date in
                guard let self, let message = self.browserAgent.appendVoiceTurn(role, text: text, at: date), role == .voiceUser else { return }
                self.voiceLog.finishedWords(text, message: message)
            }
            let subscription = pageChanges.sink { [weak session] page in session?.pageChanged(page) }
            voicePageSubscription = subscription
            // The topic brief wants the post count and the solution.
            prefetchesTopicFacts = true
            return session
        }
    }

    /// The chat as the ring's pull opens it: there is one about a page, also from Home over it, or an empty
    /// tab's own. False without either and under the tab overview.
    func openChatForAgent() -> Bool {
        guard browser.currentURL != nil || homeHasChat, !router.isTabOverviewPresented else { return false }
        if browser.currentURL != nil { browser.hideForumsHome() }
        return showAIView()
    }

    /// The voice session's tools on the page as it is now: the registry's
    /// `.voice` tools (`browse_move` and `read_aloud`).
    func voiceToolRegistry(browse: BrowseToolContext) -> ToolRegistry {
        browse.isOnForum = makeForumToolContext() != nil
        return ToolRegistry.m3(context: AgentToolContext(
            bridge: browser.agentBridge,
            workspace: agentWorkspace,
            scriptStore: scriptStore,
            settings: AgentToolSettings(redactedSecrets: browserAgentRuntimeConfig.redactedSecrets),
            capabilities: capabilityToolContext,
            browse: browse
        ), surface: .voice)
    }

    /// The Agent's reader tools for the run in tab `tabID`.
    func readerToolContext(tabID: String) -> ReaderToolContext {
        let isInFront: @MainActor @Sendable () -> Bool = { [weak self] in self?.tabs.currentTab.id == tabID }
        return ReaderToolContext(
            isInFront: isInFront,
            findSite: { [weak self] in self?.sitesNamed($0) ?? ([], nil) },
            openTopic: { [weak self] topicID, landing in
                guard let self, let id = topicID ?? self.pageContext.topic?.topicID else {
                    return BrowseResult(status: .unavailable, shown: "No forum thread is open; pass a topic_id.")
                }
                return await self.openTopic(.topic(id), at: landing, while: isInFront)
            },
            focus: { [weak self] in await self?.focus($0, while: isInFront) ?? BrowseResult(status: .unavailable, shown: "The browser isn't available.") },
            showCards: { [weak self] urls, titles in
                guard let self else { return BrowseResult(status: .unavailable, shown: "The browser isn't available.") }
                // Newest first: the parser keeps a limited number of links.
                let shapes = self.browserAgent.runs.reversed().flatMap { $0.toolCalls.reversed().compactMap(\.shape) }
                return self.showCards(urls, titles: titles, shapes: shapes)
            },
            openChat: { [weak self] in self?.openChatForAgent() ?? false }
        )
    }

    /// The toast, once it can be shown: Wukong ducks first, in under a second.
    var noticeToShow: TabClosedToastState? { voice.wukong.isStanding ? nil : tabClosedToast }

    /// The session is over: stop feeding it and fetching facts for it.
    func voiceSessionEnded() {
        confirmationsLoseVoice()
        voicePageSubscription = nil
        prefetchesTopicFacts = false
    }
}
