import XCTest

/// Scripts over the running app: the review sheet and the code sheet over the drawer, and the way from This page to a
/// site's scripts in Settings. Saving, undoing, history, reloads, route changes, imports and labels are unit tests:
/// `ScriptStoreCoreTests`, `ScriptStoreWebTests`, `ScriptImportTests`, `ScriptRepairTests`, `ScriptsPageModelTests`, `GMAiTests`.
final class ScriptManagerUITests: DCUITestCase {
    /// Save scripts without asking is off, so the Agent's `script_save` waits in the review sheet; approved, the
    /// conversation shows the script's card and opens its code.
    func testAnApprovedAgentScriptShowsItsCardAndCode() throws {
        let app = launch(["-dc-browser-agent-demo", "saved-script", "-dc-drawer-detent", "large"])
        let approve = app.buttons["scriptImportAddTurnOn"].firstMatch
        XCTAssertTrue(waitOrDump(approve, timeout: 20, in: app), "Agent script_save did not open the review sheet.")
        XCTAssertFalse(any(app, "agentSavedNote").exists, "Saved before it was approved.")
        approve.tap()
        XCTAssertTrue(waitOrDump(any(app, "agentScriptCard"), timeout: 30, in: app), "No script card after approving.")
        XCTAssertTrue(waitOrDump(any(app, "agentSavedNote"), timeout: 10, in: app), "No saved note after approving.")

        app.buttons["agentScriptViewCode"].firstMatch.tap()
        let code = any(app, "scriptViewCodeText")
        XCTAssertTrue(waitOrDump(code, timeout: 8, in: app), "The code sheet did not open.")
        app.buttons["scriptViewCodeClose"].firstMatch.tap()
        XCTAssertTrue(waitForGone(code, timeout: 5), "The code sheet did not close.")
    }

    /// This page: a script's switch offers a reload, and Manage scripts opens this site's page with the full list behind it.
    func testThisPageTogglesAScriptAndManagesTheSitesScripts() throws {
        let app = launch(["-dc-browser-agent-demo", "empty", "-dc-scripts-sample", "manager", "-dc-drawer-detent", "large"])
        let seal = app.buttons["pageCapabilitiesSeal"].firstMatch
        XCTAssertTrue(waitForHittable(seal, timeout: 20), "This page seal did not appear.")
        seal.tap()
        let toggle = app.switches["pageScriptToggle-op-only"].firstMatch
        XCTAssertTrue(waitOrDump(toggle, timeout: 10, in: app), "This page does not list the script.")
        toggle.tap()
        XCTAssertTrue(app.buttons["pageScriptsReload"].firstMatch.waitForExistence(timeout: 5), "No Reload page after a switch changed.")

        app.buttons["pageScriptsManage"].firstMatch.tap()
        XCTAssertTrue(waitOrDump(any(app, "scriptSitePage"), timeout: 10, in: app), "Manage scripts did not open this site's page.")
        XCTAssertTrue(any(app, "scriptRow-op-only").waitForExistence(timeout: 5), "The site page does not list the script.")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(waitForGone(any(app, "scriptSitePage"), timeout: 10))
        XCTAssertTrue(waitOrDump(any(app, "scriptManager"), timeout: 10, in: app), "Back did not return to the full list.")
    }
}
