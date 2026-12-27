import CryptoKit
import SwiftUI
import XCTest
@testable import WukongMind

/// Settings and data that change while work is running: provider switches,
/// key edits, limits, forum removal, clearing data, resets, onboarding
/// replays, watched-topic checks, and shared links.
@MainActor
final class StateTransitionTests: XCTestCase {
    private let site = "https://forum.example.com"
    private let other = "https://other.example.org"

    override func setUp() async throws {
        StateForumStub.reset()
    }

    override func tearDown() async throws {
        StateForumStub.reset()
    }

    // MARK: 1. Provider / model switches

    /// Two summaries run while the user switches to a favorite model: the
    /// running ones keep their provider and stream, the queued one starts
    /// with the new selection, and each records what it ran with.
    func testRunningWorkKeepsItsProviderAndQueuedWorkUsesTheNewOne() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .ollama, model: "model-a")

        for id in ["1", "2", "3"] { XCTAssertTrue(app.enqueueSummary(for: topic(id))) }
        try await waitUntil { harness.ai.waiting == 2 }
        let running = app.activities.filter { $0.status == .running }
        XCTAssertEqual(running.count, 2)

        app.activateFavorite(FavoriteModel(provider: .lmStudio, model: "model-b"), for: .assistant)
        // The header reads the selection: it changes at once.
        XCTAssertEqual(app.settings.assistantModel.provider, .lmStudio)
        XCTAssertEqual(app.selectedConfiguration.model, "model-b")
        // Running streams are untouched and not mixed.
        for record in running {
            XCTAssertEqual(app.streams.text(for: record.id), "[ollama/model-a]")
            XCTAssertEqual(record.provider, .ollama)
        }

        harness.ai.gated = false
        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }

        let calls = harness.ai.calls.filter { $0.kind == "summary" }
        XCTAssertEqual(calls.count, 3)
        XCTAssertEqual(calls.prefix(2).map(\.label), ["ollama/model-a", "ollama/model-a"])
        XCTAssertEqual(calls.last?.label, "lmstudio/model-b")
        XCTAssertEqual(app.activities.first { $0.topicID == "3" }?.provider, .lmStudio)
        XCTAssertEqual(app.activities.first { $0.topicID == "3" }?.model, "model-b")
        XCTAssertEqual(app.sessions[topic("1").topicKey]?.model, "model-a")
        XCTAssertEqual(app.sessions[topic("3").topicKey]?.provider, .lmStudio)
        XCTAssertTrue(app.streams.isEmpty)
        XCTAssertTrue(app.activities.allSatisfy { $0.status == .completed })
    }

    // MARK: 2. Key and base URL edits

    func testKeyEditsMidRunKeepTheStartingKeyAndLaterWorkFailsClearly() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .openAI, model: "gpt-test", key: "key-1")
        XCTAssertTrue(app.isProviderReady(for: .assistant))

        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        try await waitUntil { harness.ai.waiting == 1 }
        setKey(app, "key-2")
        var configuration = app.selectedConfiguration
        configuration.baseURL = "https://proxy.example.com/v1"
        app.setConfiguration(configuration, for: .openAI)
        setKey(app, "")
        XCTAssertFalse(app.isProviderReady(for: .assistant))

        harness.ai.gated = false
        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(harness.ai.calls.first?.configuration.apiKey, "key-1")
        XCTAssertEqual(harness.ai.calls.first?.configuration.baseURL, AIProvider.openAI.defaultBaseURL)
        XCTAssertEqual(app.activities.first?.status, .completed)

        // Work started after the key was deleted fails with a clear message.
        XCTAssertTrue(app.enqueueSummary(for: topic("2")))
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        let failed = try XCTUnwrap(app.activities.first { $0.topicID == "2" })
        XCTAssertEqual(failed.status, .failed)
        XCTAssertTrue(failed.error.contains("isn’t connected"), failed.error)
        XCTAssertEqual(harness.ai.calls.count, 1)

        setKey(app, "key-3")
        XCTAssertTrue(app.isProviderReady(for: .assistant))
    }

    /// Typing a key writes nothing per keystroke; the last value is written
    /// once edits pause or when the app leaves the foreground.
    func testKeyTypingIsCoalescedAndTheLastValueIsFlushedOnBackground() async throws {
        let harness = makeHarness()
        let app = harness.app
        app.settingsSaveDelay = .seconds(60)
        app.settings.assistantModel = ModelSelection(provider: .openAI, model: (.openAI as AIProvider).defaultModel)
        let savesBefore = harness.store.saveCount
        let writesBefore = harness.keys.writeCount

        var typed = ""
        for character in "sk-live-12345" {
            typed.append(character)
            setKey(app, typed)
            app.saveSettings()
        }
        XCTAssertEqual(harness.keys.writeCount, writesBefore)
        XCTAssertEqual(harness.store.saveCount, savesBefore)

        app.handleScenePhase(.background)
        XCTAssertEqual(harness.keys.writeCount, writesBefore + 1)
        XCTAssertEqual(harness.keys.value(for: .openAI), "sk-live-12345")
        XCTAssertEqual(harness.store.saveCount, savesBefore + 1)
        XCTAssertEqual(harness.store.load().settings.assistantModel.provider, .openAI)
        XCTAssertEqual(harness.store.load().settings.configuration(for: .openAI).apiKey, "", "keys never go in the snapshot")

        // Nothing pending: a second background does not write again.
        app.handleScenePhase(.background)
        XCTAssertEqual(harness.store.saveCount, savesBefore + 1)

        // The trailing save also fires on its own.
        app.settingsSaveDelay = .milliseconds(30)
        setKey(app, "sk-live-67890")
        try await waitUntil { harness.keys.value(for: .openAI) == "sk-live-67890" }

        let reloaded = AppModel(store: harness.store)
        XCTAssertEqual(reloaded.settings.configuration(for: .openAI).apiKey, "sk-live-67890")
    }

    func testSliderDragWritesTheSnapshotOnce() async throws {
        let harness = makeHarness()
        let app = harness.app
        app.settingsSaveDelay = .milliseconds(50)
        let savesBefore = harness.store.saveCount
        for value in stride(from: 20_000, through: 200_000, by: 5_000) {
            app.settings.summaryBatchLimit = value
            app.saveSettings()
        }
        XCTAssertEqual(harness.store.saveCount, savesBefore)
        try await waitUntil { harness.store.saveCount > savesBefore }
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(harness.store.saveCount, savesBefore + 1)
        XCTAssertEqual(harness.store.load().settings.summaryBatchLimit, 200_000)
    }

    /// A connection test for the old configuration finishing after the user
    /// changed provider or key must not report on the new one.
    func testStaleConnectionTestResultIsDropped() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .openAI, model: "gpt-test", key: "key-1")

        async let stale = app.testConnection()
        try await waitUntil { harness.ai.waiting == 1 }
        setKey(app, "key-2")
        harness.ai.releaseAll()
        let staleResult = await stale
        XCTAssertEqual(staleResult, .stale)
        XCTAssertNotEqual(app.providerTestState(for: .openAI, model: "gpt-test"), .success)
        XCTAssertNil(app.presentedError)

        // A newer test supersedes an older one for the same configuration.
        async let first = app.testConnection()
        try await waitUntil { harness.ai.waiting == 1 }
        async let second = app.testConnection()
        try await waitUntil { harness.ai.waiting == 2 }
        harness.ai.releaseAll()
        let firstResult = await first
        let secondResult = await second
        XCTAssertEqual(firstResult, .stale)
        XCTAssertEqual(secondResult, .success)
        XCTAssertEqual(secondResult, .success)

        // Test & save: a stale result is neither success nor failure.
        harness.ai.failConnection = true
        let task = Task { await app.testAndSaveProvider() }
        try await waitUntil { harness.ai.waiting == 1 }
        app.settings.assistantModel = ModelSelection(provider: .anthropic, model: (.anthropic as AIProvider).defaultModel)
        harness.ai.releaseAll()
        let state = await task.value
        XCTAssertEqual(state, .idle)
    }

    /// Test & save records its result per key and model; one that finishes
    /// after the key or the model changed is dropped and shows as untested.
    func testProviderCheckResultIsDroppedWhenKeyOrModelChanges() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .openAI, model: "gpt-test", key: "key-1")

        let ok = Task { await app.testAndSaveProvider(scope: .role(.assistant)) }
        try await waitUntil { harness.ai.waiting == 1 }
        XCTAssertEqual(app.providerTestState(for: .openAI, model: "gpt-test"), .testing)
        harness.ai.releaseAll()
        let okState = await ok.value
        XCTAssertEqual(okState, .success)
        XCTAssertEqual(app.providerTestState(for: .openAI, model: "gpt-test"), .success)
        XCTAssertEqual(app.providerTestState(for: .openAI, model: "gpt-other"), .idle)

        // The key changes while a test runs.
        let byKey = Task { await app.testAndSaveProvider(scope: .role(.assistant)) }
        try await waitUntil { harness.ai.waiting == 1 }
        setKey(app, "key-2", for: .openAI)
        harness.ai.releaseAll()
        let byKeyState = await byKey.value
        XCTAssertEqual(byKeyState, .idle)
        XCTAssertEqual(app.providerTestState(for: .openAI, model: "gpt-test"), .idle)

        // The model changes while a test runs.
        let byModel = Task { await app.testAndSaveProvider(scope: .role(.assistant)) }
        try await waitUntil { harness.ai.waiting == 1 }
        app.selectModel(ModelSelection(provider: .openAI, model: "gpt-new"), for: .role(.assistant))
        harness.ai.releaseAll()
        let byModelState = await byModel.value
        XCTAssertEqual(byModelState, .idle)
        XCTAssertEqual(app.providerTestState(for: .openAI, model: "gpt-test"), .idle)
        XCTAssertEqual(app.providerTestState(for: .openAI, model: "gpt-new"), .idle)
    }

    func testProviderCheckKeepsMissingAgentModelSeparateFromProviderWideCheck() async {
        let harness = makeHarness()
        let app = harness.app
        harness.ai.gated = false
        setKey(app, "key-1", for: .anthropic)
        app.selectModel(ModelSelection(provider: .anthropic, model: ""), for: .role(.browserAgent))
        let selection = app.selection(for: .browserAgent)

        let connected = await app.testAndSaveProvider(.anthropic)
        XCTAssertEqual(connected, .success)
        XCTAssertEqual(app.providerTestState(for: .anthropic), .success)
        XCTAssertEqual(app.providerTestState(for: .anthropic, model: selection.model), .idle)
        XCTAssertFalse(app.isBrowserAgentReady)

        let missingModel = await app.testAndSaveProvider(scope: .role(.browserAgent))
        XCTAssertEqual(missingModel, .failure("Choose a model for the agent first."))
        XCTAssertEqual(app.providerTestState(for: .anthropic, model: selection.model), missingModel)
        XCTAssertEqual(app.providerTestState(for: .anthropic), .idle)
    }

    func testProviderCheckKeepsNewerResultWhenOlderTestFinishesLast() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .openAI, model: "gpt-test", key: "key-1")

        let older = Task { await app.testAndSaveProvider() }
        try await waitUntil { harness.ai.waiting == 1 }
        let newer = Task { await app.testAndSaveProvider() }
        try await waitUntil { harness.ai.waiting == 2 }

        harness.ai.releaseLast()
        let newerState = await newer.value
        XCTAssertEqual(newerState, .success)
        harness.ai.releaseFirst()
        let olderState = await older.value
        XCTAssertEqual(olderState, .idle)
        XCTAssertEqual(app.providerTestState(for: .openAI, model: "gpt-test"), .success)
    }

    func testProviderCheckKeepsProviderWideTestRunningWhenRoleTestFinishes() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .openAI, model: "gpt-test", key: "key-1")

        let role = Task { await app.testAndSaveProvider() }
        try await waitUntil { harness.ai.waiting == 1 }
        let provider = Task { await app.testAndSaveProvider(.openAI) }
        try await waitUntil { harness.ai.waiting == 2 }

        harness.ai.releaseFirst()
        let roleState = await role.value
        XCTAssertEqual(roleState, .idle)
        XCTAssertEqual(app.providerTestState(for: .openAI), .testing)
        harness.ai.releaseAll()
        let providerState = await provider.value
        XCTAssertEqual(providerState, .success)
    }

    func testProviderCheckClearsOldProviderWhenRoleSwitchesDuringTest() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .openAI, model: "gpt-test", key: "key-1")

        let older = Task { await app.testAndSaveProvider() }
        try await waitUntil { harness.ai.waiting == 1 }
        select(app, .anthropic, model: "claude-test", key: "key-2")
        let newer = Task { await app.testAndSaveProvider() }
        try await waitUntil { harness.ai.waiting == 2 }

        harness.ai.releaseFirst()
        let olderState = await older.value
        XCTAssertEqual(olderState, .testing)
        XCTAssertEqual(app.providerTestState(for: .openAI, model: "gpt-test"), .idle)
        XCTAssertEqual(app.providerTestState(for: .anthropic, model: "claude-test"), .testing)
        harness.ai.releaseAll()
        let newerState = await newer.value
        XCTAssertEqual(newerState, .success)
    }

    // MARK: 3. Model discovery

    func testModelsDiscoveredForAnOldProviderAreIgnored() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .openAI, model: "gpt-test", key: "key-1")
        app.discoveredModels = [
            .openAI: [DiscoveredModel(id: "kept-until-its-address-changes")],
            .groq: [DiscoveredModel(id: "groq-old")]
        ]

        // Lists are per provider: switching a role's provider keeps them.
        app.settings.assistantModel = ModelSelection(provider: .groq, model: (.groq as AIProvider).defaultModel)
        XCTAssertEqual(app.discoveredModels[.openAI], [DiscoveredModel(id: "kept-until-its-address-changes")])

        async let result = app.discoverModels(provider: .openAI)
        try await waitUntil { harness.ai.waiting == 1 }
        var configuration = app.settings.configuration(for: .openAI)
        configuration.baseURL = "https://proxy.example.com/v1"
        app.setConfiguration(configuration, for: .openAI)
        XCTAssertNil(app.discoveredModels[.openAI], "an address change clears that provider's list")
        XCTAssertEqual(app.discoveredModels[.groq], [DiscoveredModel(id: "groq-old")], "other providers keep theirs")
        harness.ai.releaseAll()
        let outcome = await result
        XCTAssertEqual(outcome, .stale)
        XCTAssertNil(app.discoveredModels[.openAI])

        harness.ai.gated = false
        let fresh = await app.discoverModels(provider: .groq)
        XCTAssertEqual(fresh, .success)
        XCTAssertEqual(app.discoveredModels[.groq], [DiscoveredModel(id: "groq-model")])

        // Changing a provider's API key also invalidates its cached model list.
        var groqConfig = app.settings.configuration(for: .groq)
        groqConfig.apiKey = "new-groq-key"
        app.setConfiguration(groqConfig, for: .groq)
        XCTAssertNil(app.discoveredModels[.groq], "an API key change clears that provider's list")
    }

    func testModelDiscoveryTreatsHTTP404AsEmptyAndFormatsRefusedKey() async {
        let harness = makeHarness()
        let app = harness.app
        harness.ai.gated = false
        select(app, .openAI, model: "gpt-test", key: "key-1")

        harness.ai.discoverError = AssistantError.http(404, "Not Found")
        let notListed = await app.discoverModels(provider: .openAI)
        XCTAssertEqual(notListed, .success)
        XCTAssertEqual(app.discoveredModels[.openAI], [])

        harness.ai.discoverError = AssistantError.http(401, #"{"error":{"message":"invalid_api_key"}}"#)
        let refused = await app.discoverModels(provider: .openAI)
        XCTAssertEqual(refused, .failure("The key was refused (401). Check it above."))
    }

    func testTrimmingKeyOnTestAndSaveInvalidatesInFlightDiscoveryAndAllowsReload() async throws {
        let harness = makeHarness()
        let app = harness.app
        var configuration = app.settings.configuration(for: .openAI)
        configuration.apiKey = "  sk-test-key \n"
        configuration.baseURL = "  https://api.openai.com/v1  "
        configuration.model = "gpt-test"
        app.setConfiguration(configuration, for: .openAI)

        // Start a discovery call with the untrimmed configuration, then trim via Test & Save.
        async let inFlight = app.discoverModels(provider: .openAI)
        try await waitUntil { harness.ai.waiting == 1 }

        let saveTask = Task { await app.testAndSaveProvider(.openAI) }
        try await waitUntil { harness.ai.waiting == 2 }
        XCTAssertEqual(app.settings.configuration(for: .openAI).apiKey, "sk-test-key")
        XCTAssertEqual(app.settings.configuration(for: .openAI).baseURL, "https://api.openai.com/v1")
        XCTAssertNil(app.discoveredModels[.openAI])

        harness.ai.gated = false
        harness.ai.releaseAll()
        let firstOutcome = await inFlight
        let saveState = await saveTask.value
        XCTAssertEqual(firstOutcome, .stale)
        XCTAssertEqual(saveState, .success)

        // Reloading after the trim succeeds and populates the provider's model cache.
        let reloaded = await app.discoverModels(provider: .openAI)
        XCTAssertEqual(reloaded, .success)
        XCTAssertEqual(app.discoveredModels[.openAI], [DiscoveredModel(id: "openai-model")])
    }

    func testARefreshKeepsTheModelListAndAFailureDoesNotDropIt() {
        typealias Section = ProviderModelsSection
        let cached = [DiscoveredModel(id: "m")]
        func state(needsKey: Bool = false, _ cached: [DiscoveredModel]?, loading: Bool, error: String? = nil) -> Section.ListState {
            Section.listState(needsKey: needsKey, cached: cached, isLoading: loading, error: error)
        }
        XCTAssertEqual(state(nil, loading: true), .loading)
        XCTAssertEqual(state(nil, loading: false), .loading, "not asked yet")
        XCTAssertEqual(state(cached, loading: true), .loaded(cached), "a refresh keeps the rows")
        XCTAssertEqual(state(cached, loading: false, error: "no"), .failed("no"), "the rows stay under it")
        XCTAssertEqual(state([], loading: false), .empty)
        // AppModel drops the cache when the key or address changes, so an old key's list cannot be here.
        XCTAssertEqual(state(needsKey: true, cached, loading: false), .noKey)
    }

    func testProviderModelRowKeepsSubcontrolsHiddenFromVoiceOver() {
        let harness = makeHarness()
        let app = harness.app
        select(app, .anthropic, model: "claude-sonnet-5-5", key: "sk-ant-test")
        app.selectModel(ModelSelection(provider: .anthropic, model: "claude-sonnet-5-5"), for: .role(.browserAgent))
        app.discoveredModels[.anthropic] = [
            DiscoveredModel(id: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5"),
            DiscoveredModel(id: "claude-haiku-5-5", displayName: "Claude Haiku 5.5")
        ]

        let host = UIHostingController(
            rootView: NavigationStack {
                Form {
                    ProviderModelsSection(app: app, provider: .anthropic)
                }
            }
        )
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map(UIWindow.init(windowScene:)) ?? UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        host.view.layoutIfNeeded()
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        host.view.layoutIfNeeded()

        var menuButtons: [UIButton] = []
        func findMenuButtons(in view: UIView) {
            if let button = view as? UIButton, button.showsMenuAsPrimaryAction {
                menuButtons.append(button)
            }
            for subview in view.subviews {
                findMenuButtons(in: subview)
            }
        }
        findMenuButtons(in: host.view)
        XCTAssertEqual(menuButtons.count, 2, "Expected one native UIMenu button per rendered provider model row")

        let titles = Set(menuButtons.compactMap { $0.menu?.title })
        XCTAssertEqual(titles, ["claude-sonnet-5-5", "claude-haiku-5-5"])

        for button in menuButtons {
            XCTAssertFalse(button.isAccessibilityElement, "Trailing ⋯ UIMenu button must not be a separate VoiceOver focus stop")
            XCTAssertTrue(button.accessibilityElementsHidden)
            XCTAssertEqual(button.superview?.isAccessibilityElement, false)
            XCTAssertEqual(button.superview?.accessibilityElementsHidden, true)

            var enclosingCell: UICollectionViewCell?
            var cursor = button.superview
            while let current = cursor {
                if let cell = current as? UICollectionViewCell {
                    enclosingCell = cell
                    break
                }
                cursor = current.superview
            }
            XCTAssertNotNil(enclosingCell)
            if let cell = enclosingCell {
                var controls: [UIControl] = []
                func collectControls(in view: UIView) {
                    if let control = view as? UIControl {
                        controls.append(control)
                    }
                    for subview in view.subviews {
                        collectControls(in: subview)
                    }
                }
                collectControls(in: cell)
                XCTAssertEqual(controls.count, 1, "Leading favorite star must not create an extra UIControl inside the row cell")
                XCTAssertTrue(controls.allSatisfy { !$0.isAccessibilityElement })
            }
        }
    }

    func testAddedByNameRowExposesDestructiveRemoveMenuAndDisablesWhileUsed() throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .anthropic, model: "claude-haiku-5-5", key: "sk-ant-test")
        app.selectModel(ModelSelection(provider: .anthropic, model: "my-gateway/claude-x"), for: .role(.browserAgent))
        app.addCustomModel("my-gateway/claude-x", for: .anthropic)
        app.discoveredModels[.anthropic] = [
            DiscoveredModel(id: "claude-haiku-5-5", displayName: "Claude Haiku 5.5")
        ]

        let host = UIHostingController(
            rootView: NavigationStack {
                Form {
                    ProviderModelsSection(app: app, provider: .anthropic)
                }
            }
        )
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map(UIWindow.init(windowScene:)) ?? UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }

        func allActions(in menu: UIMenu) -> [UIAction] {
            menu.children.flatMap { element -> [UIAction] in
                if let action = element as? UIAction { return [action] }
                if let submenu = element as? UIMenu { return allActions(in: submenu) }
                return []
            }
        }

        func menuByTitle() -> [String: UIMenu] {
            host.view.layoutIfNeeded()
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
            host.view.layoutIfNeeded()
            var result: [String: UIMenu] = [:]
            func walk(_ view: UIView) {
                if let button = view as? UIButton, button.showsMenuAsPrimaryAction, let menu = button.menu {
                    result[menu.title] = menu
                }
                for subview in view.subviews { walk(subview) }
            }
            walk(host.view)
            return result
        }

        var menus = menuByTitle()
        let listedMenu = try XCTUnwrap(menus["claude-haiku-5-5"])
        XCTAssertNil(
            allActions(in: listedMenu).first { $0.title == "Remove" },
            "Fetched model rows must not offer destructive Remove"
        )

        let addedMenuWhileUsed = try XCTUnwrap(menus["my-gateway/claude-x"])
        let disabledRemove = try XCTUnwrap(allActions(in: addedMenuWhileUsed).first { $0.title == "Remove" })
        XCTAssertTrue(disabledRemove.attributes.contains(.destructive))
        XCTAssertTrue(disabledRemove.attributes.contains(.disabled))
        XCTAssertEqual(disabledRemove.subtitle, "Used for Agent")

        app.selectModel(ModelSelection(provider: .anthropic, model: "claude-haiku-5-5"), for: .role(.browserAgent))
        menus = menuByTitle()
        let addedMenuWhenUnused = try XCTUnwrap(menus["my-gateway/claude-x"])
        let enabledRemove = try XCTUnwrap(allActions(in: addedMenuWhenUnused).first { $0.title == "Remove" })
        XCTAssertTrue(enabledRemove.attributes.contains(.destructive))
        XCTAssertFalse(enabledRemove.attributes.contains(.disabled))
        XCTAssertNil(enabledRemove.subtitle)
    }

    func testAppleIntelligenceRowDisablesUseForAgentWithItsReason() throws {
        let app = makeHarness().app
        let shown = hostModels(app, .appleIntelligence)
        let menu = try XCTUnwrap(shown.menuButtons().first?.menu)
        let actions = menu.children.flatMap { ($0 as? UIMenu)?.children ?? [$0] }.compactMap { $0 as? UIAction }
        let agent = try XCTUnwrap(actions.first { $0.title == "Use for Agent" })
        XCTAssertTrue(agent.attributes.contains(.disabled))
        XCTAssertEqual(agent.subtitle, "Needs a tool-calling model")
        let summaries = try XCTUnwrap(actions.first { $0.title == "Use for Summaries" })
        XCTAssertFalse(summaries.attributes.contains(.disabled))
    }

    func testAModelListShowsSixUntilExpandedAndOffersSearchAboveTwenty() {
        for (count, searches) in [(20, 0), (21, 1)] {
            let app = makeHarness().app
            select(app, .anthropic, model: "model-01", key: "sk-ant-test")
            app.selectModel(ModelSelection(provider: .anthropic, model: "model-01"), for: .role(.browserAgent))
            app.discoveredModels[.anthropic] = (1...count).map {
                DiscoveredModel(id: String(format: "model-%02d", $0), displayName: "Model \($0)")
            }
            let shown = hostModels(app, .anthropic)
            XCTAssertEqual(shown.menuButtons().count, ProviderModelsSection.initialVisibleCount, "\(count) models")
            XCTAssertEqual(shown.views(UITextField.self).count, searches, "search field with \(count) models")
        }
    }

    private struct HostedModels {
        let root: UIView
        @MainActor func views<T: UIView>(_ type: T.Type) -> [T] {
            var found: [T] = []
            func walk(_ view: UIView) {
                if let match = view as? T { found.append(match) }
                view.subviews.forEach(walk)
            }
            walk(root)
            return found
        }
        @MainActor func menuButtons() -> [UIButton] { views(UIButton.self).filter(\.showsMenuAsPrimaryAction) }
    }

    /// The provider page's Models section in a window.
    private func hostModels(_ app: AppModel, _ provider: AIProvider) -> HostedModels {
        let host = UIHostingController(rootView: NavigationStack { Form { ProviderModelsSection(app: app, provider: provider) } })
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map(UIWindow.init(windowScene:)) ?? UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.rootViewController = host
        window.makeKeyAndVisible()
        addTeardownBlock { @MainActor in
            window.isHidden = true
            window.rootViewController = nil
        }
        host.view.layoutIfNeeded()
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        host.view.layoutIfNeeded()
        return HostedModels(root: host.view)
    }

    // MARK: 4. Limits and instructions

    func testLimitsAndInstructionsAreTakenWhenWorkStarts() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .ollama, model: "model-a")
        app.settings.summaryBatchLimit = 30_000
        app.settings.forumContextLimit = 40_000
        app.settings.systemPrompt = "Global A"
        harness.ai.gated = false
        // The fetch of topic 1 waits, so the edits land after the job started.
        StateForumStub.gate(path: "/raw/1")

        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        try await waitUntil { StateForumStub.isWaiting }
        XCTAssertEqual(app.activities.first?.status, .running)
        app.settings.summaryBatchLimit = 100_000
        app.settings.forumContextLimit = 90_000
        app.settings.systemPrompt = "Global B"
        StateForumStub.release()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }

        XCTAssertEqual(harness.ai.calls.last?.batchLimit, 30_000)
        XCTAssertEqual(harness.ai.calls.last?.customPrompt, "Global A")

        // The next job uses the new values; per-topic instructions win.
        app.select(topic: topic("2"))
        app.setInstructions("Topic two only", topicKey: topic("2").topicKey)
        XCTAssertTrue(app.enqueueSummary(for: topic("2")))
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(harness.ai.calls.last?.batchLimit, 100_000)
        XCTAssertEqual(harness.ai.calls.last?.customPrompt, "Topic two only")
    }

    // MARK: 5. Forums

    func testRemovingTheOpenForumWithItsDataMidRun() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .ollama, model: "model-a")
        app.recordVisit(siteURL: other, kind: .discourse, name: "Other", iconURL: nil)
        app.recordVisit(siteURL: site, kind: .discourse, name: "Example", iconURL: nil)
        app.pin(try XCTUnwrap(app.forum(for: site)))
        harness.deliver(topicPage(topic("1")))
        XCTAssertEqual(app.currentForum?.siteURL, site)

        for id in ["1", "2", "3"] { XCTAssertTrue(app.enqueueSummary(for: topic(id))) }
        try await waitUntil { harness.ai.waiting == 2 }

        app.removeForum(try XCTUnwrap(app.forum(for: site)), deleteData: true)
        XCTAssertNil(app.forum(for: site))
        XCTAssertTrue(app.activities.isEmpty)
        XCTAssertTrue(app.sessions.isEmpty)
        XCTAssertEqual(app.currentForum?.siteURL, other)
        XCTAssertTrue(app.pinnedForums.isEmpty)

        // The provider answers anyway: nothing comes back.
        harness.ai.gated = false
        harness.ai.releaseAll()
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(app.sessions.filter { $0.value.siteURL == site && $0.value.hasSummary }.isEmpty)
        XCTAssertTrue(app.activities.isEmpty)
        XCTAssertTrue(app.streams.isEmpty)
        XCTAssertEqual(harness.ai.calls.count, 2, "the queued job never started")

        // Still browsing the removed forum: it is not added straight back.
        harness.deliver(topicPage(topic("4")))
        XCTAssertNil(app.forum(for: site))
        // After visiting another forum, coming back adds it as a recent forum.
        harness.deliver(topicPage(topic("9", site: other)))
        harness.deliver(topicPage(topic("5")))
        XCTAssertEqual(app.forum(for: site)?.isPinned, false)
        XCTAssertEqual(app.currentForum?.siteURL, site)
    }

    func testRemovingAForumWithoutItsDataLetsItsWorkFinish() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .ollama, model: "model-a")
        app.recordVisit(siteURL: site, kind: .discourse, name: "Example", iconURL: nil)
        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        try await waitUntil { harness.ai.waiting == 1 }

        app.removeForum(try XCTUnwrap(app.forum(for: site)), deleteData: false)
        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(app.activities.first?.status, .completed)
        XCTAssertTrue(app.sessions[topic("1").topicKey]?.hasSummary ?? false)
        XCTAssertNil(app.forum(for: site))
    }

    /// Owner decision 2: the forum record is gone, so work that has to read the
    /// site ends in an explicit failure (no spinner, nothing half-written).
    /// Work already past its read keeps going (see the test above).
    func testQueuedWorkOfARemovedForumFailsExplicitly() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .ollama, model: "model-a")
        app.recordVisit(siteURL: site, kind: .discourse, name: "Example", iconURL: nil)
        for id in ["1", "2", "3"] { XCTAssertTrue(app.enqueueSummary(for: topic(id))) }
        try await waitUntil { harness.ai.waiting == 2 }
        let queued = try XCTUnwrap(app.activities.first { $0.status == .queued })

        app.removeForum(try XCTUnwrap(app.forum(for: site)), deleteData: false)
        let failed = try XCTUnwrap(app.activities.first { $0.id == queued.id })
        XCTAssertEqual(failed.status, .failed, "it never starts")
        XCTAssertEqual(failed.error, AssistantError.noForum.localizedDescription)
        XCTAssertEqual(app.presentedError, AssistantError.noForum.localizedDescription)

        harness.ai.gated = false
        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(app.activities.filter { $0.status == .completed }.count, 2, "the two summaries past their read finished")
        XCTAssertEqual(app.activities.first { $0.id == queued.id }?.status, .failed)
        XCTAssertEqual(harness.ai.calls.count, 2)
        XCTAssertTrue(app.streams.isEmpty)
    }

    /// The forum is removed (data kept) while a topic is being read: the job
    /// resolved its adapter when it started, so it finishes and keeps its pages
    /// (work still queued fails with noForum, see SiteJobTests).
    func testForumRemovedMidReadLetsTheRunningJobFinish() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .ollama, model: "model-a")
        harness.ai.gated = false
        app.recordVisit(siteURL: site, kind: .discourse, name: "Example", iconURL: nil)
        app.select(topic: topic("1"))
        StateForumStub.gate(path: "/raw/1")
        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        try await waitUntil { StateForumStub.isWaiting }
        XCTAssertEqual(app.activities.first?.status, .running)

        app.removeForum(try XCTUnwrap(app.forum(for: site)), deleteData: false)
        StateForumStub.release()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }

        let record = try XCTUnwrap(app.activities.first)
        XCTAssertEqual(record.status, .completed, record.error)
        XCTAssertFalse(app.sessions[topic("1").topicKey]?.rawPages.isEmpty ?? true, "pages already fetched stay")
        XCTAssertEqual(harness.ai.calls.map(\.kind), ["summary"])
        XCTAssertTrue(app.streams.isEmpty)
    }

    /// Tapping Add forum again for the address being detected joins that
    /// detection: one request, one forum.
    func testRapidRepeatedAddForumDetectsOnce() async throws {
        let harness = makeHarness()
        let app = harness.app
        StateForumStub.gate(path: "/site/basic-info.json")
        let first = Task { try await app.addForum(fromAddress: "forum.example.com") }
        try await waitUntil { StateForumStub.isWaiting }
        XCTAssertEqual(app.addForumPhase, .detecting(address: "forum.example.com"))
        let second = Task { try await app.addForum(fromAddress: "forum.example.com") }
        let third = Task { try await app.addForum(fromAddress: "forum.example.com") }
        try await Task.sleep(for: .milliseconds(100))
        StateForumStub.release()

        let forums = try await [first.value, second.value, third.value]
        XCTAssertEqual(Set(forums.map(\.siteURL)), [site])
        XCTAssertEqual(app.forums.count, 1)
        XCTAssertEqual(StateForumStub.count(of: "/site/basic-info.json"), 1)
        XCTAssertEqual(app.addForumPhase, .recognized(kind: .discourse, siteURL: site))
    }

    /// A site that is not a forum ends in `unsupported`; an unreachable one in
    /// `failed`, and a retry once the network is back succeeds.
    func testAddForumPhaseAfterAnUnsupportedSiteAndAnOfflineRetry() async throws {
        let harness = makeHarness(seedsForum: false)
        let app = harness.app
        StateForumStub.offline = true
        do {
            _ = try await app.addForum(fromAddress: "forum.example.com")
            XCTFail("Added while offline")
        } catch {}
        XCTAssertEqual(app.addForumPhase, .failed(.offline))
        XCTAssertTrue(app.forums.isEmpty)

        StateForumStub.offline = false
        let forum = try await app.addForum(fromAddress: "forum.example.com")
        XCTAssertEqual(forum.siteURL, site)
        XCTAssertEqual(app.addForumPhase, .recognized(kind: .discourse, siteURL: site))
    }

    func testPinStateAndOrderStayConsistent() {
        let harness = makeHarness(seedsForum: false)
        let app = harness.app
        let sites = ["https://a.example.com", "https://b.example.com", "https://c.example.com"]
        for siteURL in sites {
            app.recordVisit(siteURL: siteURL, kind: .discourse, name: nil, iconURL: nil)
            app.pin(app.forum(for: siteURL)!)
        }
        XCTAssertEqual(app.currentForum?.siteURL, sites[2])
        XCTAssertEqual(app.currentForum?.isPinned, true)

        app.removeForum(app.forum(for: sites[1])!, deleteData: false)
        XCTAssertEqual(app.pinnedForums.map(\.siteURL), [sites[0], sites[2]])
        XCTAssertEqual(app.pinnedForums.map(\.pinOrder), [0, 1])

        // `currentForum` follows pin changes (it used to keep a stale copy).
        app.unpin(app.forum(for: sites[2])!)
        XCTAssertEqual(app.currentForum?.isPinned, false)
        app.unpin(app.forum(for: sites[0])!)
        XCTAssertTrue(app.pinnedForums.isEmpty)
        XCTAssertEqual(app.recentForums.count, 2)
        app.pin(app.forum(for: sites[0])!)
        XCTAssertEqual(app.pinnedForums.map(\.pinOrder), [0])

        // A rename (the probe or basic-info reports a new name) reaches the
        // current forum too.
        app.recordVisit(siteURL: sites[2], kind: .discourse, name: "Renamed", iconURL: nil)
        XCTAssertEqual(app.currentForum?.name, "Renamed")
    }

    /// The background name/icon refresh must not re-add a forum removed
    /// meanwhile, nor re-pin one unpinned meanwhile.
    func testForumInfoRefreshDoesNotUndoRemoveOrUnpin() async throws {
        let harness = makeHarness()
        let app = harness.app
        StateForumStub.gate(path: "/site/basic-info.json")
        app.pin(Forum(siteURL: site, kind: .discourse, name: "Example"))
        app.refreshForumInfo(siteURL: site)
        try await waitUntil { StateForumStub.isWaiting }
        app.unpin(try XCTUnwrap(app.forum(for: site)))
        StateForumStub.release()
        try await waitUntil { app.forum(for: site)?.name == "Stub Forum" }
        XCTAssertEqual(app.forum(for: site)?.isPinned, false)

        StateForumStub.gate(path: "/site/basic-info.json")
        app.refreshForumInfo(siteURL: site)
        try await waitUntil { StateForumStub.isWaiting }
        app.removeForum(try XCTUnwrap(app.forum(for: site)), deleteData: false)
        StateForumStub.release()
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertNil(app.forum(for: site))
    }

    // MARK: 6. Clear data and reset

    func testClearAllWhileSummaryRunsLeavesNothingBehind() async throws {
        var session = TopicSession(siteURL: site, topicID: "1", url: topic("1").url, title: "Topic 1")
        session.source = "Existing source"
        session.openedByUserAt = Date()  // pulled from its page
        session.summary = "Old summary"
        let run = finishedRun()
        let harness = makeHarness(snapshot: AppSnapshot(sessions: [session], agentRuns: [run]))
        let app = harness.app
        select(app, .ollama, model: "model-a")
        app.select(topic: topic("1"))
        XCTAssertTrue(app.enqueueSummary(for: topic("2")))
        try await waitUntil { harness.ai.waiting == 1 }
        XCTAssertFalse(app.streams.isEmpty)
        app.drafts.goal = "Unsent goal"

        app.clearAllSavedData()
        XCTAssertTrue(app.sessions.isEmpty)
        XCTAssertTrue(app.activities.isEmpty)
        XCTAssertTrue(app.agentRuns.isEmpty)
        XCTAssertTrue(app.streams.isEmpty)
        // Unsent text is kept on purpose.
        XCTAssertEqual(app.drafts.goal, "Unsent goal")

        harness.ai.gated = false
        harness.ai.releaseAll()
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(app.sessions.isEmpty, "no resurrected sessions")
        XCTAssertTrue(app.activities.isEmpty)
        XCTAssertTrue(app.streams.isEmpty)
        XCTAssertNil(app.presentedError)
        XCTAssertTrue(harness.store.load().sessions.isEmpty)
        XCTAssertNil(app.currentSession)
    }

    func testClearingOneForumKeepsTheOthersRunning() async throws {
        var snapshot = AppSnapshot()
        snapshot.ensureForum(other)
        let harness = makeHarness(snapshot: snapshot)
        let app = harness.app
        select(app, .ollama, model: "model-a")
        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        XCTAssertTrue(app.enqueueSummary(for: topic("7", site: other)))
        try await waitUntil { harness.ai.waiting == 2 }

        app.clearSavedData(forSiteURL: site)
        harness.ai.gated = false
        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(app.activities.map(\.siteURL), [other])
        XCTAssertEqual(app.activities.first?.status, .completed)
        XCTAssertNil(app.sessions[topic("1").topicKey])
        XCTAssertTrue(app.sessions[topic("7", site: other).topicKey]?.hasSummary ?? false)
    }

    func testResetSettingsMidRun() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .openAI, model: "gpt-test", key: "key-1")
        app.settings.hasCompletedOnboarding = true
        app.settings.acceptedTermsVersion = TermsOfUse.currentVersion
        app.flushPendingSaves()
        XCTAssertEqual(harness.keys.value(for: .openAI), "key-1")
        for id in ["1", "2", "3"] { XCTAssertTrue(app.enqueueSummary(for: topic(id))) }
        try await waitUntil { harness.ai.waiting == 2 }
        app.discoveredModels = [.openAI: [DiscoveredModel(id: "gpt-test")]]

        app.resetSettings()
        XCTAssertEqual(app.settings.assistantModel.provider, AppSettings().assistantModel.provider)
        XCTAssertFalse(app.isProviderReady(for: .assistant))
        XCTAssertTrue(app.discoveredModels.isEmpty)
        XCTAssertEqual(harness.keys.value(for: .openAI), "", "reset removes keys at once")
        XCTAssertTrue(app.settings.hasCompletedOnboarding)

        harness.ai.gated = false
        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        let byTopic = Dictionary(uniqueKeysWithValues: app.activities.map { ($0.topicID, $0) })
        XCTAssertEqual(byTopic["1"]?.status, .completed)
        XCTAssertEqual(byTopic["2"]?.status, .completed)
        XCTAssertEqual(byTopic["3"]?.status, .failed)
        XCTAssertTrue(byTopic["3"]?.error.contains("isn’t connected") ?? false)
        XCTAssertEqual(harness.ai.calls.map(\.configuration.apiKey), ["key-1", "key-1"])
    }

    // MARK: 7. Onboarding replay

    func testFinishingAReplayedWalkthroughLeavesWorkAndTheAssistantAlone() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .ollama, model: "model-a")
        app.settings.hasCompletedOnboarding = true
        app.settings.acceptedTermsVersion = TermsOfUse.currentVersion
        harness.deliver(topicPage(topic("1")))
        app.assistantMode = .browserAgent
        app.panelRoute = .history
        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        try await waitUntil { harness.ai.waiting == 1 }

        // The provider step edits the selection, then the walkthrough ends.
        app.activateFavorite(FavoriteModel(provider: .lmStudio, model: "model-b"), for: .assistant)
        app.saveSettings()
        app.completeOnboarding()
        XCTAssertTrue(app.settings.hasCompletedOnboarding)
        XCTAssertEqual(app.assistantMode, .browserAgent)
        XCTAssertEqual(app.panelRoute, .history)
        XCTAssertEqual(app.currentTopic?.topicKey, topic("1").topicKey)
        XCTAssertEqual(app.activities.first?.status, .running)

        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(app.activities.first?.status, .completed)
        XCTAssertEqual(app.sessions[topic("1").topicKey]?.provider, .ollama)
        XCTAssertEqual(harness.store.load().settings.assistantModel.provider, .lmStudio)
    }

    func testProviderSetupRequestClearsOnceTheProviderIsReady() {
        let harness = makeHarness()
        let app = harness.app
        app.needsProviderSetup = .assistant
        select(app, .ollama, model: "model-a")
        XCTAssertNil(app.needsProviderSetup)
    }

    // MARK: 8. Watched topics

    /// Unwatching a topic (and turning auto-refresh off) while a check is
    /// fetching: no crash, the right topic is updated, nothing is queued, and
    /// an overlapping check does not run twice.
    func testWatchCheckWhileTopicsAreUnwatched() async throws {
        var summarized = TopicSession(siteURL: site, topicID: "2", url: topic("2").url, title: "Topic 2")
        summarized.summary = "Summary"
        let watched = ["1", "2", "3"].map {
            WatchedTopic(siteURL: site, topicID: $0, url: topic($0).url, title: "Topic \($0)", knownPostCount: 1)
        }
        let harness = makeHarness(snapshot: AppSnapshot(sessions: [summarized], watchedTopics: watched))
        let app = harness.app
        select(app, .ollama, model: "model-a")
        XCTAssertTrue(app.settings.watchAutoRefreshSummaries)
        StateForumStub.postCounts = ["1": 4, "2": 6, "3": 2]
        StateForumStub.gate(path: "/t/1.json")

        let check = Task { await app.checkWatchedTopics(reason: .manual) }
        try await waitUntil { StateForumStub.isWaiting }
        await app.checkWatchedTopics(reason: .foreground)  // overlapping: returns at once
        app.unwatch(topicKey: topic("1").topicKey)
        app.settings.watchAutoRefreshSummaries = false
        StateForumStub.release()
        await check.value

        XCTAssertEqual(app.watchedTopics.map(\.topicID), ["2", "3"])
        XCTAssertEqual(app.watchedTopics.map(\.newReplies), [5, 1])
        XCTAssertEqual(app.watchedTopics.map(\.knownPostCount), [6, 2])
        XCTAssertFalse(app.activities.contains { $0.type == .summary })
        XCTAssertEqual(StateForumStub.count(of: "/t/2.json"), 1)

        // Unwatching everything mid-check is fine too.
        StateForumStub.postCounts = ["2": 9, "3": 9]
        StateForumStub.gate(path: "/t/2.json")
        let second = Task { await app.checkWatchedTopics(reason: .foreground) }
        try await waitUntil { StateForumStub.isWaiting }
        app.unwatch(topicKey: topic("2").topicKey)
        app.unwatch(topicKey: topic("3").topicKey)
        StateForumStub.release()
        await second.value
        XCTAssertTrue(app.watchedTopics.isEmpty)
    }

    func testWatchRefreshDoesNotQueueSummariesWithoutAProvider() async throws {
        var summarized = TopicSession(siteURL: site, topicID: "2", url: topic("2").url, title: "Topic 2")
        summarized.summary = "Summary"
        let watched = WatchedTopic(siteURL: site, topicID: "2", url: topic("2").url, title: "Topic 2", knownPostCount: 1)
        let harness = makeHarness(snapshot: AppSnapshot(sessions: [summarized], watchedTopics: [watched]))
        let app = harness.app
        select(app, .openAI, model: "gpt-test", key: "")
        StateForumStub.postCounts = ["2": 5]
        await app.checkWatchedTopics(reason: .manual)
        XCTAssertEqual(app.watchedTopics.first?.newReplies, 4)
        XCTAssertFalse(app.activities.contains { $0.type == .summary })
        XCTAssertNil(app.presentedError)

        select(app, .ollama, model: "model-a")
        StateForumStub.postCounts = ["2": 7]
        harness.ai.gated = false
        await app.checkWatchedTopics(reason: .manual)
        XCTAssertTrue(app.activities.contains { $0.type == .summary })
    }

    // MARK: 10. Shared links

    func testSharedLinksLatestWinsAndSettledOtherTopicsClearTheWait() async throws {
        let harness = makeHarness()
        let app = harness.app
        app.settings.hasCompletedOnboarding = true
        app.settings.acceptedTermsVersion = TermsOfUse.currentVersion
        select(app, .ollama, model: "model-a")
        app.panelRoute = .history

        let first = IncomingLinkRequest(url: topic("11").url, action: .summary)
        let second = IncomingLinkRequest(url: topic("12").url, action: .summary)
        app.handle(first)
        app.handle(second)
        app.handle(second)  // the same request again (URL and inbox)
        XCTAssertEqual(app.panelRoute, .topic)

        // A late report from the first shared page starts nothing and does
        // not cancel the second share (its page has not loaded yet).
        harness.deliver(topicPage(topic("11")))
        XCTAssertTrue(app.activities.isEmpty)
        harness.deliver(topicPage(topic("12")))
        XCTAssertEqual(app.activities.filter { $0.type == .summary }.map(\.topicID), ["12"])

        // Shared again while that summary runs: no duplicate, and the
        // Assistant shows it (not Manage).
        let again = IncomingLinkRequest(url: topic("12").url, action: .summary)
        app.handle(again)
        harness.deliver(topicPage(topic("12")))
        XCTAssertEqual(app.activities.filter { $0.type == .summary }.count, 1)
        XCTAssertEqual(app.panelRoute, .topic)

        // Once the shared page was reached, a settled page of another topic
        // ends the wait, so visiting it later does not start a summary.
        let third = IncomingLinkRequest(url: topic("13").url, action: .summary)
        app.handle(third)
        harness.deliver(PageContext(url: topic("13").url, state: .loading))
        harness.deliver(topicPage(topic("14")))  // the user went elsewhere
        harness.deliver(topicPage(topic("13")))
        XCTAssertFalse(app.activities.contains { $0.topicID == "13" })

        for record in app.activities where !record.status.isTerminal { app.cancel(record: record) }
    }

    // MARK: 11. Backgrounding

    func testBackgroundingMidStreamFlushesAndWorkContinues() async throws {
        let harness = makeHarness()
        let app = harness.app
        app.settingsSaveDelay = .seconds(60)
        select(app, .ollama, model: "model-a")
        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        try await waitUntil { harness.ai.waiting == 1 }
        app.settings.systemPrompt = "Typed just before leaving"

        app.handleScenePhase(.inactive)
        XCTAssertEqual(harness.store.load().settings.systemPrompt, "Typed just before leaving")
        app.handleScenePhase(.background)
        XCTAssertEqual(harness.store.load().activities.first?.status, .running)

        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(app.activities.first?.status, .completed)
    }

    func testBackgroundingEndsActiveVoiceSession() async throws {
        let harness = makeHarness()
        let app = harness.app
        app.voice.useScriptedSession = true
        var configuration = app.settings.configuration(for: .gemini)
        configuration.apiKey = "test-gemini-key"
        app.setConfiguration(configuration, for: .gemini)
        app.settings.voiceEnabled = true

        app.voice.start()
        XCTAssertTrue(app.voice.isActive)

        app.handleScenePhase(.background)
        XCTAssertFalse(app.voice.isActive)
        XCTAssertEqual(app.voice.session?.state, .ended(.user))
    }

    // MARK: 11b. Leaving the app does not wait for the disk

    func testInactiveDoesNotBlockMainWithTwentyLongThreadsAndBackgroundWritesTheWholeFile() async throws {
        let source = DrawerPerformanceTests.source(posts: 6_000)
        var snapshot = AppSnapshot()
        snapshot.sessions = (0..<20).map { index in
            var session = TopicSession(siteURL: site, topicID: "\(index)", url: topic("\(index)").url, title: "Thread \(index)")
            session.seedSource(source)
            session.summary = DrawerPerformanceTests.summary(sections: 8, posts: 6_000) // an empty one is not kept
            return session
        }
        let harness = makeHarness(snapshot: snapshot)
        let app = harness.app
        let grace = FakeBackgroundGrace()
        app.saveGrace = grace
        app.settingsSaveDelay = .seconds(60)
        app.settings.systemPrompt = "Typed just before leaving"

        XCTAssertEqual(app.sessions.count, 20)
        let clock = ContinuousClock()
        var blocked = clock.measure { app.handleScenePhase(.inactive) }
        // The fastest of three apps: a busy machine slows some of them, work or a wait on the main thread all.
        for _ in 0..<2 where blocked >= .milliseconds(16) {
            let other = makeHarness(snapshot: snapshot).app
            other.settingsSaveDelay = .seconds(60)
            other.settings.systemPrompt = "Typed just before leaving"
            blocked = min(blocked, clock.measure { other.handleScenePhase(.inactive) })
        }
        print("PZ3 inactive_main_ms=\(blocked / .milliseconds(1))")
        XCTAssertLessThan(blocked, .milliseconds(16))
        // Killed from the switcher now: the write is already running.
        try await waitUntil { self.onDisk(harness).settings.systemPrompt == "Typed just before leaving" }

        app.settingsSaveDelay = .seconds(60)
        app.settings.systemPrompt = "Changed before the background"
        let background = clock.measure { app.handleScenePhase(.background) }
        print("PZ3 background_main_ms=\(background / .milliseconds(1))")
        try await waitUntil { grace.ended == 1 }
        let written = onDisk(harness)
        XCTAssertEqual(written.settings.systemPrompt, "Changed before the background")
        XCTAssertEqual(written.sessions.count, 20)
        XCTAssertTrue(written.sessions.allSatisfy { $0.source == source })
    }

    func testBackgroundTimeRunningOutEndsTheTaskAndKeepsTheOldFileWhole() async throws {
        let queue = DispatchQueue(label: "held-writer")
        let harness = makeHarness(writeQueue: queue)
        let app = harness.app
        let grace = FakeBackgroundGrace()
        app.saveGrace = grace
        app.flushPendingSaves()
        let old = try Data(contentsOf: harness.store.stateFileURL)
        let gate = DispatchSemaphore(value: 0)
        queue.async { _ = gate.wait(timeout: .now() + 3) }
        app.settingsSaveDelay = .seconds(60)
        app.settings.systemPrompt = "Not written yet"

        let blocked = ContinuousClock().measure { app.handleScenePhase(.background) }
        XCTAssertLessThan(blocked, .seconds(1), "main must not wait for the writer")
        XCTAssertEqual(grace.begun, 1)
        grace.expire()
        XCTAssertEqual(grace.ended, 1)
        XCTAssertEqual(try Data(contentsOf: harness.store.stateFileURL), old, "the old file stays whole")

        gate.signal()
        try await waitUntil { self.onDisk(harness).settings.systemPrompt == "Not written yet" }
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(grace.ended, 1, "an expired task is not ended twice")
    }

    func testLeavingMidReadSavesThePagesFetchedSoFar() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .ollama, model: "model-a")
        StateForumStub.postCounts["1"] = 250
        StateForumStub.gate(path: "/raw/1?page=2")
        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        try await waitUntil { StateForumStub.isWaiting }
        app.handleScenePhase(.inactive)
        try await waitUntil { self.onDisk(harness).sessions.first?.rawPages.map(\.page) == [1] }
    }

    func testAJobsTwentyPageReadAsksForAtMostThreeSaves() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .ollama, model: "model-a")
        StateForumStub.postCounts["1"] = 2_000
        StateForumStub.gate(path: "/raw/1?page=2")
        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        try await waitUntil { StateForumStub.isWaiting }
        let before = harness.store.saveCount
        StateForumStub.release()
        try await waitUntil { harness.ai.waiting == 1 }
        XCTAssertEqual(app.sessions[topic("1").topicKey]?.rawPages.count, 20)
        XCTAssertLessThanOrEqual(harness.store.saveCount - before, 3)
    }

    func testAnAgentsTwentyPageReadSavesAtMostOncePerDelay() async throws {
        let harness = makeHarness()
        let app = harness.app
        StateForumStub.postCounts["1"] = 2_000
        StateForumStub.postCounts["2"] = 200
        let scope = ForumRunScope(
            adapter: try XCTUnwrap(app.sites.adapter(for: .discourse)), siteURL: site,
            readBudget: { 5 }, readLimit: app.settings.agentReadLimit, pace: app.settings.forumRequestPace, isPaced: false
        )
        let before = harness.store.saveCount
        _ = try await app.forumToolService(for: app.browser).pullTopic(
            arguments: ["topic_id": "1"], validatePageArgument: false, persistsOnComplete: false, scope: scope)
        XCTAssertLessThanOrEqual(harness.store.saveCount - before, 3)
        app.handleScenePhase(.inactive)
        try await waitUntil { self.onDisk(harness).sessions.first?.rawPages.count == 20 }

        // Without leaving or finishing, the pages are written once the delay passes.
        app.pageSaveDelay = .milliseconds(50)
        _ = try await app.forumToolService(for: app.browser).pullTopic(
            arguments: ["topic_id": "2"], validatePageArgument: false, persistsOnComplete: false, scope: scope)
        try await waitUntil { self.onDisk(harness).sessions.first { $0.topicID == "2" }?.rawPages.count == 2 }
    }

    /// What a launch would read now; waits for no writer.
    private func onDisk(_ harness: Harness) -> AppSnapshot {
        PersistentStore(fileURL: harness.store.stateFileURL, keys: harness.keys).load()
    }

    // MARK: 12. Progress

    /// The fetch and each summary step reported by the provider move
    /// `ProgressStore` on with a status, and completion lands on 100% cleanly
    /// before clearing live progress.
    func testSummaryReportsItsStepsAsProgress() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .ollama, model: "model-a")
        var published: [Double] = []
        let progressToken = app.progress.$values.sink { values in
            if let value = values.values.first { published.append(value) }
        }
        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        try await waitUntil { harness.ai.waiting == 1 }
        let running = try XCTUnwrap(app.activities.first)
        XCTAssertEqual(running.status, .running)
        let current = try XCTUnwrap(app.progress.value(for: running.id))
        XCTAssertGreaterThanOrEqual(current, SummaryProgressTracker.fetchShare(pagesToFetch: 1))
        XCTAssertLessThan(current, 1)
        XCTAssertEqual(running.statusText, "Summarizing part 1 of 2…")

        harness.ai.gated = false
        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(app.activities.first?.status, .completed)
        XCTAssertEqual(published.last, 1, "completion reports 100% cleanly before clearing")
        XCTAssertTrue(app.progress.isEmpty)
        withExtendedLifetime(progressToken) {}
    }

    /// Pulling a topic stays below 100% while downloading pages (even on the
    /// last page before `session.apply` and `save()` finish) and reports 100%
    /// only once the session is saved.
    func testPullStaysBelow100WhileFetchingAndCompletesAt100() async throws {
        StateForumStub.postCounts["1"] = 180
        StateForumStub.gate(path: "/raw/1?page=2")
        let harness = makeHarness()
        let app = harness.app
        let target = topic("1")
        app.select(topic: target)

        var publishedWhileUnsaved: [Double] = []
        var published: [Double] = []
        let progressToken = app.progress.$values.sink { values in
            guard let value = values.values.first else { return }
            published.append(value)
            if app.sessions[target.topicKey]?.totalPosts == nil {
                publishedWhileUnsaved.append(value)
            }
        }

        app.pullTopic()
        try await waitUntil { StateForumStub.isWaiting }
        let running = try XCTUnwrap(app.activities.first)
        XCTAssertEqual(running.status, .running)
        let midPull = try XCTUnwrap(app.progress.value(for: running.id))
        XCTAssertGreaterThan(midPull, 0)
        XCTAssertLessThan(midPull, 1)

        StateForumStub.release()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(app.activities.first?.status, .completed)
        XCTAssertFalse(publishedWhileUnsaved.isEmpty)
        XCTAssertTrue(publishedWhileUnsaved.allSatisfy { $0 < 1 }, "pull stays below 100% until session.apply and save finish")
        XCTAssertEqual(published.last, 1, "completion reports 100% cleanly before clearing")
        XCTAssertTrue(app.progress.isEmpty)
        withExtendedLifetime(progressToken) {}
    }

    func testStreamingProgressTicksDoNotPublishAppModelAndClearAtEnd() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .ollama, model: "model-a")
        _ = await app.notifier.isAuthorized()
        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        try await waitUntil { harness.ai.waiting == 1 }
        // Let any initial throttle slot from the step transition settle.
        try await Task.sleep(for: .milliseconds(130))

        let running = try XCTUnwrap(app.activities.first)
        let recordID = running.id
        let updatedAtBeforeStream = running.updatedAt
        let startFraction = try XCTUnwrap(app.progress.value(for: recordID))
        XCTAssertGreaterThanOrEqual(startFraction, SummaryProgressTracker.fetchShare(pagesToFetch: 1))

        var appPublishes = 0
        let appToken = app.objectWillChange.sink { appPublishes += 1 }
        var progressPublishes = 0
        let progressToken = app.progress.objectWillChange.sink { progressPublishes += 1 }

        // Periodic wait ticks advance ProgressStore without publishing AppModel.
        try await waitUntil { (app.progress.value(for: recordID) ?? 0) > startFraction }
        let afterIdleWait = try XCTUnwrap(app.progress.value(for: recordID))
        XCTAssertGreaterThan(afterIdleWait, startFraction, "bar creeps during idle waits")
        XCTAssertEqual(appPublishes, 0, "periodic ticks must not publish AppModel")

        var observedFractions: [Double] = [startFraction, afterIdleWait]
        for wave in 0..<3 {
            let previousFraction = observedFractions.last ?? startFraction
            let previousPublishes = progressPublishes
            for tick in 1...15 {
                let chars = wave * 1_500 + tick * 100
                harness.ai.emitProgress(.streamed(characters: chars))
                harness.ai.emitDelta("chunk-\(chars) ")
            }
            try await waitUntil {
                (app.progress.value(for: recordID) ?? 0) > previousFraction
                    && progressPublishes > previousPublishes
            }
            observedFractions.append(try XCTUnwrap(app.progress.value(for: recordID)))
        }

        XCTAssertEqual(appPublishes, 0, "streaming progress ticks and deltas must not publish AppModel")
        XCTAssertEqual(app.activities.first?.updatedAt, updatedAtBeforeStream, "streaming ticks must not mutate WorkRecord.updatedAt")
        XCTAssertGreaterThanOrEqual(progressPublishes, 3, "ProgressStore publishes throttled ticks for progress views")
        XCTAssertEqual(observedFractions, observedFractions.sorted(), "progress only moves forward")
        XCTAssertGreaterThan(observedFractions.last ?? 0, startFraction)
        XCTAssertLessThan(observedFractions.last ?? 1, 1)

        // A step boundary with new statusText still updates WorkRecord once,
        // and subsequent streaming ticks within that step stay off AppModel.
        harness.ai.emitProgress(.batchFinished(level: 1, index: 0, count: 2))
        harness.ai.emitProgress(.finalStarted(combining: true))
        XCTAssertEqual(app.activities.first?.statusText, "Combining…")
        XCTAssertGreaterThan(appPublishes, 0)

        try await Task.sleep(for: .milliseconds(130))
        appPublishes = 0
        let combiningStart = try XCTUnwrap(app.progress.value(for: recordID))
        var combiningPrevious = combiningStart
        for wave in 0..<2 {
            for tick in 1...12 {
                harness.ai.emitProgress(.streamed(characters: wave * 1_200 + tick * 100))
            }
            try await waitUntil { (app.progress.value(for: recordID) ?? 0) > combiningPrevious }
            combiningPrevious = try XCTUnwrap(app.progress.value(for: recordID))
        }
        XCTAssertEqual(appPublishes, 0, "streaming ticks in the combining pass must not publish AppModel")
        XCTAssertGreaterThan(try XCTUnwrap(app.progress.value(for: recordID)), combiningStart)

        harness.ai.gated = false
        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertNil(app.progress.value(for: recordID))
        XCTAssertTrue(app.progress.isEmpty)
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertTrue(app.progress.isEmpty, "no late throttled tick resurrects progress after completion")

        withExtendedLifetime((appToken, progressToken)) {}
    }

    /// Across queued, running, finish, failure, cancel, pause, and a
    /// kill-and-restore mid-stream, `WorkRecord` and `ProgressStore` stay in
    /// sync with no stuck state.
    func testRecordAndProgressStatesAcrossFinishFailureCancelPauseAndKillRestore() async throws {
        let grace = FakeBackgroundGrace()
        let harness = makeHarness(backgroundGrace: grace)
        let app = harness.app
        app.restorePendingTasksIfNeeded()
        select(app, .ollama, model: "model-a")

        // 1. Queued vs running, then finish.
        for id in ["1", "2", "3"] { XCTAssertTrue(app.enqueueSummary(for: topic(id))) }
        try await waitUntil { harness.ai.waiting == 2 }
        let queued = try XCTUnwrap(app.activities.first { $0.topicID == "3" })
        XCTAssertEqual(queued.status, .queued)
        XCTAssertEqual(queued.statusText, WorkRecord.waitingStatusText)
        XCTAssertNil(queued.startedAt)
        XCTAssertNil(queued.completedAt)
        XCTAssertNil(app.progress.value(for: queued.id))
        for running in app.activities where running.status == .running {
            XCTAssertNotNil(app.progress.value(for: running.id))
        }

        harness.ai.gated = false
        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        let finished = try XCTUnwrap(app.activities.first { $0.topicID == "1" })
        XCTAssertEqual(finished.status, .completed)
        XCTAssertEqual(finished.statusText, "Completed")
        XCTAssertEqual(finished.error, "")
        XCTAssertNotNil(finished.startedAt)
        XCTAssertNotNil(finished.completedAt)
        XCTAssertTrue(app.progress.isEmpty)
        XCTAssertEqual(harness.store.load().activities.first { $0.id == finished.id }?.status, .completed)

        // 2. Failure mid-stream.
        harness.ai.gated = true
        XCTAssertTrue(app.enqueueSummary(for: topic("4"), regenerate: true))
        try await waitUntil { harness.ai.waiting == 1 }
        let failingID = try XCTUnwrap(app.activities.first { $0.topicID == "4" }?.id)
        let beforeStream = try XCTUnwrap(app.progress.value(for: failingID))
        harness.ai.emitProgress(.streamed(characters: 900))
        try await Task.sleep(for: .milliseconds(120))
        XCTAssertGreaterThan(try XCTUnwrap(app.progress.value(for: failingID)), beforeStream)
        harness.ai.emitProgress(.streamed(characters: 1_200))
        harness.ai.summaryError = AssistantError.http(502, "Bad gateway")
        harness.ai.gated = false
        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        let failed = try XCTUnwrap(app.activities.first { $0.id == failingID })
        XCTAssertEqual(failed.status, .failed)
        XCTAssertEqual(failed.statusText, "Failed")
        XCTAssertFalse(failed.error.isEmpty)
        XCTAssertNotNil(failed.completedAt)
        XCTAssertNil(app.progress.value(for: failingID))
        XCTAssertTrue(app.progress.isEmpty)
        XCTAssertEqual(harness.store.load().activities.first { $0.id == failingID }?.status, .failed)
        harness.ai.summaryError = nil
        app.dismissPresentedError()

        // 3. Cancel mid-stream.
        harness.ai.gated = true
        XCTAssertTrue(app.enqueueSummary(for: topic("5"), regenerate: true))
        try await waitUntil { harness.ai.waiting == 1 }
        let cancelling = try XCTUnwrap(app.activities.first { $0.topicID == "5" })
        harness.ai.emitProgress(.streamed(characters: 1_200))
        XCTAssertNotNil(app.progress.value(for: cancelling.id))
        app.cancel(record: cancelling)
        let cancelled = try XCTUnwrap(app.activities.first { $0.id == cancelling.id })
        XCTAssertEqual(cancelled.status, .cancelled)
        XCTAssertEqual(cancelled.statusText, "Cancelled")
        XCTAssertNotNil(cancelled.completedAt)
        XCTAssertNil(app.progress.value(for: cancelling.id))
        XCTAssertTrue(app.progress.isEmpty)
        XCTAssertEqual(harness.store.load().activities.first { $0.id == cancelling.id }?.status, .cancelled)
        harness.ai.gated = false
        harness.ai.releaseAll()
        try await Task.sleep(for: .milliseconds(130))
        XCTAssertEqual(app.activities.first { $0.id == cancelling.id }?.status, .cancelled)
        XCTAssertTrue(app.progress.isEmpty)

        // 4. Kill-and-restore mid-stream, and background pause.
        harness.ai.gated = true
        XCTAssertTrue(app.enqueueSummary(for: topic("6"), regenerate: true))
        try await waitUntil { harness.ai.waiting == 1 }
        let liveID = try XCTUnwrap(app.activities.first { $0.topicID == "6" }?.id)
        harness.ai.emitProgress(.streamed(characters: 1_500))
        XCTAssertNotNil(app.progress.value(for: liveID))

        // Backgrounding saves `.running` to disk; if killed now, relaunch must
        // requeue it with clean indeterminate progress and finish cleanly.
        app.handleScenePhase(.background)
        XCTAssertEqual(harness.store.load().activities.first { $0.id == liveID }?.status, .running)

        let relaunchStore = PersistentStore(
            fileURL: harness.store.directoryURL.appendingPathComponent("state.json"),
            keys: harness.keys
        )
        let relaunchConfiguration = URLSessionConfiguration.ephemeral
        relaunchConfiguration.protocolClasses = [StateForumStub.self]
        let relaunchAI = StateAIStub()
        relaunchAI.gated = false
        let relaunched = AppModel(
            store: relaunchStore,
            forumService: ForumService(
                session: URLSession(configuration: relaunchConfiguration),
                pacer: ForumRequestPacer(clock: InstantPacingClock())
            ),
            aiService: relaunchAI
        )
        relaunched.usesDirectForumRequests = true
        relaunched.browser.onPageContextChanged = nil

        let restoredBeforeRun = try XCTUnwrap(relaunched.activities.first { $0.id == liveID })
        XCTAssertEqual(restoredBeforeRun.status, .queued, "killed running work restores as queued, never stuck running")
        XCTAssertEqual(restoredBeforeRun.statusText, "Restoring interrupted work…")
        XCTAssertNil(restoredBeforeRun.completedAt)
        XCTAssertTrue(relaunched.progress.isEmpty, "killed work starts with no stuck progress")

        // Meanwhile on the original instance, expiring background grace pauses
        // the job and clears its live progress.
        grace.expire()
        try await waitUntil { app.activities.first { $0.id == liveID }?.status == .queued }
        XCTAssertEqual(app.activities.first { $0.id == liveID }?.statusText, "Paused until WukongMind is open again")
        XCTAssertTrue(app.progress.isEmpty, "paused work clears live progress")
        harness.ai.gated = false
        harness.ai.releaseAll()

        // And the relaunched app runs the restored job to completion cleanly.
        relaunched.restorePendingTasksIfNeeded()
        try await waitUntil { relaunched.activities.allSatisfy(\.status.isTerminal) }
        let restoredAfterRun = try XCTUnwrap(relaunched.activities.first { $0.id == liveID })
        XCTAssertEqual(restoredAfterRun.status, .completed)
        XCTAssertEqual(restoredAfterRun.statusText, "Completed")
        XCTAssertNotNil(restoredAfterRun.completedAt)
        XCTAssertTrue(relaunched.progress.isEmpty)
    }

    // MARK: 12. Model roles

    /// Summaries and chat run on the assistant model; Ask the forum plans and
    /// answers on the agent model, and its `summarize_topic` tool runs on
    /// the assistant model. Each record says what it ran with.
    func testEachJobRunsOnItsRolesModel() async throws {
        let harness = makeHarness()
        let app = harness.app
        harness.ai.gated = false
        setRoles(app, assistant: ModelSelection(provider: .ollama, model: "cheap"),
                 agent: ModelSelection(provider: .lmStudio, model: "reasoner"))

        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(harness.ai.calls.map(\.label), ["ollama/cheap"])
        XCTAssertEqual(app.activities.first?.provider, .ollama)
    }

    func testHeaderSwitcherOnlyChangesTheCurrentModesRole() {
        let harness = makeHarness()
        let app = harness.app
        let cheap = ModelSelection(provider: .gemini, model: "gemini-3.1-flash-lite")
        let agentic = ModelSelection(provider: .deepSeek, model: "deepseek-v4-flash")
        setRoles(app, assistant: cheap, agent: agentic)
        let favorite = FavoriteModel(provider: .openAI, model: "gpt-5-mini")

        for mode in [AssistantMode.summary] {
            setRoles(app, assistant: cheap, agent: agentic)
            app.assistantMode = mode
            app.activateFavorite(favorite, for: app.currentRole)
            XCTAssertEqual(app.settings.assistantModel, ModelSelection(provider: .openAI, model: "gpt-5-mini"))
            XCTAssertEqual(app.settings.browserAgentModel, agentic, "\(mode) never changes the Agent")
            XCTAssertEqual(app.settings.assistantModel.provider, .openAI)
            XCTAssertEqual(app.providerSummary, "OpenAI · gpt-5-mini")
        }

        setRoles(app, assistant: cheap, agent: agentic)
        app.assistantMode = .browserAgent
        app.activateFavorite(favorite, for: app.currentRole)
        XCTAssertEqual(app.settings.browserAgentModel, ModelSelection(provider: .openAI, model: "gpt-5-mini"))
        XCTAssertEqual(app.settings.assistantModel, cheap)
        XCTAssertEqual(app.settings.assistantModel.provider, .gemini)
        XCTAssertEqual(app.providerSummary, "OpenAI · gpt-5-mini")
    }

    /// Deleting the key of the agent role's provider: that role isn't ready,
    /// summaries keep working.
    func testDeletingTheKeyOfOneRolesProviderOnlyAffectsThatRole() async throws {
        let harness = makeHarness()
        let app = harness.app
        harness.ai.gated = false
        setKey(app, "sk-openai", for: .openAI)
        setKey(app, "sk-deepseek", for: .deepSeek)
        setRoles(app, assistant: ModelSelection(provider: .openAI, model: "gpt-5-mini"),
                 agent: ModelSelection(provider: .deepSeek, model: "deepseek-v4-flash"))
        XCTAssertTrue(app.isProviderReady(for: .assistant))

        setKey(app, "", for: .deepSeek)
        XCTAssertTrue(app.isProviderReady(for: .assistant))
        XCTAssertFalse(app.isProviderReady(for: .browserAgent))
        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(app.activities.first { $0.type == .summary }?.status, .completed)
    }

    /// Switching the Agent to Vertex AI (a provider with a built-in model
    /// list) gives it a working model, never an empty one, so the Model row
    /// never falls back to the provider name and the star can be added.
    func testSwitchingAgentToVertexAIPicksAModelAndAllowsStarring() {
        let app = makeHarness().app
        app.selectProvider(.vertexAI, for: .role(.browserAgent))
        let selection = app.selection(for: .browserAgent)
        XCTAssertEqual(selection.provider, .vertexAI)
        XCTAssertEqual(selection.model, AIProvider.vertexAIDefaultAgentModel)
        XCTAssertEqual(selection.model, "gemini-4-argon")
        XCTAssertTrue(AIProvider.vertexAIModels.contains(selection.model))
        XCTAssertTrue(app.hasConfiguredModel(for: .browserAgent))
        XCTAssertEqual(app.providerSummary(for: .browserAgent), "Google Vertex AI · gemini-4-argon")
        app.addCurrentFavorite(for: .browserAgent)
        XCTAssertTrue(app.isFavorite(selection))
        // Gemini 4 sits at the top of the list; older favorites still resolve.
        XCTAssertEqual(AIProvider.vertexAIModels.first, "gemini-4-argon")
        XCTAssertTrue(AIProvider.vertexAIModels.contains("gemini-3.5-flash-lite"))
    }

    /// Providers without a built-in list leave the Agent empty (the user
    /// chooses); an empty model can't be starred.
    func testAgentOnProviderWithoutListHasNoModelAndCannotBeStarred() {
        let app = makeHarness().app
        app.selectProvider(.openAI, for: .role(.browserAgent))
        XCTAssertEqual(app.selection(for: .browserAgent).model, "")
        XCTAssertNil(FavoriteModel(selection: app.selection(for: .browserAgent)))
        app.addCurrentFavorite(for: .browserAgent)
        XCTAssertTrue(app.settings.favoriteModels.isEmpty)
    }

    func testRemovingAFavoriteInUseKeepsBothRoles() {
        let harness = makeHarness()
        let app = harness.app
        let favorite = FavoriteModel(provider: .deepSeek, model: "deepseek-v4-flash")
        app.settings.favoriteModels = [favorite, FavoriteModel(provider: .gemini, model: "gemini-3.1-flash-lite")]
        app.activateFavorite(favorite, for: .browserAgent)
        app.activateFavorite(favorite, for: .assistant)
        app.removeFavorite(favorite)
        XCTAssertEqual(app.settings.favoriteModels.map(\.model), ["gemini-3.1-flash-lite"])
        XCTAssertEqual(app.settings.browserAgentModel, ModelSelection(provider: .deepSeek, model: "deepseek-v4-flash"))
        XCTAssertEqual(app.settings.assistantModel, ModelSelection(provider: .deepSeek, model: "deepseek-v4-flash"))
        XCTAssertFalse(app.isFavorite(try XCTUnwrap(app.settings.browserAgentModel)))
    }

    /// Asking the forum needs the Agent's model; a summary share only the
    /// assistant model.
    func testProviderSetupAsksForTheRoleTheHandOffNeeds() throws {
        let harness = makeHarness()
        let app = harness.app
        app.settings.hasCompletedOnboarding = true
        app.settings.acceptedTermsVersion = TermsOfUse.currentVersion
        app.selectModel(ModelSelection(provider: .ollama, model: "cheap"), for: .role(.assistant))
        app.selectModel(ModelSelection(provider: .deepSeek, model: "deepseek-v4-flash"), for: .role(.browserAgent))
        app.recordVisit(siteURL: site, kind: .discourse, name: "Example", iconURL: nil)
        app.askForum(try XCTUnwrap(app.forum(for: site)))
        XCTAssertEqual(app.needsProviderSetup, .browserAgent)
        // Setting up the assistant role doesn't clear an Agent request.
        app.selectModel(ModelSelection(provider: .lmStudio, model: "other"), for: .role(.assistant))
        XCTAssertEqual(app.needsProviderSetup, .browserAgent)
        setKey(app, "sk-deepseek", for: .deepSeek)
        XCTAssertNil(app.needsProviderSetup)
    }

    /// The model roles are the only model setting: they round trip, a missing
    /// key takes the default, and a provider's stored configuration holds no
    /// model.
    func testModelRolesRoundTripAndMissingKeysTakeDefaults() throws {
        var roles = AppSettings()
        roles.setModel(ModelSelection(provider: .gemini, model: "gemini-3.1-flash-lite"), for: .assistant)
        roles.setModel(ModelSelection(provider: .deepSeek, model: "deepseek-v4-flash"), for: .browserAgent)
        let data = try JSONEncoder().encode(roles)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertNil(object["selectedProvider"])
        let configurations = try XCTUnwrap(object["configurations"] as? [String: [String: Any]])
        XCTAssertNil(configurations["gemini"]?["model"])
        let decoded = try JSONDecoder().decode(AppSettings.self, from: data)
        XCTAssertEqual(decoded.assistantModel, roles.assistantModel)
        XCTAssertEqual(decoded.browserAgentModel, roles.browserAgentModel)

        let bare = try JSONDecoder().decode(AppSettings.self, from: Data("{}".utf8))
        XCTAssertEqual(bare, AppSettings())
    }


    // MARK: Streams

    /// Tokens collect and publish at a bounded rate; the final text always
    /// arrives, and a removed stream stays removed.
    @MainActor
    func testStreamStoreCoalescesAndDeliversTheFinalText() async throws {
        let store = StreamStore(interval: .milliseconds(40))
        var publishes = 0
        let token = store.objectWillChange.sink { publishes += 1 }
        let id = UUID()
        store.start(id)
        let afterStart = publishes
        for index in 0..<200 { store.append("t\(index) ", to: id) }
        let expected = (0..<200).map { "t\($0) " }.joined()
        XCTAssertEqual(store.text(for: id), expected, "the latest text is readable before it publishes")
        XCTAssertEqual(publishes, afterStart, "nothing publishes per token")
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(store.texts[id], expected)
        XCTAssertLessThanOrEqual(publishes - afterStart, 2)

        store.append("end", to: id)
        store.flush()
        XCTAssertEqual(store.texts[id], expected + "end")

        store.append("late", to: id)
        store.remove(id)
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertNil(store.text(for: id))
        XCTAssertTrue(store.isEmpty)
        withExtendedLifetime(token) {}
    }

    // MARK: Errors

    /// One classifier for every job: no connection, a dropped or slow one,
    /// and errors the network did not cause.
    func testNetworkFailuresAreOfflineTransientOrNotTheNetwork() {
        XCTAssertEqual(NetworkFailure.classify(URLError(.notConnectedToInternet)), .offline)
        XCTAssertEqual(NetworkFailure.classify(URLError(.dataNotAllowed)), .offline)
        XCTAssertEqual(NetworkFailure.classify(URLError(.networkConnectionLost)), .transient)
        XCTAssertEqual(NetworkFailure.classify(URLError(.timedOut)), .transient)
        XCTAssertEqual(NetworkFailure.classify(AssistantError.http(503, "")), .transient)
        XCTAssertNil(NetworkFailure.classify(AssistantError.http(401, "Bad key")))
        XCTAssertNil(NetworkFailure.classify(URLError(.cancelled)))
        XCTAssertNil(NetworkFailure.classify(CancellationError()))
        XCTAssertTrue(NetworkFailure.isUnreachable(URLError(.cannotFindHost)))
    }

    /// A second error waits for the first to be closed instead of replacing
    /// it; the same message is not queued twice.
    func testErrorsQueueInsteadOfOverwritingEachOther() {
        let app = makeHarness().app
        app.presentError("First")
        app.presentError("Second")
        app.presentError("First")
        XCTAssertEqual(app.presentedError, "First")
        XCTAssertEqual(app.rootAlert.map { if case .error(let error) = $0 { error.message } else { "" } }, "First")
        app.dismissRootAlert()
        XCTAssertEqual(app.presentedError, "Second")
        app.dismissRootAlert()
        XCTAssertNil(app.presentedError)
        XCTAssertNil(app.rootAlert)
    }

    /// A summary the app queued by itself (a watched topic's refresh) that
    /// fails shows in Activity without an alert; the user's own one alerts.
    func testAutomaticWorkFailsQuietlyAndUserWorkAlerts() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .openAI, model: "gpt-test", key: "")
        XCTAssertTrue(app.enqueueSummary(for: topic("1"), origin: .automatic))
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(app.activities.first?.status, .failed)
        XCTAssertEqual(app.activities.first?.origin, .automatic)
        XCTAssertNil(app.presentedError)

        XCTAssertTrue(app.enqueueSummary(for: topic("2")))
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertTrue(app.presentedError?.contains("isn’t connected") ?? false, app.presentedError ?? "")
    }

    // MARK: Cancellation

    /// Cancelling work whose provider ignores the cancel frees its worker
    /// slot at once: queued work starts without waiting for the old calls.
    func testCancelFreesWorkerSlotsEvenWhenTheProviderIgnoresIt() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .ollama, model: "model-a")
        for id in ["1", "2", "3"] { XCTAssertTrue(app.enqueueSummary(for: topic(id))) }
        try await waitUntil { harness.ai.waiting == 2 }
        let third = try XCTUnwrap(app.activities.first { $0.topicID == "3" })
        XCTAssertEqual(third.status, .queued)

        // Fast repeated taps: cancelling twice is the same as once.
        for record in app.activities where record.status == .running {
            app.cancel(record: record)
            app.cancel(record: record)
        }
        try await waitUntil { harness.ai.waiting == 3 }
        XCTAssertEqual(app.activities.first { $0.topicID == "3" }?.status, .running)
        XCTAssertEqual(app.activities.filter { $0.status == .cancelled }.count, 2)

        harness.ai.gated = false
        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(app.activities.first { $0.topicID == "3" }?.status, .completed)
        XCTAssertEqual(app.sessions[topic("1").topicKey]?.summary ?? "", "", "a cancelled job's late answer is dropped")
    }

    // MARK: Saved data

    /// Topic chat is deleted, but what it saved stays: a session with chat
    /// history (and its chat timestamp) still decodes, and a queued chat
    /// record from an older version never runs.
    func testASessionSavedWithChatHistoryStillDecodesAndAQueuedChatNeverRuns() async throws {
        var session = TopicSession(siteURL: site, topicID: "1", url: URL(string: "\(site)/t/1")!, title: "Old chat")
        session.summary = "Kept summary"
        session.history = [
            ChatMessage(role: .user, content: "Is it worth it?"),
            ChatMessage(role: .assistant, content: "Yes.")
        ]
        session.chatUpdatedAt = Date()
        let decoded = try JSONDecoder().decode(TopicSession.self, from: JSONEncoder().encode(session))
        XCTAssertEqual(decoded.history.map(\.content), ["Is it worth it?", "Yes."])
        XCTAssertNotNil(decoded.chatUpdatedAt)

        let queued = WorkRecord(
            type: .chat, siteURL: site, topicID: "1", title: "Old chat",
            url: URL(string: "\(site)/t/1")!, question: "Is it worth it?", provider: .ollama, model: "model-a"
        )
        let harness = makeHarness(snapshot: AppSnapshot(sessions: [decoded], activities: [queued]))
        let app = harness.app
        select(app, .ollama, model: "model-a")
        app.restorePendingTasksIfNeeded()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(app.activities.first?.status, .cancelled)
        XCTAssertTrue(harness.ai.calls.isEmpty, "no model call for a deleted feature")
        XCTAssertEqual(app.sessions[session.topicKey]?.history.count, 2, "saved chat stays stored")
    }

    // MARK: Background

    /// Leaving the foreground mid-read: the job goes on in the grace period;
    /// when it ends the job pauses (pages read so far kept, nothing failed,
    /// no alert), survives a kill as queued work, and starts again in the
    /// foreground without reading those pages again.
    func testWorkPausesWhenTheGracePeriodEndsAndResumesInTheForeground() async throws {
        let grace = FakeBackgroundGrace()
        let harness = makeHarness(backgroundGrace: grace)
        let app = harness.app
        app.restorePendingTasksIfNeeded()
        select(app, .ollama, model: "model-a")
        StateForumStub.postCounts["1"] = 250
        StateForumStub.gate(path: "/raw/1?page=2")
        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        try await waitUntil { StateForumStub.isWaiting }

        app.handleScenePhase(.background)
        XCTAssertEqual(grace.begun, 1)
        XCTAssertEqual(app.activities.first?.status, .running, "it goes on for now")
        grace.expire()
        try await waitUntil { app.activities.first?.status == .queued }
        XCTAssertEqual(app.activities.first?.statusText, "Paused until WukongMind is open again")
        XCTAssertEqual(app.sessions[topic("1").topicKey]?.rawPages.map(\.page), [1])
        XCTAssertEqual(app.sessions[topic("1").topicKey]?.rawPages.first?.blocks.map(\.number), [1, 2], "blocks come with the page")
        XCTAssertNil(app.presentedError)
        XCTAssertEqual(grace.ended, 1)

        // Killed now: the next launch finds it queued, to restore.
        let relaunched = AppModel(store: PersistentStore(fileURL: harness.store.directoryURL.appendingPathComponent("state.json"), keys: harness.keys))
        relaunched.browser.onPageContextChanged = nil
        XCTAssertEqual(relaunched.activities.first?.status, .queued)
        XCTAssertEqual(relaunched.sessions[topic("1").topicKey]?.rawPages.map(\.page), [1])
        XCTAssertEqual(relaunched.sessions[topic("1").topicKey]?.rawPages.first?.blocks.map(\.author), ["alice", "bob"], "blocks survive a kill")

        StateForumStub.release()
        app.handleScenePhase(.active)
        try await waitUntil { harness.ai.waiting == 1 }
        XCTAssertEqual(StateForumStub.requestsWithQuery.filter { $0 == "/raw/1?page=1" }.count, 1, "page 1 was kept")
        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(app.activities.first?.status, .completed)
    }

    /// Paused while its provider call ignores the cancel, then resumed: the
    /// old call finishing late must not cancel (or write over) the resumed
    /// job.
    func testAPausedJobsLateOldCallDoesNotCancelTheResumedOne() async throws {
        let grace = FakeBackgroundGrace()
        let harness = makeHarness(backgroundGrace: grace)
        let app = harness.app
        app.restorePendingTasksIfNeeded()
        select(app, .ollama, model: "model-a")
        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        try await waitUntil { harness.ai.waiting == 1 }

        app.handleScenePhase(.background)
        grace.expire()
        try await waitUntil { app.activities.first?.status == .queued }
        app.handleScenePhase(.active)
        try await waitUntil { harness.ai.waiting == 2 }
        XCTAssertEqual(app.activities.first?.status, .running)

        harness.ai.gated = false
        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(app.activities.first?.status, .completed)
        XCTAssertEqual(app.sessions[topic("1").topicKey]?.summary, "Summary by ollama/model-a")
    }

    /// A request that fails because the app is in the background (the
    /// connection was cut) pauses the job instead of failing it.
    func testANetworkFailureInTheBackgroundPausesInsteadOfFailing() async throws {
        let grace = FakeBackgroundGrace()
        let harness = makeHarness(backgroundGrace: grace)
        let app = harness.app
        select(app, .ollama, model: "model-a")
        StateForumStub.postCounts["1"] = 250
        StateForumStub.gate(path: "/raw/1?page=2")
        XCTAssertTrue(app.enqueueSummary(for: topic("1")))
        try await waitUntil { StateForumStub.isWaiting }
        app.handleScenePhase(.background)
        StateForumStub.offline = true
        StateForumStub.release()
        try await waitUntil { app.activities.first?.status == .queued }
        XCTAssertNil(app.presentedError)
        XCTAssertEqual(app.sessions[topic("1").topicKey]?.rawPages.map(\.page), [1, 2])
        XCTAssertEqual(grace.ended, 1, "nothing left to run")
    }

    /// An Agent run going when the app leaves gets the same grace period, and gives it back.
    func testAnAgentRunHoldsTheBackgroundGraceUntilItEnds() async throws {
        let grace = FakeBackgroundGrace()
        let app = makeHarness(backgroundGrace: grace).app
        setKey(app, "k", for: .anthropic)
        app.selectModel(ModelSelection(provider: .anthropic, model: "claude-haiku-5-5"), for: .role(.browserAgent))
        let session = app.browserAgent
        session.configureDebugModelClient(BrowserAgentDemoClient(mode: .running))
        session.send("Summarize this page")
        XCTAssertTrue(session.isRunning)
        app.handleScenePhase(.background)
        XCTAssertEqual(grace.begun, 1)
        XCTAssertEqual(grace.ended, 0)
        session.stop()
        XCTAssertEqual(grace.ended, 1)
    }

    // MARK: Helpers

    private struct Harness {
        let app: AppModel
        let store: PersistentStore
        let keys: InMemoryProviderKeyStore
        let ai: StateAIStub
        /// Hands a page context to the model as the browser would. The real
        /// web view's own reports are disconnected so they cannot interfere.
        let deliver: (PageContext) -> Void
    }

    private func makeHarness(
        snapshot: AppSnapshot? = nil,
        backgroundGrace: BackgroundGracing? = nil,
        seedsForum: Bool = true,
        writeQueue: DispatchQueue = DispatchQueue(label: "test-writer")
    ) -> Harness {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        let keys = InMemoryProviderKeyStore()
        let store = PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: keys, writeQueue: writeQueue)
        var seeded = snapshot ?? AppSnapshot()
        if seedsForum { seeded.ensureForum(site) }
        try? store.save(seeded)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StateForumStub.self]
        let session = URLSession(configuration: configuration)
        let ai = StateAIStub()
        let app = AppModel(
            store: store,
            forumService: ForumService(session: session, pacer: ForumRequestPacer(clock: InstantPacingClock())),
            aiService: ai,
            backgroundGrace: backgroundGrace
        )
        app.usesDirectForumRequests = true
        app.allowAllAIProviders()
        app.browser.stopLoading()
        let handler = app.browser.onPageContextChanged
        app.browser.onPageContextChanged = nil
        addTeardownBlock { @MainActor in
            for record in app.activities where !record.status.isTerminal { app.cancel(record: record) }
            app.browser.stopLoading()
            app.podcast.cancelReadAloud()
            ai.gated = false
            ai.releaseAll()
            session.invalidateAndCancel()
            StateForumStub.release()
            StateForumStub.reset()
        }
        return Harness(app: app, store: store, keys: keys, ai: ai, deliver: { app.browser.setPageContext($0); handler?($0) })
    }

    /// Both roles on `provider` · `model`, with `key`.
    private func select(_ app: AppModel, _ provider: AIProvider, model: String, key: String = "") {
        var configuration = app.settings.configuration(for: provider)
        configuration.apiKey = key
        app.setConfiguration(configuration, for: provider)
        app.selectModel(ModelSelection(provider: provider, model: model), for: .role(.assistant))
    }

    private func setRoles(_ app: AppModel, assistant: ModelSelection, agent: ModelSelection) {
        app.selectModel(assistant, for: .role(.assistant))
        app.selectModel(agent, for: .role(.browserAgent))
    }

    private func setKey(_ app: AppModel, _ key: String, for provider: AIProvider) {
        var configuration = app.settings.configuration(for: provider)
        configuration.apiKey = key
        app.setConfiguration(configuration, for: provider)
    }

    private func setKey(_ app: AppModel, _ key: String) {
        var configuration = app.selectedConfiguration
        configuration.apiKey = key
        app.setConfiguration(configuration, for: app.settings.assistantModel.provider)
    }

    private func topic(_ id: String, site: String? = nil) -> ForumTopic {
        let siteURL = site ?? self.site
        return ForumTopic(
            siteURL: siteURL,
            topicID: id,
            url: URL(string: "\(siteURL)/t/topic-\(id)/\(id)")!,
            title: "Topic \(id)"
        )
    }

    private func topicPage(_ topic: ForumTopic) -> PageContext {
        PageContext(
            url: topic.url,
            site: .discourse,
            siteURL: topic.siteURL,
            forumName: ForumSite.host(of: topic.siteURL),
            topic: topic,
            state: .topic
        )
    }

    private func finishedRun() -> AgentRun {
        var run = AgentRun(siteURL: site, goal: "Old question", provider: .ollama, model: "model-a")
        run.result = .completed
        run.answer = "Old answer"
        return run
    }

    private func waitUntil(
        timeout: TimeInterval = 30,
        file: StaticString = #filePath,
        line: UInt = #line,
        _ condition: () -> Bool
    ) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() {
            if Date() > deadline {
                XCTFail("Timed out waiting", file: file, line: line)
                throw CancellationError()
            }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    // MARK: - Flow Fixes

    func testHistoryOpenDismissesModalExitsHomeResetsModeAndSyncsForumScope() async throws {
        var runA = AgentRun(siteURL: site, goal: "Question on Forum A", provider: .ollama, model: "model-a")
        runA.result = .completed
        runA.answer = "Answer on Forum A"
        let watched = WatchedTopic(
            siteURL: site,
            topicID: "11",
            url: topic("11").url,
            title: "Topic 11",
            knownPostCount: 2
        )
        var seeded = AppSnapshot()
        seeded.ensureForum(other)
        seeded.agentRuns = [runA]
        seeded.watchedTopics = [watched]
        let harness = makeHarness(snapshot: seeded)
        let app = harness.app
        select(app, .ollama, model: "model-a")
        harness.ai.gated = false

        harness.deliver(topicPage(topic("11")))
        app.startSummary()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        let savedSession = try XCTUnwrap(app.sessions[topic("11").topicKey])
        let savedRecord = try XCTUnwrap(app.activities.first)

        // 1. From Forums Home, a saved Ask run opens read-only inside History
        // (`SavedAnswerView`); nothing else moves.
        app.showForumsHome()
        XCTAssertTrue(app.browser.showsForumsHome)
        app.openPanelRoute(.history)
        XCTAssertEqual(app.router.item, .expanded(.history))

        app.openAgentRun(id: runA.id)
        XCTAssertEqual(app.savedAnswerRunID, runA.id)
        XCTAssertEqual(app.router.item, .expanded(.history))
        XCTAssertTrue(app.browser.showsForumsHome)
        XCTAssertEqual(app.assistantMode, .summary)
        app.savedAnswerRunID = nil

        // Modal History sheet also dismisses on Open for saved sessions, records, and watched topics.
        app.openPanelRoute(.history)
        XCTAssertEqual(app.router.item, .expanded(.history))
        app.open(session: savedSession)
        XCTAssertNil(app.router.item)

        app.openPanelRoute(.history)
        XCTAssertEqual(app.router.item, .expanded(.history))
        app.open(record: savedRecord)
        XCTAssertNil(app.router.item)

        app.openPanelRoute(.history)
        XCTAssertEqual(app.router.item, .expanded(.history))
        app.openWatched(watched)
        XCTAssertNil(app.router.item)

        // 2. Opening a saved Summary from in-panel/in-drawer History while in Agent mode
        // resets assistantMode to .summary and steps a .large drawer down to .medium.
        app.router.presentDrawer()
        app.router.drawerAppeared()
        app.router.drawerDetent = .large
        app.assistantMode = .browserAgent
        app.panelRoute = .history
        app.open(session: savedSession)
        XCTAssertEqual(app.panelRoute, .topic)
        XCTAssertEqual(app.assistantMode, .summary)
        XCTAssertEqual(app.router.drawerDetent, .medium)
    }

    func testBatchLimitPresetRegeneratesSummaryAndRapidStartSummaryIsIdempotent() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .ollama, model: "model-a")
        harness.ai.gated = false

        // 1. Summarize topic 12, then run with an explicit per-run batchLimit on the already-summarized topic.
        harness.deliver(topicPage(topic("12")))
        app.startSummary()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(harness.ai.calls.filter { $0.kind == "summary" }.count, 1)

        app.startSummary(batchLimit: SummaryBatchLimit.presets[0])
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        let summaryCalls = harness.ai.calls.filter { $0.kind == "summary" }
        XCTAssertEqual(summaryCalls.count, 2)
        XCTAssertEqual(summaryCalls.last?.batchLimit, SummaryBatchLimit.presets[0])

        // 2. Rapid repeated startSummary calls are idempotent and keep panelRoute on .topic.
        harness.ai.gated = true
        XCTAssertEqual(app.panelRoute, .topic)
        app.startSummary(regenerate: true)
        app.startSummary(regenerate: true)
        XCTAssertEqual(app.panelRoute, .topic)
        XCTAssertEqual(app.activities.filter { !$0.status.isTerminal }.count, 1)

        harness.ai.gated = false
        harness.ai.releaseAll()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
    }

    func testSavedDataCountsOnlySavedItemsExcludesEmptyForumsAndEnablesClearAllWithDigests() async throws {
        let harness = makeHarness()
        let app = harness.app
        select(app, .ollama, model: "model-a")
        harness.ai.gated = false

        // 1. Merely opening a topic in the browser must not count as a saved item or saved-data forum.
        harness.deliver(topicPage(topic("50")))
        XCTAssertEqual(app.savedItemCount(forSiteURL: site), 0)
        XCTAssertFalse(app.siteURLsWithSavedData.contains(site))

        // 2. Summarizing makes it 1 saved item; deleting the session in History removes the forum from saved-data rows
        // even though terminal WorkRecords remain in `activities` (no "0 saved items" row).
        app.startSummary()
        try await waitUntil { app.activities.allSatisfy(\.status.isTerminal) }
        XCTAssertEqual(app.savedItemCount(forSiteURL: site), 1)
        XCTAssertEqual(app.siteURLsWithSavedData, [site])

        app.deleteSession(topicKey: topic("50").topicKey)
        XCTAssertEqual(app.savedItemCount(forSiteURL: site), 0)
        XCTAssertFalse(app.siteURLsWithSavedData.contains(site))

        app.clearAllSavedData()
        XCTAssertFalse(app.hasAnySavedData)
    }

    func testProviderConnectionValidatesRoleModelAndPreservesActiveTestingStateOnRace() async throws {
        let harness = makeHarness()
        let app = harness.app

        // 1. Role-scoped Test & save must test the role's chosen model (e.g., Vertex AI custom model), not defaultModel.
        harness.ai.gated = false
        var vertexConfig = app.settings.configuration(for: .vertexAI)
        vertexConfig.apiKey = "vertex-key-1"
        app.setConfiguration(vertexConfig, for: .vertexAI)
        app.settings.assistantModel = ModelSelection(provider: .vertexAI, model: "gemini-2.5-pro")
        let vertexState = await app.testAndSaveProvider(scope: .role(.assistant))
        XCTAssertEqual(vertexState, .success)
        XCTAssertEqual(harness.ai.calls.last?.configuration.model, "gemini-2.5-pro")

        // 2. AIService.testConnection rejects an unavailable model ID when /models succeeds, while provider-only checks pass.
        let protocolConfig = URLSessionConfiguration.ephemeral
        protocolConfig.protocolClasses = [ProviderModelsStubProtocol.self]
        let service = AIService(session: URLSession(configuration: protocolConfig))
        var roleConfig = ProviderConfiguration(model: "nonexistent-model-xyz", baseURL: "https://api.openai.com/v1", apiKey: "sk-test")
        do {
            try await service.testConnection(configuration: roleConfig, provider: .openAI)
            XCTFail("Testing connection with an unavailable model ID must fail")
        } catch AssistantError.missingConfiguration(let message) {
            XCTAssertTrue(message.contains("nonexistent-model-xyz"))
        }
        roleConfig.model = ""
        try await service.testConnection(configuration: roleConfig, provider: .openAI)

        // 3. When a stale Test & save finishes after a newer Test & save has already started, it keeps `.testing` instead of clearing to `.idle`.
        harness.ai.gated = true
        select(app, .openAI, model: "gpt-4o-mini", key: "key-old")
        let firstTask = Task { await app.testAndSaveProvider(scope: .role(.assistant)) }
        try await waitUntil { harness.ai.waiting == 1 }

        var updatedOpenAI = app.settings.configuration(for: .openAI)
        updatedOpenAI.apiKey = "key-new"
        app.setConfiguration(updatedOpenAI, for: .openAI)

        let secondTask = Task { await app.testAndSaveProvider(scope: .role(.assistant)) }
        try await waitUntil { harness.ai.waiting == 2 }

        harness.ai.releaseFirst()
        let firstState = await firstTask.value
        XCTAssertEqual(firstState, .testing, "Superseded test finishing while a newer test is active must keep .testing")

        harness.ai.releaseAll()
        let secondState = await secondTask.value
        XCTAssertEqual(secondState, .success)

        // 4. Changing the role's model ID mid-test makes the in-flight role connection check stale.
        let modelEditTask = Task { await app.testConnection(for: .assistant) }
        try await waitUntil { harness.ai.waiting == 1 }
        app.settings.assistantModel = ModelSelection(provider: .openAI, model: "gpt-4.1")
        harness.ai.releaseAll()
        let modelEditResult = await modelEditTask.value
        XCTAssertEqual(modelEditResult, .stale)
    }

    func testSplitResizeWithModalOpenDefersSplitPanelAndSyncsDrawerOnModalDismiss() {
        let harness = makeHarness()
        let app = harness.app
        app.settings.hasCompletedOnboarding = true
        app.settings.acceptedTermsVersion = TermsOfUse.currentVersion
        app.browser.load(URL(string: "about:blank")!)
        harness.deliver(topicPage(topic("70")))

        // Compact window has the AI drawer open, then opens Settings over it:
        app.router.splitLayout = false
        app.router.openDrawer(at: .medium)
        app.router.presentDrawer()
        app.router.drawerAppeared()
        app.router.item = .expanded(.settings)
        XCTAssertNotNil(app.rootPresentation)
        XCTAssertEqual(app.router.drawerPhase, .shown)

        // Window widens into Split View while Settings is still presented (`ContentView.updateLayout`):
        app.router.splitLayout = true
        app.router.splitPanelMode = app.router.wantsDrawer ? .shown : .auto
        app.router.closeDrawer()
        app.syncDrawer()
        XCTAssertEqual(app.router.drawerPhase, .shown, "Live modal hosted inside the drawer is kept until dismissed")
        XCTAssertFalse(app.showsSplitPanel(forWidth: 1_032))

        // Render WorkspaceView at Split View width: AssistantPanel must NOT mount beside WKWebView while the compact drawer is .shown.
        let actions = BrowserActions(
            addForum: {}, translatePosts: {},
            openAssistant: {}, openPanel: { _ in }, openForum: { _ in }, showForumsHome: {},
            openHistory: {}, openSettings: {}, showShareHowTo: {}
        )
        let host = UIHostingController(
            rootView: WorkspaceView(
                app: app,
                browser: app.browser,
                router: app.router,
                width: 1_032,
                actions: actions,
                addressFocusRequest: 0,
                onOpenURL: { _ in }
            )
        )
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map(UIWindow.init(windowScene:)) ?? UIWindow(frame: CGRect(x: 0, y: 0, width: 1_032, height: 768))
        window.frame = CGRect(x: 0, y: 0, width: 1_032, height: 768)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
            app.browser.webView.stopLoading()
        }
        host.view.layoutIfNeeded()
        RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        host.view.layoutIfNeeded()

        XCTAssertGreaterThan(
            app.browser.webView.bounds.width,
            1_000,
            "SplitWorkspace must keep full-width web view and not mount AssistantPanel while the compact AI drawer is still .shown"
        )

        // Dismissing Settings immediately starts dismissing the drawer, and once dismissed (.closed), SplitWorkspace mounts AssistantPanel.
        app.dismissRootPresentation(.expanded(.settings))
        XCTAssertEqual(app.router.drawerPhase, .dismissing)
        XCTAssertFalse(app.isAIViewShown, "Neither drawer nor split panel is shown while drawer is still dismissing")

        app.router.drawerDismissed()
        XCTAssertEqual(app.router.drawerPhase, .closed)
        XCTAssertTrue(app.isAIViewShown)
        XCTAssertTrue(app.showsSplitPanel(forWidth: 1_032))
        RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        host.view.layoutIfNeeded()
        XCTAssertLessThan(
            app.browser.webView.bounds.width,
            700,
            "SplitWorkspace mounts AssistantPanel beside WKWebView once the compact drawer reaches .closed"
        )
    }

    func testSettingsWatchedOpenDismissesSettingsAndDailyPodcastRequiresDailyDigest() async throws {
        var watched = WatchedTopic(siteURL: site, topicID: "88", url: topic("88").url, title: "Watched 88", knownPostCount: 2)
        watched.newReplies = 3
        let harness = makeHarness(snapshot: AppSnapshot(watchedTopics: [watched]))
        let app = harness.app
        app.settings.hasCompletedOnboarding = true
        app.settings.acceptedTermsVersion = TermsOfUse.currentVersion

        // 1. Manual watch check publishes `isCheckingWatches` while in flight, and opening a watched topic dismisses Settings.
        StateForumStub.postCounts = ["88": 5]
        StateForumStub.gate(path: "/t/88.json")
        let check = Task { await app.checkWatchedTopics(reason: .manual) }
        try await waitUntil { StateForumStub.isWaiting }
        XCTAssertTrue(app.isCheckingWatches)
        StateForumStub.release()
        await check.value
        XCTAssertFalse(app.isCheckingWatches)

        app.router.item = .expanded(.settings)
        app.openWatched(watched)
        XCTAssertNil(app.router.item, "Opening a watched topic from Settings › Watched topics must dismiss Settings")
        XCTAssertEqual(app.watchedTopics.first?.newReplies, 0)
        defer { app.browser.webView.stopLoading() }
    }

    private func findScrollView(in view: UIView, minContentHeight: CGFloat) -> UIScrollView? {
        var candidates: [UIScrollView] = []
        func walk(_ v: UIView) {
            if let sv = v as? UIScrollView, sv.bounds.height > 150, sv.contentSize.height >= minContentHeight {
                candidates.append(sv)
            }
            for sub in v.subviews { walk(sub) }
        }
        walk(view)
        return candidates.max(by: { $0.contentSize.height < $1.contentSize.height })
    }

    private func findSwitch(in view: UIView) -> UISwitch? {
        if let control = view as? UISwitch { return control }
        for subview in view.subviews {
            if let found = findSwitch(in: subview) { return found }
        }
        return nil
    }
}

private final class ProviderModelsStubProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let body = #"{"data":[{"id":"gpt-4o-mini"},{"id":"gpt-4.1"}]}"#
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

// MARK: - Stubs

/// Stands in for the AI provider: records what each call ran with, streams
/// one delta, then (while `gated`) waits until the test releases it —
/// ignoring task cancellation, like a provider that answers anyway. Also
/// used by DailyDigestTests.
final class StateAIStub: AIService, @unchecked Sendable {
    struct Call {
        var kind: String
        var provider: AIProvider
        var configuration: ProviderConfiguration
        var batchLimit: Int?
        var contextLimit: Int?
        var customPrompt = ""
        var content = ""
        var summary = ""

        var label: String { "\(provider.rawValue)/\(configuration.model)" }
    }

    @MainActor var calls: [Call] = []
    @MainActor var gated = true
    @MainActor var failConnection = false
    @MainActor var echoContentInSummary = false
    @MainActor var summaryError: Error?
    @MainActor var discoverError: Error?
    @MainActor private var waiters: [CheckedContinuation<Void, Never>] = []
    @MainActor private var activeSummaryProgress: (@MainActor (SummaryProgressEvent) -> Void)?
    @MainActor private var activeSummaryDelta: (@MainActor (String) -> Void)?
    @MainActor var waiting: Int { waiters.count }

    init() {
        super.init(session: .shared)
    }

    @MainActor func emitProgress(_ event: SummaryProgressEvent) {
        activeSummaryProgress?(event)
    }

    @MainActor func emitDelta(_ delta: String) {
        activeSummaryDelta?(delta)
    }

    @MainActor func releaseFirst() {
        guard !waiters.isEmpty else { return }
        waiters.removeFirst().resume()
    }

    @MainActor func releaseLast() {
        waiters.popLast()?.resume()
    }

    @MainActor func releaseAll() {
        let pending = waiters
        waiters = []
        pending.forEach { $0.resume() }
    }

    @MainActor private func arrive(_ call: Call, delta: String? = nil, onDelta: (@MainActor (String) -> Void)? = nil) async {
        calls.append(call)
        if let delta { onDelta?(delta) }
        guard gated else { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    override func generateSummary(
        content: String,
        configuration: ProviderConfiguration,
        provider: AIProvider,
        customPrompt: String,
        discussion: DiscussionProfile,
        batchLimit: Int = SummaryBatchLimit.default,
        onDelta: @escaping @MainActor (String) -> Void,
        onProgress: @escaping @MainActor (SummaryProgressEvent) -> Void = { _ in }
    ) async throws -> String {
        await MainActor.run {
            activeSummaryProgress = onProgress
            activeSummaryDelta = onDelta
        }
        await onProgress(.batchStarted(level: 1, index: 0, count: 2))
        let call = Call(kind: "summary", provider: provider, configuration: configuration,
                        batchLimit: batchLimit, customPrompt: customPrompt, content: content)
        await arrive(call, delta: "[\(call.label)]", onDelta: onDelta)
        if let error = await summaryError { throw error }
        if await echoContentInSummary { return "Summary by \(call.label): \(content)" }
        return "Summary by \(call.label)"
    }

    override func answer(
        source: String,
        summary: String,
        history: [ChatMessage],
        contextLimit: Int,
        customPrompt: String,
        discussion: DiscussionProfile,
        configuration: ProviderConfiguration,
        provider: AIProvider,
        onDelta: @escaping @MainActor (String) -> Void,
        summaryIsStale: Bool = false
    ) async throws -> String {
        let call = Call(kind: "chat", provider: provider, configuration: configuration,
                        contextLimit: contextLimit, customPrompt: customPrompt, content: source, summary: summary)
        await arrive(call, delta: "[\(call.label)]", onDelta: onDelta)
        return "Answer by \(call.label)"
    }

    override func testConnection(configuration: ProviderConfiguration, provider: AIProvider) async throws {
        await arrive(Call(kind: "test", provider: provider, configuration: configuration))
        if await failConnection { throw AssistantError.http(401, "Bad key") }
    }

    override func discoverModels(configuration: ProviderConfiguration, provider: AIProvider) async throws -> [DiscoveredModel] {
        await arrive(Call(kind: "models", provider: provider, configuration: configuration))
        if let error = await discoverError { throw error }
        return [DiscoveredModel(id: "\(provider.rawValue)-model")]
    }

    override func complete(
        system: String,
        messages: [ChatMessage],
        configuration: ProviderConfiguration,
        provider: AIProvider,
        maxTokens: Int = 512
    ) async throws -> String {
        let call = Call(kind: "complete", provider: provider, configuration: configuration)
        await arrive(call)
        return "Completed by \(call.label)"
    }
}

/// Forum endpoints for any `/t/{id}.json`, `/raw/{id}`, and
/// `/site/basic-info.json`, plus topic lists set per host (`lists`). One
/// path at a time can be held until released; `offline` fails every request
/// like a device without a connection. Also used by DailyDigestTests.
final class StateForumStub: URLProtocol {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var gatedPath: String?
    nonisolated(unsafe) private static var held: (() -> Void)?
    nonisolated(unsafe) private static var seen: [String] = []
    nonisolated(unsafe) private static var seenWithQuery: [String] = []
    nonisolated(unsafe) private static var counts: [String: Int] = [:]
    nonisolated(unsafe) private static var listBodies: [String: String] = [:]
    nonisolated(unsafe) private static var isOffline = false

    /// Topic list bodies by "host/path", e.g. "forum.example.com/top.json".
    static var lists: [String: String] {
        get { lock.withLock { listBodies } }
        set { lock.withLock { listBodies = newValue } }
    }

    static var offline: Bool {
        get { lock.withLock { isOffline } }
        set { lock.withLock { isOffline = newValue } }
    }

    /// Every request so far, as its path.
    static var requests: [String] { lock.withLock { seen } }
    /// Every request so far, as path?query.
    static var requestsWithQuery: [String] { lock.withLock { seenWithQuery } }

    static var postCounts: [String: Int] {
        get { lock.withLock { counts } }
        set { lock.withLock { counts = newValue } }
    }

    static var isWaiting: Bool { lock.withLock { held != nil } }

    static func reset() {
        lock.withLock {
            gatedPath = nil
            held = nil
            seen = []
            seenWithQuery = []
            counts = [:]
            listBodies = [:]
            isOffline = false
        }
    }

    static func gate(path: String) {
        lock.withLock { gatedPath = path }
    }

    static func release() {
        let respond: (() -> Void)? = lock.withLock {
            let value = held
            held = nil
            gatedPath = nil
            return value
        }
        respond?()
    }

    static func count(of path: String) -> Int {
        lock.withLock { seen.filter { $0 == path }.count }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let path = request.url?.path ?? ""
        if Self.offline {
            Self.lock.withLock { Self.seen.append(path) }
            client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
            return
        }
        let listKey = "\(request.url?.host ?? "")\(path)"
        let pathAndQuery = request.url?.query.map { "\(path)?\($0)" } ?? path
        let respond = { [self] in
            let (status, body) = Self.lists[listKey].map { (200, $0) } ?? Self.body(for: path)
            let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
        let hold: Bool = Self.lock.withLock {
            Self.seen.append(path)
            Self.seenWithQuery.append(pathAndQuery)
            // A gate is a path, or a path?query for one page.
            guard Self.gatedPath == path || Self.gatedPath == pathAndQuery, Self.held == nil else { return false }
            Self.held = respond
            return true
        }
        if !hold { respond() }
    }

    override func stopLoading() {}

    private static func body(for path: String) -> (Int, String) {
        let parts = path.split(separator: "/").map(String.init)
        if path == "/site/basic-info.json" {
            return (200, #"{"title":"Stub Forum"}"#)
        }
        if parts.count == 2, parts[0] == "t", parts[1].hasSuffix(".json") {
            let id = String(parts[1].dropLast(5))
            let posts = postCounts[id] ?? 2
            return (200, #"{"title":"Topic \#(id)","slug":"topic-\#(id)","posts_count":\#(posts)}"#)
        }
        if parts.count == 2, parts[0] == "raw" {
            return (200, "alice | 2026-10-20 12:00:00 UTC | #1\nPost 1 of topic \(parts[1])\n\n\nbob | 2026-10-20 12:05:00 UTC | #2\nPost 2\n")
        }
        return (404, "missing")
    }
}

/// The background grace period on demand.
@MainActor
final class FakeBackgroundGrace: BackgroundGracing {
    private(set) var begun = 0
    private(set) var ended = 0
    private var expiration: (() -> Void)?

    func begin(name: String, expiration: @escaping () -> Void) -> UIBackgroundTaskIdentifier {
        begun += 1
        self.expiration = expiration
        return UIBackgroundTaskIdentifier(rawValue: begun)
    }

    func end(_ id: UIBackgroundTaskIdentifier) {
        ended += 1
        expiration = nil
    }

    /// The system's time is up.
    func expire() {
        expiration?()
    }
}

private final class ChatPayloadInspectorStub: URLProtocol {
    private static let lock = NSLock()
    nonisolated(unsafe) static var failNext = false
    nonisolated(unsafe) static var lastRecordedRoles: [String] = []

    static func reset() {
        lock.withLock {
            failNext = false
            lastRecordedRoles = []
        }
    }

    override class func canInit(with request: URLRequest) -> Bool {
        request.url?.path.hasSuffix("/messages") == true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var bodyData = request.httpBody
        if bodyData == nil, let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 4096)
            var data = Data()
            while stream.hasBytesAvailable {
                let read = stream.read(&buffer, maxLength: buffer.count)
                if read > 0 { data.append(buffer, count: read) } else { break }
            }
            stream.close()
            bodyData = data
        }
        if let bodyData,
           let json = try? JSONSerialization.jsonObject(with: bodyData) as? [String: Any],
           let messages = json["messages"] as? [[String: Any]] {
            let roles = messages.compactMap { $0["role"] as? String }
            Self.lock.withLock { Self.lastRecordedRoles = roles }
        }

        let shouldFail = Self.lock.withLock { Self.failNext }
        if shouldFail {
            let response = HTTPURLResponse(url: request.url!, statusCode: 500, httpVersion: "HTTP/1.1", headerFields: nil)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(#"{"error":{"message":"Server overload"}}"#.utf8))
            client?.urlProtocolDidFinishLoading(self)
            return
        }

        let sse = "data: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"Recovered answer\"}}\n\ndata: [DONE]\n\n"
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "text/event-stream"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(sse.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}


// MARK: - Finished sections of a long summary

/// The real `AIService` with only the provider request faked: six sections, each answered by its post number.
private final class SectionAIStub: AIService, @unchecked Sendable {
    @MainActor var sections: [Int] = []
    @MainActor var finals: [String] = []
    /// Runs once while section 5 is being answered: what happens to the job there.
    @MainActor var atSectionFive: (@MainActor () throws -> Void)?

    init() { super.init(session: .shared) }

    /// The section whose answer is cut at the token limit.
    @MainActor var cutSection: Int?

    override func streamReply(
        system: String, messages: [ChatMessage], configuration: ProviderConfiguration, provider: AIProvider,
        maxTokens: Int = 16_384, onDelta: @escaping @MainActor (String) -> Void
    ) async throws -> (text: String, isCut: Bool) {
        let text = messages.last?.content ?? ""
        return try await MainActor.run {
            guard system == PromptBuilder.chunkPrompt(DiscourseAgent.discussion) else {
                finals.append(text)
                return ("Final", false)
            }
            let number = text.firstMatch(of: /marker-(\d+)/).flatMap { Int($0.1) } ?? 0
            sections.append(number)
            if number == 5, let action = atSectionFive {
                atSectionFive = nil
                try action()
            }
            return ("partial-\(number)", number == cutSection)
        }
    }
}

@MainActor
final class SummarySectionCacheTests: XCTestCase {
    private let site = "https://forum.example.com"

    private func makeApp() -> (app: AppModel, ai: SectionAIStub) {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let store = PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        var seeded = AppSnapshot()
        seeded.ensureForum(site)
        try? store.save(seeded)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StateForumStub.self]
        let session = URLSession(configuration: configuration)
        let ai = SectionAIStub()
        let app = AppModel(
            store: store,
            forumService: ForumService(session: session, pacer: ForumRequestPacer(clock: InstantPacingClock())),
            aiService: ai
        )
        app.usesDirectForumRequests = true
        app.allowAllAIProviders()
        app.browser.stopLoading()
        app.browser.onPageContextChanged = nil
        app.selectModel(ModelSelection(provider: .ollama, model: "model-a"), for: .role(.assistant))
        app.settings.summaryBatchLimit = SummaryBatchLimit.minimum
        StateForumStub.postCounts = ["1": 6]
        StateForumStub.lists = ["forum.example.com/raw/1": (1...6).map {
            "alice | 2026-10-20 12:00:00 UTC | #\($0)\n\nmarker-\($0) " + String(repeating: "word ", count: 3_800)
                + "\n\n-------------------------\n\n"
        }.joined()]
        addTeardownBlock { @MainActor in
            app.browser.stopLoading()
            session.invalidateAndCancel()
            StateForumStub.reset()
        }
        return (app, ai)
    }

    private var topic: ForumTopic {
        ForumTopic(siteURL: site, topicID: "1", url: URL(string: "\(site)/t/topic-1/1")!, title: "Topic 1")
    }

    /// One summary run to its end. `regenerate` is what Retry passes.
    private func summarize(_ app: AppModel, regenerate: Bool = false) async throws {
        XCTAssertTrue(app.enqueueSummary(for: topic, regenerate: regenerate))
        let deadline = Date().addingTimeInterval(30)
        while app.activities.contains(where: { !$0.status.isTerminal }) {
            if Date() > deadline { return XCTFail("The summary never ended") }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    func testRetryAfterAFailureAsksOnlyForTheSectionsNotYetRead() async throws {
        let (app, ai) = makeApp()
        try await fail(app, ai)

        try await summarize(app, regenerate: true)
        XCTAssertEqual(app.activities.first?.status, .completed)
        XCTAssertEqual(ai.sections, [5, 6], "the first four sections are reused")
        XCTAssertEqual(ai.finals.map { $0.matches(of: /partial-\d+/).map { String($0.0) } },
                       [(1...6).map { "partial-\($0)" }])
    }

    /// A thread with a saved summary, deleted by sync while a later run's sections are kept.
    func testDeletingOnAnotherDeviceDropsTheSections() async throws {
        let (app, ai) = makeApp()
        try await summarize(app)
        ai.sections = []
        try await fail(app, ai, regenerate: true)
        let session = try XCTUnwrap(app.sessions[topic.topicKey])
        app.applyRemote(SyncChanges(sessions: [.init(id: topic.topicKey, expected: session, value: nil)]))
        XCTAssertNil(app.sessions[topic.topicKey])
        try await summarize(app, regenerate: true)
        XCTAssertEqual(ai.sections, Array(1...6))
    }

    /// A summary that stops with sections 1-4 read; `ai.sections` is cleared for the next run.
    private func fail(_ app: AppModel, _ ai: SectionAIStub, regenerate: Bool = false) async throws {
        ai.atSectionFive = { throw AssistantError.http(502, "Bad gateway") }
        try await summarize(app, regenerate: regenerate)
        XCTAssertEqual(app.activities.first?.status, .failed)
        XCTAssertEqual(ai.sections, [1, 2, 3, 4, 5])
        ai.sections = []
    }

    /// Paused (the app left): the sections read stay. The answer that arrives after the pause is not
    /// kept: a stream that was cut off may look finished.
    func testAPausedSummaryKeepsTheSectionsItRead() async throws {
        let (app, ai) = makeApp()
        app.restorePendingTasksIfNeeded()
        ai.atSectionFive = { app.pauseActiveWork() }
        XCTAssertTrue(app.enqueueSummary(for: topic))
        let deadline = Date().addingTimeInterval(30)
        while ai.atSectionFive != nil, Date() < deadline { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(app.activities.first?.status, .queued)
        XCTAssertEqual(ai.sections, [1, 2, 3, 4, 5])

        ai.sections = []
        app.handleScenePhase(.active)
        while app.activities.contains(where: { !$0.status.isTerminal }), Date() < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(app.activities.first?.status, .completed)
        XCTAssertEqual(ai.sections, [5, 6])
    }

    func testACutSectionIsAskedForAgain() async throws {
        let (app, ai) = makeApp()
        ai.cutSection = 3
        try await fail(app, ai)
        try await summarize(app, regenerate: true)
        XCTAssertEqual(ai.sections, [3, 5, 6])
    }

    func testRegeneratingAFinishedSummaryAsksForEverySection() async throws {
        let (app, ai) = makeApp()
        try await summarize(app)
        ai.sections = []
        try await summarize(app, regenerate: true)
        XCTAssertEqual(ai.sections, Array(1...6))
    }

    func testCancellingDropsTheSections() async throws {
        let (app, ai) = makeApp()
        ai.atSectionFive = { app.cancel(record: try XCTUnwrap(app.activities.first)) }
        try await summarize(app)
        XCTAssertEqual(app.activities.first?.status, .cancelled)
        // The cancelled task unwinds after its record is already terminal.
        try await Task.sleep(for: .milliseconds(200))
        ai.sections = []
        try await summarize(app, regenerate: true)
        XCTAssertEqual(ai.sections, Array(1...6))
    }

    func testDeletingOrClearingDropsTheSections() async throws {
        let key = topic.topicKey
        let removals: [(String, @MainActor (AppModel) async throws -> Void)] = [
            ("failed record", { $0.removeActivity(id: try XCTUnwrap($0.activities.first).id) }),
            ("saved summary", { app in
                app.removeActivity(id: try XCTUnwrap(app.activities.first).id)
                app.deleteSession(topicKey: key)
            }),
            ("session only", { $0.deleteSession(topicKey: key) }),
            ("archived summary", { $0.deleteArchived(key: "s:" + key) }),
            ("history clear", { await $0.clearHistory(HistoryClearPlan(
                from: .distantPast, to: Date(), kinds: .ai, visits: 0, itemKeys: ["s:" + key])) }),
            ("forum with its data", { app in
                app.removeForum(try XCTUnwrap(app.forum(for: "https://forum.example.com")), deleteData: true)
                app.recordVisit(siteURL: "https://forum.example.com", kind: .discourse, name: nil, iconURL: nil)
            }),
            ("all saved data", { $0.clearAllSavedData() })
        ]
        for (name, remove) in removals {
            let (app, ai) = makeApp()
            try await fail(app, ai)
            try await remove(app)
            try await summarize(app)
            XCTAssertEqual(ai.sections, Array(1...6), name)
        }
    }

    func testAnotherModelAsksForItsOwnSections() async throws {
        let (app, ai) = makeApp()
        try await fail(app, ai)
        app.selectModel(ModelSelection(provider: .ollama, model: "model-b"), for: .role(.assistant))
        try await summarize(app, regenerate: true)
        XCTAssertEqual(ai.sections, Array(1...6))
    }

    func testTheCacheHoldsAtMostSixtySectionsAndOneMegabyteOldestDroppedFirst() {
        let cache = SummarySectionCache()
        func key(_ section: String) -> SHA256.Digest {
            SummarySectionCache.key(provider: .ollama, model: "m", prompt: "p", section: section)
        }
        for index in 0...SummarySectionCache.maxSections {
            cache.store("text \(index)", for: key("\(index)"), job: "a")
        }
        XCTAssertNil(cache.text(for: key("0")))
        XCTAssertEqual(cache.text(for: key("1")), "text 1")
        XCTAssertEqual(cache.text(for: key("60")), "text 60")

        cache.removeAll()
        for section in ["x", "y", "z"] {
            cache.store(String(repeating: section, count: 400_000), for: key(section), job: "a")
        }
        XCTAssertNil(cache.text(for: key("x")))
        XCTAssertNotNil(cache.text(for: key("y")))
        XCTAssertNotNil(cache.text(for: key("z")))
    }
}
