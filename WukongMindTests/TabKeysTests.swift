import UIKit
import XCTest
@testable import WukongMind

/// ⌘1 to ⌘9 and the page zoom keys. That the keys reach the app over a page is TabKeysUITests.
@MainActor
final class TabKeysTests: XCTestCase {
    func testNumbersGoToTabsByPlaceAndNineToTheLast() {
        let app = DrawerPerformanceTests.makeApp(.init(name: "tab-keys", runs: 0))
        XCTAssertEqual(app.tabs.tabID(number: 9), app.tabs.tabs[0].id)
        while app.tabs.tabs.count < 10 { _ = app.tabs.openTab(inFront: false) }
        let ids = app.tabs.tabs.map(\.id)
        XCTAssertEqual((1...9).map { app.tabs.tabID(number: $0) }, ids.prefix(8) + [ids[9]])
        while app.tabs.tabs.count > 2 { _ = app.tabs.closeTab(id: app.tabs.tabs[2].id) }
        XCTAssertNil(app.tabs.tabID(number: 3), "no third tab")
        XCTAssertNil(WorkspaceCommand.reload.tabNumber)
    }

    private final class Log: @unchecked Sendable { var posted: [WorkspaceCommand?] = [] }

    func testEveryKeyIsRegisteredOnceWithCommandAloneAndPostsWhatItSays() {
        let expected: [String: WorkspaceCommand] = [
            "1": .tab1, "2": .tab2, "3": .tab3, "4": .tab4, "5": .tab5, "6": .tab6, "7": .tab7, "8": .tab8, "9": .tab9,
            "+": .zoomIn, "=": .zoomIn, "-": .zoomOut, "0": .actualSize,
        ]
        let commands = TabKeyCommands.make()
        XCTAssertEqual(commands.compactMap(\.input).sorted(), expected.keys.sorted())
        let responder = UIView()
        for command in commands {
            let input = command.input ?? ""
            XCTAssertEqual(command.modifierFlags, .command, input)
            XCTAssertTrue(command.wantsPriorityOverSystemBehavior, input)
            let log = Log()
            let token = NotificationCenter.default.addObserver(forName: .dcWorkspaceCommand, object: nil, queue: nil) { log.posted.append(WorkspaceCommand($0)) }
            _ = responder.perform(command.action, with: command)
            NotificationCenter.default.removeObserver(token)
            XCTAssertEqual(log.posted, [expected[input]], input)
        }
    }

    func testZoomStepsThroughThePresetsOfTheSiteAndStopsAtTheEnds() throws {
        let app = DrawerPerformanceTests.makeApp(.init(name: "zoom-keys", runs: 0))
        let browser = ForumBrowserModel()
        app.stepPageZoom(.zoomIn, in: browser)
        XCTAssertTrue(app.settings.siteViewOverrides.isEmpty, "Home has no zoom")
        let url = try XCTUnwrap(URL(string: "https://zoom.example.com/page"))
        browser.simulatePageUpdateForTesting(url: url, title: "Page")
        func percent(after command: WorkspaceCommand, times: Int = 1) -> Int {
            for _ in 0..<times { app.stepPageZoom(command, in: browser) }
            return app.siteView(for: url).textPercent
        }
        XCTAssertEqual(percent(after: .zoomIn), 115)
        XCTAssertEqual(percent(after: .zoomOut, times: 2), 85)
        XCTAssertEqual(percent(after: .zoomOut, times: 9), 50)
        XCTAssertEqual(percent(after: .zoomIn, times: 20), 300)
        XCTAssertEqual(percent(after: .actualSize), 100)
        XCTAssertTrue(app.settings.siteViewOverrides.isEmpty, "100% leaves no entry behind")
    }
}
