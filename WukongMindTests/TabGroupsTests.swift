import XCTest
@testable import WukongMind

/// Tab groups (`TabGroups.swift`): one list of tabs, the group shown, saving, closing, reopening and moving.
@MainActor
final class TabGroupsTests: XCTestCase {
    private struct NoOpBackgroundGrace: BackgroundGracing {
        func begin(name: String, expiration: @escaping () -> Void) -> UIBackgroundTaskIdentifier { .invalid }
        func end(_ id: UIBackgroundTaskIdentifier) {}
    }

    private var folder: URL!
    private var app: AppModel!
    private var tabs: BrowserTabs { app.tabs }

    override func setUp() async throws {
        try await super.setUp()
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("TabGroups-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        app = makeApp()
    }

    override func tearDown() async throws {
        end(app)
        app = nil
        try? FileManager.default.removeItem(at: folder)
        try await super.tearDown()
    }

    /// Every app of one test reads and writes the same files, like one app that quits and starts again.
    private func makeApp() -> AppModel {
        AppModel(
            store: PersistentStore(fileURL: folder.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            browser: nil,
            websiteDataStore: .nonPersistent(),
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            podcastDirectory: folder.appendingPathComponent("Podcasts", isDirectory: true),
            workspaceDirectory: folder.appendingPathComponent("Workspace", isDirectory: true),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor(),
            backgroundGrace: NoOpBackgroundGrace()
        )
    }

    private func end(_ app: AppModel) {
        for tab in app.tabs.tabs { tab.browser.stopLoading() }
        app.podcast.cancelReadAloud()
    }

    private func quitAndStartAgain() {
        app.flushPendingSaves()
        app.recentlyClosedStore.flush()
        end(app)
        app.suppressesPersistence = true
        app = makeApp()
    }

    private func ids(_ tabs: [BrowserTab]) -> [String] { tabs.map(\.id) }

    /// Tabs t1, t2; group Work with t3 (front) and t4. Tabs is shown, t2 in front.
    private func makeWork() throws -> UUID {
        _ = tabs.openTab()
        let work = try XCTUnwrap(tabs.addGroup(named: " Work\n")).id
        XCTAssertTrue(tabs.showGroup(work))
        _ = tabs.openTab(inFront: false)
        XCTAssertTrue(tabs.showGroup(nil))
        XCTAssertEqual(ids(tabs.shownTabs), ["t1", "t2"])
        XCTAssertEqual(ids(tabs.tabs(in: work)), ["t3", "t4"])
        XCTAssertEqual(tabs.currentTabID, "t2")
        return work
    }

    func testGroupsNamesAndFrontTabsComeBackAfterAQuit() throws {
        let work = try makeWork()
        let empty = try XCTUnwrap(tabs.addGroup(named: "Trip")).id
        XCTAssertTrue(tabs.showGroup(work))
        XCTAssertTrue(tabs.switchToTab(id: "t4"))
        XCTAssertTrue(tabs.renameGroup(work, to: "Office"))

        quitAndStartAgain()

        XCTAssertEqual(tabs.groups.map(\.id), [work, empty])
        XCTAssertEqual(tabs.groups.map(\.name), ["Office", "Trip"])
        XCTAssertEqual(tabs.currentGroupID, work)
        XCTAssertEqual(tabs.currentTabID, "t4")
        XCTAssertEqual(ids(tabs.shownTabs), ["t3", "t4"])
        XCTAssertTrue(tabs.tabs(in: empty).isEmpty)
        XCTAssertTrue(tabs.showGroup(nil))
        XCTAssertEqual(tabs.currentTabID, "t2", "Tabs forgot which tab was in front.")
        XCTAssertTrue(tabs.showGroup(work))
        XCTAssertEqual(tabs.currentTabID, "t4")
    }

    func testAnOldFileOpensAndATabOfAnUnknownGroupGoesToTabs() throws {
        XCTAssertNil(tabs.exportState().groups)
        let plain = try JSONEncoder().encode(tabs.exportState())
        XCTAssertFalse(String(decoding: plain, as: UTF8.self).contains("roup"), "Without groups the file must stay as it was.")
        XCTAssertEqual(try JSONDecoder().decode(SavedBrowserTabsState.self, from: plain), tabs.exportState())

        let lost = SavedBrowserTab(id: "t7", url: nil, title: "", conversationID: UUID(), groupID: UUID())
        let store = PersistentStore(fileURL: folder.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        end(app)
        app.suppressesPersistence = true
        try store.save(AppSnapshot(browserTabs: SavedBrowserTabsState(tabs: [lost], currentTabID: "t7", nextTabNumber: 8)))
        app = makeApp()
        XCTAssertEqual(ids(tabs.tabs(in: nil)), ["t7"])
        XCTAssertNil(tabs.currentGroupID)
    }

    func testTabsStayInTheirGroupAndKeysAndOrderStayInside() throws {
        let work = try makeWork()
        // A tab opened from a tab joins it, also when its group is not shown (a page's pop-up, the Agent's open).
        let fromWork = try tabs.openTabForTool(after: "t3").get()
        XCTAssertEqual(ids(tabs.tabs(in: work)), ["t3", fromWork.id, "t4"])
        XCTAssertNil(tabs.currentGroupID)
        XCTAssertNil(try XCTUnwrap(tabs.openTab(inFront: false)).groupID)

        XCTAssertTrue(tabs.showGroup(work))
        XCTAssertEqual(tabs.currentTabID, "t3")
        XCTAssertEqual([1, 2, 3, 4, 9].map { tabs.tabID(number: $0) }, ["t3", fromWork.id, "t4", nil, "t4"])
        XCTAssertTrue(app.switchPreviousTab())
        XCTAssertEqual(tabs.currentTabID, "t4")
        XCTAssertTrue(app.switchNextTab())
        XCTAssertEqual(tabs.currentTabID, "t3")

        XCTAssertFalse(tabs.moveTabEarlier(id: "t3"), "The first of its group has no earlier place.")
        XCTAssertFalse(tabs.moveTabLater(id: "t4"))
        XCTAssertTrue(tabs.moveTabEarlier(id: "t4"))
        XCTAssertEqual(ids(tabs.shownTabs), ["t3", "t4", fromWork.id])
    }

    func testClosingTheLastTabOfAGroupStaysThereAndUndoBringsItBack() throws {
        let work = try makeWork()
        XCTAssertTrue(tabs.showGroup(work))
        XCTAssertTrue(app.closeTabWithUndo(id: "t3"))
        XCTAssertEqual(tabs.currentTabID, "t4", "The front goes to the next tab of the group, not of another one.")
        XCTAssertTrue(app.closeTabWithUndo(id: "t4"))
        XCTAssertEqual(tabs.currentGroupID, work, "The browser must not jump to another group.")
        XCTAssertEqual(tabs.shownTabs.count, 1)
        XCTAssertTrue(tabs.currentTab.showsHome)

        XCTAssertEqual(app.undoCloseTab()?.id, "t4")
        XCTAssertEqual(ids(tabs.shownTabs), ["t4"], "The Home tab that took its place goes away.")
        XCTAssertEqual(ids(tabs.tabs(in: nil)), ["t1", "t2"])
        XCTAssertEqual(tabs.currentTabID, "t4")
        XCTAssertEqual(tabs.currentGroupID, work)
    }

    func testAReopenedTabShowsItsGroupOrTheShownOneWhenThatIsGone() throws {
        let work = try makeWork()
        let t4 = try XCTUnwrap(tabs.tab(id: "t4"))
        t4.agentSession.appendVoiceTurn(.voiceUser, text: "Keep this")
        XCTAssertTrue(app.closeTabWithUndo(id: "t4"))
        quitAndStartAgain()
        app.finishLoadingRecentlyClosed()
        XCTAssertNil(tabs.currentGroupID)
        XCTAssertEqual(app.reopenClosedTab(id: "t4")?.groupID, work)
        XCTAssertEqual(tabs.currentTabID, "t4", "A tab reopened in another group must not stay out of sight.")

        XCTAssertTrue(app.closeTabWithUndo(id: "t4"))
        tabs.removeGroup(work)
        XCTAssertEqual(ids(tabs.tabs(in: nil)), ["t1", "t2", "t3"], "Tabs of a removed group go to Tabs.")
        let trip = try XCTUnwrap(tabs.addGroup(named: "Trip")).id
        XCTAssertTrue(tabs.showGroup(trip))
        XCTAssertEqual(app.reopenClosedTab(id: "t4")?.groupID, trip)
    }

    func testMovingATabKeepsTheGroupShownUnlessItWasTheOnlyTab() throws {
        let work = try makeWork()
        XCTAssertTrue(tabs.switchToTab(id: "t1"))
        XCTAssertTrue(tabs.moveTab(id: "t1", toGroup: work))
        XCTAssertEqual(ids(tabs.tabs(in: work)), ["t3", "t4", "t1"])
        XCTAssertNil(tabs.currentGroupID)
        XCTAssertEqual(tabs.currentTabID, "t2")
        XCTAssertFalse(tabs.moveTab(id: "t1", toGroup: work))
        XCTAssertFalse(tabs.moveTab(id: "t1", toGroup: UUID()))

        // Works at the limit too: nothing opens for it.
        while tabs.canOpenTab { _ = tabs.openTab(after: "t3", inFront: false) }
        let trip = try XCTUnwrap(tabs.addGroup(named: "Trip")).id
        XCTAssertFalse(tabs.showGroup(trip), "An empty group needs a Home tab, and there is no room for one.")
        XCTAssertTrue(tabs.moveTab(id: "t2", toGroup: work))
        XCTAssertEqual(tabs.currentTabID, "t2")
        XCTAssertEqual(tabs.currentGroupID, work, "The only tab takes the browser with it.")
        XCTAssertTrue(tabs.tabs(in: nil).isEmpty)

        // The page menu's move: the person stays on the page.
        XCTAssertTrue(tabs.moveTab(id: "t2", toGroup: trip, staysInFront: true))
        XCTAssertEqual(tabs.currentTabID, "t2")
        XCTAssertEqual(tabs.currentGroupID, trip)
        XCTAssertEqual(tabs.tabs.count, BrowserTabs.maxTabs)
    }

    func testAGroupFromTheTabsShownNamesLimitsAndClearAllData() throws {
        _ = tabs.openTab()
        XCTAssertNil(tabs.addGroup(named: " \n "))
        let all = try XCTUnwrap(tabs.addGroup(named: String(repeating: "a", count: 50), takingShownTabs: true))
        XCTAssertEqual(all.name.count, 40)
        XCTAssertEqual(ids(tabs.shownTabs), ["t1", "t2"])
        XCTAssertEqual(tabs.currentGroupID, all.id)
        XCTAssertEqual(tabs.currentTabID, "t2")
        XCTAssertFalse(tabs.renameGroup(all.id, to: ""))
        while tabs.canAddGroup { _ = tabs.addGroup(named: "Same name") }
        XCTAssertEqual(tabs.groups.count, 20)
        XCTAssertNil(tabs.addGroup(named: "One more"))

        app.clearAllSavedData()
        XCTAssertTrue(tabs.groups.isEmpty)
        XCTAssertEqual(tabs.tabs.count, 1)
        XCTAssertNil(tabs.currentGroupID)
    }

    // MARK: The overview's menu

    func testDeletingAGroupClosesItsTabsAndGoesToTabs() throws {
        let work = try makeWork()
        try XCTUnwrap(tabs.tab(id: "t4")).agentSession.appendVoiceTurn(.voiceUser, text: "Keep this")
        XCTAssertTrue(tabs.showGroup(work))
        XCTAssertTrue(app.closeTabWithUndo(id: "t1"))
        app.deleteTabGroup(work)
        XCTAssertTrue(tabs.groups.isEmpty)
        XCTAssertEqual(ids(tabs.tabs), ["t2"])
        XCTAssertEqual(tabs.currentTabID, "t2")
        XCTAssertEqual(app.recentlyClosed.map(\.savedTab.id), ["t3", "t4", "t1"])
        XCTAssertEqual(app.agentRuns.count, 1, "The chat of a closed tab goes to History.")
        XCTAssertEqual(app.tabClosedToast?.message, "Group deleted.")
        XCTAssertNil(app.tabClosedToast?.action, "An Undo here would bring back one tab only.")

        // Still gone after a quit, and a tab of it comes back in Tabs, not in a group that is no more.
        quitAndStartAgain()
        app.finishLoadingRecentlyClosed()
        XCTAssertTrue(tabs.groups.isEmpty)
        XCTAssertEqual(ids(tabs.tabs), ["t2"])
        let reopened = try XCTUnwrap(app.reopenClosedTab(id: "t4"))
        XCTAssertNil(reopened.groupID)
        XCTAssertEqual(ids(tabs.shownTabs), ids(tabs.tabs))
    }

    func testDeletingTheOnlyGroupWithTabsLeavesAHomeTabInTabs() throws {
        _ = tabs.openTab()
        let all = try XCTUnwrap(tabs.addGroup(named: "All", takingShownTabs: true)).id
        app.deleteTabGroup(all)
        XCTAssertTrue(tabs.groups.isEmpty)
        XCTAssertEqual(tabs.tabs.count, 1)
        XCTAssertNil(tabs.currentGroupID)
        XCTAssertTrue(tabs.currentTab.showsHome)
        XCTAssertFalse(["t1", "t2"].contains(tabs.currentTabID))
    }

    func testTheNameAlertStartsWithTheNameAndSavesOnlyAName() throws {
        let work = try makeWork()
        let new = app.tabGroupNameAlert(.new)
        XCTAssertEqual(new.title, "New Group")
        XCTAssertEqual(new.textFields?.first?.text, "")
        XCTAssertEqual(new.actions.map(\.isEnabled), [true, false], "A group needs a name.")
        let rename = app.tabGroupNameAlert(.rename(work))
        XCTAssertEqual(rename.title, "Rename Group")
        let field = try XCTUnwrap(rename.textFields?.first)
        XCTAssertEqual(field.text, "Work")
        for (text, canSave) in [(" ", false), ("Office", true)] {
            field.text = text
            field.sendActions(for: .editingChanged)
            XCTAssertEqual(rename.actions.map(\.isEnabled), [true, canSave], text)
        }
        app.saveTabGroup(.rename(work), name: "Office")
        XCTAssertEqual(tabs.group(work)?.name, "Office")
    }

    func testTheTabsButtonsMenuListsTheGroupShown() throws {
        let work = try makeWork()
        func listed() throws -> Int { try XCTUnwrap(BrowserTabsButton.buildMenuElements(for: app).last as? UIMenu).children.count }
        XCTAssertEqual(try listed(), 2)
        _ = tabs.openTab(after: "t3", inFront: false)
        XCTAssertEqual(try listed(), 2)
        XCTAssertTrue(tabs.showGroup(work))
        XCTAssertEqual(try listed(), 3)
    }

    // MARK: Moving and finding

    func testMoveMenuListsTheOtherGroupsAndANewGroupTakesTheTab() throws {
        let work = try makeWork()
        let menu = app.moveToGroupMenu(tabID: "t3", staysInFront: false)
        XCTAssertEqual(menu.children.compactMap { ($0 as? UIAction)?.title }, ["Tabs"])
        XCTAssertEqual(app.moveTargets(forTabID: "t1").map(\.name), ["Work"])
        XCTAssertEqual((menu.children.last as? UIMenu)?.children.map(\.title), ["New Group"])

        app.moveTabFromUI(id: "t1", toGroup: work, staysInFront: false)
        XCTAssertEqual(ids(tabs.tabs(in: work)), ["t3", "t4", "t1"])
        XCTAssertEqual(app.tabClosedToast?.message, "Moved to “Work”.")

        app.saveTabGroup(.forTab("t3", staysInFront: false), name: "Trip")
        XCTAssertEqual(ids(tabs.tabs(in: tabs.groups.last?.id)), ["t3"])
        app.saveTabGroup(.forTab("t99", staysInFront: false), name: "Late")
        XCTAssertEqual(tabs.groups.map(\.name), ["Work", "Trip"], "No empty group for a tab that was closed meanwhile.")
    }

    /// Searches go over all groups and name the group of a hit; a question's list of tabs stays in the group shown.
    func testAHitInAnotherGroupNamesIt() throws {
        let work = try makeWork()
        func open(_ name: String, after: String) throws -> BrowserTab {
            let tab = try XCTUnwrap(tabs.openTab(after: after, inFront: false))
            tab.browser.hideForumsHome()
            tab.browser.loadSamplePage("<title>\(name)</title>", at: URL(string: "https://\(name).example.com/harbour")!)
            return tab
        }
        let here = try open("here", after: "t2")
        let there = try open("there", after: "t3")
        XCTAssertEqual(app.openTabSuggestions(for: "there").map(\.place), ["there.example.com · Work"])
        XCTAssertEqual(app.openTabSuggestions(for: "here").map(\.place), ["here.example.com"])
        XCTAssertEqual(app.pickableTabs.map(\.id), [here.id])

        XCTAssertTrue(app.closeTabWithUndo(id: there.id))
        XCTAssertEqual(app.recentlyClosedRows(matching: ["there"]).map(\.subtitle), ["there.example.com · Work"])
        XCTAssertTrue(tabs.showGroup(work))
        XCTAssertEqual(app.recentlyClosedRows.map(\.subtitle), ["there.example.com"])
        XCTAssertEqual(app.otherGroupName(of: nil), "Tabs")
    }
}
