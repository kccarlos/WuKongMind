import Foundation
import SwiftUI

// MARK: - Onboarding and Settings support (UI engineer B)
//
// - `OnboardingStep`                 the three first-run steps, in order (pure)
// - `FirstRunStage`                  step 3, the Agent's first run in the real browser
// - `ProviderGuide`                  per-provider help text and key/download links (pure)
// - `SettingsPage`                   Settings sub-pages (navigation values)
// - `loadModelsInline()`             model discovery; returns an error message or nil
// - `clearSavedData(forSiteURL:)`    deletes a forum's summaries, chats, runs, and watches (keeps the forum)
// - `clearAllSavedData()`            the same for every forum
// - `savedItemCount(forSiteURL:)`    how many saved items a forum has
// - `applyOnboardingDebugArguments()` DEBUG launch arguments for screenshots

/// The first-run steps (design-unified.md §5): pick a model, open a site, try
/// the Agent once. Steps 1 and 2 are pages in a cover (a form sheet on iPad);
/// step 3 runs over the real browser once the cover has closed.
enum OnboardingStep: Int, CaseIterable, Identifiable, Hashable, Comparable {
    case model
    case site
    case tryAgent

    var id: Int { rawValue }

    static func < (lhs: OnboardingStep, rhs: OnboardingStep) -> Bool { lhs.rawValue < rhs.rawValue }

    static var first: OnboardingStep { .model }
    static var last: OnboardingStep { .tryAgent }

    var next: OnboardingStep? { OnboardingStep(rawValue: rawValue + 1) }
    var previous: OnboardingStep? { OnboardingStep(rawValue: rawValue - 1) }
    var isFirst: Bool { self == .first }
    var isLast: Bool { self == .last }

    /// Short title used for accessibility ("Step 2 of 3: Open a site").
    var title: String {
        switch self {
        case .model: String(localized: "Pick a model", comment: "First-run step 1")
        case .site: String(localized: "Open a site", comment: "First-run step 2")
        case .tryAgent: String(localized: "Try the Agent once", comment: "First-run step 3")
        }
    }

    var accessibilityLabel: String {
        String(localized: "Step \(rawValue + 1) of \(Self.allCases.count): \(title)", comment: "First-run progress for VoiceOver: step number, total, step title")
    }

    /// Steps shown as pages in the cover (step 3 is in the browser).
    var isPage: Bool { self != .tryAgent }

    /// Steps the user may go on from without doing them.
    var allowsSkip: Bool { self == .model }

    /// Steps with text fields, where swiping between pages is disabled so
    /// editing text never flips the page.
    var hasTextInput: Bool { self == .model || self == .site }

    /// Parses a DEBUG `-dc-onboarding-step` value: a 1-based number or a name.
    static func parse(_ value: String) -> OnboardingStep? {
        if let number = Int(value) {
            return OnboardingStep(rawValue: number - 1)
        }
        let lowered = value.lowercased()
        return allCases.first { String(describing: $0).lowercased() == lowered }
    }
}

/// Step 3 while it runs over the browser (`AppModel.firstRun`).
enum FirstRunStage: Equatable {
    /// Two suggestions and the input box.
    case prompts
    /// The first run ended (or was skipped): the "You're set" card.
    case done
}

extension AppModel {
    /// "Try It in Safari" on the Share how-to opens this page.
    nonisolated static let shareTryURL = URL(string: "https://meta.discourse.org/latest")!

    /// The two suggestions of step 3 (design-unified.md §5): each is a sentence
    /// the user could have typed.
    nonisolated static var firstRunSuggestions: [String] {
        [
            String(localized: "Make this page easier to read", comment: "First-run step 3 suggestion"),
            String(localized: "Hide everything but the article", comment: "First-run step 3 suggestion")
        ]
    }

    /// Whether the app is showing in Chinese (the walkthrough's forum order).
    nonisolated static var appLanguageIsChinese: Bool {
        Bundle.main.preferredLocalizations.first?.hasPrefix("zh") == true
    }

    /// The walkthrough's starter sites: ordinary public web pages (with Chinese
    /// Wikipedia first when the app language is Chinese).
    nonisolated static func onboardingSuggestions(chineseFirst: Bool = appLanguageIsChinese) -> [SuggestedSite] {
        guard chineseFirst else { return suggestedSites }
        let zhWikipedia = SuggestedSite(
            name: String(localized: "Wikipedia (Chinese)", comment: "Starter site name for Chinese Wikipedia"),
            siteURL: "https://zh.wikipedia.org",
            description: String(localized: "Free encyclopedia you can read and summarize.", comment: "Description of a suggested starter site")
        )
        return [zhWikipedia] + suggestedSites.filter { $0.siteURL != "https://en.wikipedia.org" }
    }
}

/// Help text and links for choosing and connecting an AI provider (matches the
/// provider table in the README).
struct ProviderGuide: Equatable {
    /// One-line "good to know".
    var blurb: String
    /// Where to get a key (hosted) or the app (local).
    var link: URL
    var linkTitle: String
    /// Extra advice shown under the fields.
    var note: String?
    /// A local server (Ollama, LM Studio): the link downloads the app.
    var isLocal = false

    static func guide(for provider: AIProvider) -> ProviderGuide {
        switch provider {
        case .appleIntelligence:
            ProviderGuide(
                blurb: String(localized: "Built in and private. Runs on this device or on Apple’s Private Cloud Compute; nothing goes anywhere else. No key needed."),
                link: URL(string: "https://www.apple.com/apple-intelligence/")!,
                linkTitle: String(localized: "About Apple Intelligence"),
                note: String(localized: "Needs iOS 26 or later on a device that supports Apple Intelligence, with Apple Intelligence turned on in Settings.")
            )
        case .openRouter:
            ProviderGuide(
                blurb: String(localized: "One key, hundreds of models. An easy place to start."),
                link: URL(string: "https://openrouter.ai/keys")!,
                linkTitle: String(localized: "Get a key at openrouter.ai")
            )
        case .openAI:
            ProviderGuide(
                blurb: String(localized: "GPT models from OpenAI."),
                link: URL(string: "https://platform.openai.com/api-keys")!,
                linkTitle: String(localized: "Get a key at platform.openai.com")
            )
        case .anthropic:
            ProviderGuide(
                blurb: String(localized: "Claude models from Anthropic."),
                link: URL(string: "https://console.anthropic.com/settings/keys")!,
                linkTitle: String(localized: "Get a key at console.anthropic.com")
            )
        case .groq:
            ProviderGuide(
                blurb: String(localized: "Very fast open models."),
                link: URL(string: "https://console.groq.com/keys")!,
                linkTitle: String(localized: "Get a key at console.groq.com")
            )
        case .gemini:
            ProviderGuide(
                blurb: String(localized: "Gemini models from Google."),
                link: URL(string: "https://aistudio.google.com/app/apikey")!,
                linkTitle: String(localized: "Get a key in Google AI Studio")
            )
        case .vertexAI:
            ProviderGuide(
                blurb: String(localized: "Gemini models through your Google Cloud project."),
                link: URL(string: "https://console.cloud.google.com/apis/credentials")!,
                linkTitle: String(localized: "Get a key in the Google Cloud console"),
                note: String(localized: "Use a Vertex AI API key. The model list is built in; you can also type any Gemini model ID that your project can use.")
            )
        case .ollama:
            ProviderGuide(
                blurb: String(localized: "Runs on your own computer. No key needed."),
                link: URL(string: "https://ollama.com/download")!,
                linkTitle: String(localized: "Download Ollama"),
                note: String(localized: "Use your computer’s network address (for example http://192.168.1.20:11434), not localhost, and start Ollama with OLLAMA_HOST=0.0.0.0 so your iPhone or iPad can reach it."),
                isLocal: true
            )
        case .xAI:
            ProviderGuide(
                blurb: String(localized: "Grok models from xAI."),
                link: URL(string: "https://console.x.ai")!,
                linkTitle: String(localized: "Get a key at console.x.ai")
            )
        case .deepSeek:
            ProviderGuide(
                blurb: String(localized: "DeepSeek’s chat and reasoning models."),
                link: URL(string: "https://platform.deepseek.com/api_keys")!,
                linkTitle: String(localized: "Get a key at platform.deepseek.com")
            )
        case .lmStudio:
            ProviderGuide(
                blurb: String(localized: "Runs on your own computer. No key needed."),
                link: URL(string: "https://lmstudio.ai")!,
                linkTitle: String(localized: "Download LM Studio"),
                note: String(localized: "Turn on “Serve on Local Network” in LM Studio and use your computer’s network address (for example http://192.168.1.20:1234/v1).", comment: "“Serve on Local Network” is the name of a setting in LM Studio (English UI)."),
                isLocal: true
            )
        case .nvidia:
            ProviderGuide(
                blurb: String(localized: "Open models hosted by NVIDIA."),
                link: URL(string: "https://build.nvidia.com/settings/api-keys")!,
                linkTitle: String(localized: "Get a key at build.nvidia.com")
            )
        }
    }
}

extension AppModel {
    /// Opens a provider's key or info page in the app's own browser tab so no
    /// onboarding or Settings button jumps straight to an external store page.
    func openProviderGuideLink(_ url: URL) {
        if !settings.hasCompletedOnboarding {
            completeOnboarding()
        }
        router.onboardingReplay = .none
        router.item = nil
        needsProviderSetup = nil
        requestedSettingsPage = nil
        requestedScriptID = nil
        router.isTabOverviewPresented = false
        if router.drawerPhase == .shown {
            router.closeDrawer()
        }
        if tabs.openTab(url: url, inFront: true) == nil {
            browser.load(url)
        }
    }
}

/// Settings sub-pages (navigation destinations).
enum SettingsPage: String, CaseIterable, Identifiable, Hashable {
    case provider
    case agent
    case scripts
    case sites
    case browser
    case forums
    case watched
    case voice
    case readAloud = "readaloud"
    case gestures
    case sync
    case data
    case help
    case sharing
    case acknowledgements

    var id: String { rawValue }

    var title: String {
        switch self {
        case .provider: String(localized: "Models", comment: "Settings page: AI models for Agent and Summaries, answer language, and provider keys")
        case .agent: String(localized: "Agent", comment: "Settings page: Agent step limits, safety, audit log, developer mode and site search")
        case .scripts: String(localized: "Scripts & tools", comment: "Settings page: per-site userscripts and saved site tools")
        case .sites: String(localized: "Sites", comment: "Settings page: pinned sites, followed topics, reading pace and ad blocking")
        case .browser: String(localized: "Browser")
        case .forums: String(localized: "Pinned sites", comment: "Settings page: pinned and visited sites")
        case .watched: String(localized: "Following", comment: "Settings page: followed topics and new-reply checks")
        case .voice: String(localized: "Voice", comment: "Settings page: the live voice conversation with Google Gemini")
        case .readAloud: String(localized: "Read aloud", comment: "Settings page: the voice that reads summaries and answers aloud")
        case .gestures: String(localized: "How the gestures work", comment: "Settings page: the four gestures of voice, each with a small moving picture")
        case .sync: String(localized: "iCloud Sync")
        case .data: String(localized: "Data & privacy")
        case .help: String(localized: "Help & about")
        case .sharing: String(localized: "Share from Safari or Chrome")
        case .acknowledgements: String(localized: "Licences")
        }
    }

    var systemImage: String {
        switch self {
        case .provider: "cpu"
        case .agent: "sparkles"
        case .scripts: "curlybraces"
        case .sites: "globe"
        case .browser: "safari.fill"
        case .forums: "pin.fill"
        case .watched: "bell.fill"
        case .voice: "waveform"
        case .readAloud: "speaker.wave.2.fill"
        case .gestures: "hand.draw"
        case .sync: "icloud.fill"
        case .data: "hand.raised.fill"
        case .help: "questionmark"
        case .sharing: "square.and.arrow.up"
        case .acknowledgements: "doc.text"
        }
    }

    var tint: Color {
        self == .agent ? DCTheme.gold : DCTheme.ink
    }

    /// Parses a DEBUG `-dc-show-settings` value; "root" or unknown → nil.
    static func parse(_ value: String) -> SettingsPage? {
        SettingsPage(rawValue: value.lowercased())
    }
}

/// App version text for About ("1.0 (1)").
enum AppVersion {
    static func text(info: [String: Any]? = Bundle.main.infoDictionary) -> String {
        let version = info?["CFBundleShortVersionString"] as? String ?? "—"
        let build = info?["CFBundleVersion"] as? String ?? "—"
        return "\(version) (\(build))"
    }

    static let repositoryURL = URL(string: "https://github.com/kccarlos/WuKongMind")!
    private static let siteBaseURL = "https://kccarlos.github.io/WuKongMind/"

    /// Returns the localized website URL for `path` (e.g. `"privacy/"`, `"terms/"`).
    static func siteURL(path: String = "", language: String = AppLanguage.current) -> URL {
        let prefix = switch language {
        case "zh-Hans", "zh-Hant": "\(language)/"
        default: ""
        }
        return URL(string: "\(siteBaseURL)\(prefix)\(path)")!
    }

    static var websiteURL: URL { siteURL() }
    static var supportURL: URL { siteURL(path: "support/") }
    static var privacyPolicyURL: URL { siteURL(path: "privacy/") }
    static var termsURL: URL { siteURL(path: "terms/") }
}

extension AppModel {

    /// Loads a provider's model list into `discoveredModels`. Returns an
    /// error message, or nil on success (or when its settings changed meanwhile).
    func loadModelsInline(provider: AIProvider) async -> String? {
        if case .failure(let message) = await discoverModels(provider: provider) { return message }
        return nil
    }

    /// Saved summaries, chats, agent runs, and watched topics for a forum.
    func savedItemCount(forSiteURL siteURL: String) -> Int {
        sessions.values.filter { $0.siteURL == siteURL && ($0.hasSummary || !$0.history.isEmpty) }.count
            + agentRuns.filter { $0.siteURL == siteURL }.count
            + watchedTopics.filter { $0.siteURL == siteURL }.count
    }

    var totalSavedItemCount: Int {
        sessions.values.filter { $0.hasSummary || !$0.history.isEmpty }.count
            + agentRuns.count
            + watchedTopics.count
    }

    /// Site URLs that have saved data, including forums no longer in the list.
    var siteURLsWithSavedData: [String] {
        var seen = Set<String>()
        let all = sessions.values.filter { $0.hasSummary || !$0.history.isEmpty }.map(\.siteURL)
            + agentRuns.map(\.siteURL)
            + watchedTopics.map(\.siteURL)
        return all.filter { !$0.isEmpty && seen.insert($0).inserted }
    }

    /// Whether there are any saved items, sessions, or activity.
    var hasAnySavedData: Bool {
        !siteURLsWithSavedData.isEmpty || !activities.isEmpty || !sessions.isEmpty
    }

    /// Deletes a forum's saved summaries, chats, activity, agent runs,
    /// and watched topics; active work is cancelled first. The forum stays.
    ///
    /// Drafts are kept on purpose (they are unsent text, not saved data),
    /// except a follow-up draft for an agent run that was deleted.
    func clearSavedData(forSiteURL siteURL: String) {
        clearRecentlyClosed(forSiteURL: siteURL) // before the runs go: entries match by their archived runs
        for record in activities where record.siteURL == siteURL && !record.status.isTerminal {
            cancel(record: record)
        }
        for record in activities where record.siteURL == siteURL {
            deleteActivity(id: record.id)
        }
        for run in agentRuns where run.siteURL == siteURL {
            deleteAgentRun(id: run.id)
        }
        for watched in watchedTopics where watched.siteURL == siteURL {
            unwatch(topicKey: watched.topicKey)
        }
        for session in sessions.values where session.siteURL == siteURL {
            deleteSession(topicKey: session.topicKey)
        }
        deleteTaskRecords(ofSite: siteURL)
    }

    func clearAllSavedData() {
        var seen = Set<String>()
        let allSites = (sessions.values.map(\.siteURL) + agentRuns.map(\.siteURL)
            + watchedTopics.map(\.siteURL) + activities.map(\.siteURL))
            .filter { !$0.isEmpty && seen.insert($0).inserted }
        for siteURL in allSites {
            clearSavedData(forSiteURL: siteURL)
        }
        podcast.deleteAll()
        aiService.summarySections.removeAll()
        clearRecentlyClosed() // tab numbering restarts below: an old entry's id would clash with a new tab
        tabs.resetToSingleHomeTab()
        tabStateStore.removeAll()
        save()
        deleteAllHistory()
        deleteTaskRecords(.range(from: .distantPast, to: .distantFuture))
    }
}

#if DEBUG
/// DEBUG launch arguments for QA and screenshots (see `applyOnboardingDebugArguments`).
enum OnboardingDebug {
    static var arguments: [String] { ProcessInfo.processInfo.arguments }

    static func value(after flag: String) -> String? {
        guard let index = arguments.firstIndex(of: flag), index + 1 < arguments.count else {
            return nil
        }
        return arguments[index + 1]
    }

    /// `-dc-onboarding-step N|name` opens the walkthrough on that step.
    static var initialStep: OnboardingStep? {
        value(after: "-dc-onboarding-step").flatMap(OnboardingStep.parse)
    }

    /// `-dc-show-settings root|<page>` presents Settings on launch.
    static var settingsPage: String? { value(after: "-dc-show-settings") }
}

extension AppModel {
    /// - `-dc-reset`               shows the Terms gate and walkthrough again (no data is deleted)
    /// - `-dc-onboarding-step N`   walkthrough on step N (1-based) or a step name (3: the Agent's first run over the browser)
    /// - `-dc-ask-terms`           resets Terms acceptance so the Terms gate shows
    /// - `-dc-skip-onboarding`     marks the walkthrough done (UI tests)
    /// - `-dc-show-settings <page>` Settings on launch (root, provider, forums, …)
    /// - `-dc-panel-settings [page]` opens Settings (a sheet) once the page is up
    /// - `-dc-no-animations`      turns UIKit/SwiftUI animations off (UI tests)
    /// - `-dc-keychain-sync-probe` also skips the walkthrough so the probe alert shows
    func applyOnboardingDebugArguments() {
        let arguments = OnboardingDebug.arguments
        let asksTerms = arguments.contains("-dc-ask-terms")
        let resets = arguments.contains("-dc-reset")
        if arguments.contains("-dc-panel-settings") {
            // The route itself is set once the page is up (WukongMindApp).
            settings.hasCompletedOnboarding = true
            if !asksTerms { settings.acceptedTermsVersion = TermsOfUse.currentVersion }
        }
        if resets {
            settings.hasCompletedOnboarding = false
            settings.acceptedTermsVersion = 0
        } else if OnboardingDebug.initialStep != nil {
            settings.hasCompletedOnboarding = false
            if !asksTerms { settings.acceptedTermsVersion = TermsOfUse.currentVersion }
        }
        // Step 3 runs over the browser, so it needs no walkthrough.
        if OnboardingDebug.initialStep == .tryAgent {
            settings.hasCompletedOnboarding = true
            if !asksTerms && !resets { settings.acceptedTermsVersion = TermsOfUse.currentVersion }
            firstRun = .prompts
        }
        // The keychain probe's alert can't show over the walkthrough cover.
        if arguments.contains("-dc-skip-onboarding") || OnboardingDebug.settingsPage != nil
            || arguments.contains(KeychainSyncProbe.launchArgument) {
            settings.hasCompletedOnboarding = true
            if !asksTerms && !resets {
                settings.acceptedTermsVersion = TermsOfUse.currentVersion
            }
        }
        if asksTerms {
            settings.acceptedTermsVersion = 0
        }
        // UI tests: skip transitions so each tap settles at once (CI speed).
        if arguments.contains("-dc-no-animations") {
            UIView.setAnimationsEnabled(false)
        }
        applyDrawerDebugArguments()
    }
}
#endif
