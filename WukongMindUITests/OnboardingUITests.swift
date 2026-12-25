import XCTest

/// The first run, once, as a person meets it (design-unified.md §5): Terms, pick a model (with its
/// in-app "Get a key" sheet), open a site, then the Agent's first run over the browser.
/// Step order, labels, what each step offers and what is shown after what are unit tested.
final class OnboardingUITests: DCUITestCase {
    private func assertStep(_ number: Int, in app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        let progress = any(app, "onboardingProgress")
        let prefix = "Step \(number) of 3"
        XCTAssertTrue(
            wait(timeout: 10) { progress.exists && progress.label.hasPrefix(prefix) },
            "Expected \(prefix)…, got “\(progress.exists ? progress.label : "nothing")”.",
            file: file,
            line: line
        )
    }

    func testFirstRunFromTermsToTheAgentsFirstRun() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-reset"])

        let termsGate = any(app, "termsGate")
        XCTAssertTrue(waitOrDump(termsGate, timeout: 20, in: app), "Terms of Use gate did not appear first on fresh launch.")
        XCTAssertTrue(any(app, "termsLink").exists, "Terms link is missing.")
        let continueButton = app.buttons["termsContinue"]
        XCTAssertTrue(continueButton.waitForExistence(timeout: 5))
        XCTAssertFalse(continueButton.isEnabled, "Continue should stay disabled before agreeing.")
        let agree = app.switches["termsAgree"].firstMatch
        XCTAssertTrue(waitForHittable(agree))
        agree.tap()
        // Seen once in a long run and not reproduced: if it happens again, keep what the screen held.
        if !wait(timeout: 5, until: { continueButton.isEnabled }) {
            attachTree(app)
            XCTFail("Continue did not enable after agreeing; the switch reads \(String(describing: agree.value)).")
        }
        continueButton.tap()
        XCTAssertTrue(waitForGone(termsGate, timeout: 10), "Terms gate did not dismiss.")

        XCTAssertTrue(any(app, "onboarding").waitForExistence(timeout: 20), "The walkthrough did not appear.")
        assertStep(1, in: app)

        // "Get a key" is an in-app Safari sheet over the walkthrough, which keeps its state.
        let anthropic = any(app, "onboardingProvider-anthropic")
        XCTAssertTrue(anthropic.waitForExistence(timeout: 5), "Anthropic is not offered first.")
        if !anthropic.isSelected { anthropic.tap() }
        let keyLink = app.buttons["getAPIKeyLink"]
        XCTAssertTrue(reveal(keyLink, in: app), "Get a key button is missing.")
        keyLink.tap()
        let safariBar = app.otherElements["TopBrowserBar"]
        XCTAssertTrue(waitOrDump(safariBar, timeout: 15, in: app), "In-app Safari sheet did not appear after tapping Get a key.")
        let close = safariBar.buttons["Close"].firstMatch
        let dismiss = close.exists ? close : app.buttons.matching(NSPredicate(format: "identifier IN %@", ["Done", "Close"])).firstMatch
        XCTAssertTrue(waitForHittable(dismiss), "In-app Safari dismiss button is missing.")
        dismiss.tap()
        XCTAssertTrue(waitForGone(safariBar, timeout: 10), "In-app Safari sheet did not dismiss.")
        assertStep(1, in: app)
        XCTAssertTrue(anthropic.isSelected, "Selected provider state was lost after closing Get a key.")

        // Later goes on without a key; Back returns.
        let later = app.buttons["onboardingSkipStep"]
        XCTAssertTrue(waitForHittable(later))
        later.tap()
        assertStep(2, in: app)
        let back = app.buttons["onboardingBack"]
        XCTAssertTrue(waitForHittable(back))
        back.tap()
        assertStep(1, in: app)
        XCTAssertTrue(waitForHittable(later))
        later.tap()
        assertStep(2, in: app)

        let field = app.textFields["onboardingSiteAddress"]
        XCTAssertTrue(waitForHittable(field))
        field.tap()
        field.typeText(server.baseURL + "\n")

        // Step 3 runs over the real browser; Skip ends in the "You're set" card and Done closes it.
        XCTAssertTrue(waitForGone(any(app, "onboarding"), timeout: 10), "The walkthrough did not close.")
        XCTAssertFalse(any(app, "termsGate").exists, "Terms gate must not appear a second time.")
        let panel = any(app, "onboardingTryPanel")
        XCTAssertTrue(waitOrDump(panel, timeout: 20, in: app), "Step 3 did not show.")
        assertStep(3, in: app)
        let skip = app.buttons["onboardingTrySkip"]
        XCTAssertTrue(waitForHittable(skip))
        skip.tap()
        let done = app.buttons["onboardingTryDone"]
        XCTAssertTrue(waitForHittable(done), "Skip did not show the You’re set card.")
        done.tap()
        XCTAssertTrue(waitForGone(panel, timeout: 5), "Done did not close the first run.")
    }
}
