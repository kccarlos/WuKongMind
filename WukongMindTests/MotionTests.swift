import SwiftUI
import XCTest
@testable import WukongMind

/// Spec §13 & WUKO-213: the timings and policies behind the motion polish (the views only apply them).
@MainActor
final class MotionTests: XCTestCase {
    func testResultCardsRise12PointsOrFadeOnly() {
        XCTAssertEqual(ResultCardMotion.offset(revealed: false, reduceMotion: false), 12)
        XCTAssertEqual(ResultCardMotion.offset(revealed: true, reduceMotion: false), 0)
        // Reduce Motion: fade only.
        XCTAssertEqual(ResultCardMotion.offset(revealed: false, reduceMotion: true), 0)
    }

    func testFourMotionTokensAndReduceMotionTakesTheirPlace() {
        XCTAssertEqual(DCMotion.press, .easeOut(duration: 0.08))
        XCTAssertEqual(DCMotion.quick, .easeOut(duration: 0.18))
        XCTAssertEqual(DCMotion.standard, .smooth(duration: 0.24))
        XCTAssertEqual(DCMotion.reduced, .easeOut(duration: 0.15))
        XCTAssertEqual(DCMotion.respecting(true, DCMotion.quick), DCMotion.reduced)
        XCTAssertEqual(DCMotion.respecting(false, DCMotion.quick), DCMotion.quick)
    }

    /// The tap reaches the Agent before it returns: nothing waits on an animation.
    /// Edge cases: a double tap sends once because `BrowserAgentSession.send` ignores a second turn while
    /// one runs; a "…" suggestion only fills the box, so tapping it twice is harmless.
    func testATappedSuggestionRunsAtOnce() {
        var ran: [RowSuggestion] = []
        let suggestion = RowSuggestion.next("Summarize the ferry thread")
        SuggestionRowView(suggestions: [suggestion]) { ran.append($0) }.tap(suggestion)
        XCTAssertEqual(ran, [suggestion])
    }

    /// Motion lives in `DesignSystem.swift`: elsewhere no bare curve and no token that ignores
    /// Reduce Motion. A scale or move written first in `.transition(` fails too.
    ///
    /// Edge cases. Hits: a curve in a ternary, in `Transaction(animation:)` or on its own line of a
    /// multi-line call; `withAnimation {}` and `.default`; a token not passed straight to
    /// `withDCAnimation` or `DCMotion.respecting` (`nil : DCMotion.x` passes). Not hits: comments,
    /// `.progressViewStyle(.linear)`, `TimelineView(.animation`, the bar morph's `.spring(target:)`.
    /// Not seen: a scale or move later in a transition (`.opacity.combined(with: .move`, `.asymmetric`).
    /// An allowlist entry that matches nothing fails, as does reading no sources.
    func testNoBareAnimationOutsideDesignSystem() throws {
        // (file, text on the offending line): why it may stay.
        let allowed: [(file: String, text: String)] = [
            // Bar morph: driven by the finger, with its own tested metrics and Reduce Motion cross-fade.
            ("ForumBrowser.swift", "BrowserBarMorphMetrics.reduceMotionCrossFadeDuration"),
            ("ForumBrowser.swift", ".spring("),
            // Logo assembly: the owner's own curves; Reduce Motion never plays it.
            ("BrandMark.swift", ".timingCurve("),
            ("BrandMark.swift", ".linear(duration: BrandLogoAssemblyTiming.assemblyDuration)"),
            // The microphone-on pulse is a continuous signal, not a transition; off with Reduce Motion.
            ("AskBox.swift", ".repeatForever("),
        ]
        let bare = [
            // Curves. `.spring(target:` and `case .spring` are the bar morph's transition kind.
            #"(?<!case )(?<!progressViewStyle\()\.(easeIn|easeOut|easeInOut|linear|spring|snappy|smooth|bouncy|timingCurve|interpolatingSpring|interactiveSpring)\b(?!\(target:)"#,
            #"\bwithAnimation\s*(\{|\(\s*(\.|completionCriteria|\)))|animation[(:]\s*(Animation)?\.default\b"#,
            // A token on its own ignores Reduce Motion.
            #"(?<!nil : )DCMotion\.(press|quick|standard)\b"#,
            #"\.transition\(\s*(AnyTransition)?\.(scale|move|slide|push|offset)"#,
        ].map { try! NSRegularExpression(pattern: $0) }
        let guarded = try NSRegularExpression(pattern: #"(DCMotion\.respecting\([^,()]+,|withDCAnimation\()\s*DCMotion\.\w+"#)

        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        var scanned = 0
        var used = Set<Int>()
        var offenders: [String] = []
        for folder in ["WukongMind", "WukongMindShare"] {
            let files = try XCTUnwrap(FileManager.default.enumerator(at: root.appendingPathComponent(folder), includingPropertiesForKeys: nil))
            for case let url as URL in files where url.pathExtension == "swift" && url.lastPathComponent != "DesignSystem.swift" {
                scanned += 1
                let lines = try String(contentsOf: url, encoding: .utf8).components(separatedBy: "\n")
                for (index, line) in lines.enumerated() {
                    var code = line.replacingOccurrences(of: #"(^|\s)//.*$"#, with: "", options: .regularExpression)
                    code = guarded.stringByReplacingMatches(in: code, range: NSRange(code.startIndex..., in: code), withTemplate: "guarded")
                    guard bare.contains(where: { $0.firstMatch(in: code, range: NSRange(code.startIndex..., in: code)) != nil }) else { continue }
                    if let entry = allowed.indices.first(where: { allowed[$0].file == url.lastPathComponent && code.contains(allowed[$0].text) }) {
                        used.insert(entry)
                    } else {
                        offenders.append("\(url.lastPathComponent):\(index + 1): \(line.trimmingCharacters(in: .whitespaces))")
                    }
                }
            }
        }

        XCTAssertGreaterThan(scanned, 50, "the sources were not read")
        XCTAssertEqual(offenders, [], "use a DCMotion token through withDCAnimation or DCMotion.respecting")
        let stale = allowed.indices.filter { !used.contains($0) }.map { allowed[$0] }
        XCTAssertTrue(stale.isEmpty, "delete the allowlist entries that match nothing: \(stale)")
    }

    /// The line's three motion rules, which the render-count test cannot see: a new page is a new view (so the line
    /// never animates backwards), growth is a move (`standard`), the fade is a fade (`quick`).
    func testTheLoadingLineKeepsItsMotionRules() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let source = try String(contentsOf: root.appendingPathComponent("WukongMind/ContentView.swift"), encoding: .utf8)
        let start = try XCTUnwrap(source.range(of: "struct LoadingLine: View"))
        let line = String(source[start.lowerBound...].prefix(1_200))
        XCTAssertTrue(line.contains(".id(model.page)"), "a new page must be a new view")
        XCTAssertTrue(line.contains("DCMotion.standard, value: model.progress"), "growth is a move")
        XCTAssertTrue(line.contains("DCMotion.respecting(reduceMotion, DCMotion.quick), value: isLoading"), "the fade is quick")
    }

    /// The row that says the model is thinking: only while a run waits on the model.
    func testTheWaitingRowShowsOnlyBetweenToolCalls() {
        func text(
            _ rows: [BrowserAgentToolCallRow], state: BrowserAgentRunState = .running(step: 1, maxSteps: 9),
            asking: Bool = false
        ) -> String? {
            AgentWaitingRow.text(run: run(rows, state: state), confirmationWaiting: asking, retry: nil)
        }
        let thinking = "Thinking about the next step…"
        XCTAssertEqual(text([]), thinking, "before the first tool")
        XCTAssertEqual(text([row(running: false)]), thinking, "between two tools")
        XCTAssertNil(text([row(running: false), row(running: true)]), "a tool row is turning already")
        XCTAssertNil(text([], asking: true), "a confirmation waits on the person")
        XCTAssertNil(text([], state: .completed(steps: 1, duration: 2)))
        XCTAssertEqual(AgentWaitingRow.delay, .milliseconds(300))
    }

    /// A spinner waits 300 ms before it appears, and once there stays 500 ms.
    func testTheDelayedSpinnerWaitsThenStays() {
        func wait(_ isLoading: Bool, shownFor: Int?, delay: Duration = DelayedProgressRule.delay) -> Duration? {
            DelayedProgressRule.wait(isLoading: isLoading, shownFor: shownFor.map { .milliseconds($0) }, delay: delay)
        }
        XCTAssertEqual(wait(true, shownFor: nil), .milliseconds(300), "a load that ends sooner shows nothing")
        XCTAssertEqual(wait(true, shownFor: nil, delay: SyncStatusRow.delay), .milliseconds(400), "a sync waits 400 ms")
        XCTAssertNil(wait(true, shownFor: 100), "loading again while it shows: it stays")
        XCTAssertNil(wait(false, shownFor: nil), "nothing was shown")
        XCTAssertEqual(wait(false, shownFor: 50), .milliseconds(450), "held for the rest of the 500 ms")
        XCTAssertEqual(wait(false, shownFor: 2000), .zero, "long enough: it goes at once")
    }

    /// A card rises when it arrives on an open thread, never when the drawer opens, the person
    /// scrolls back, or the same card is built again after the run ends.
    func testOnlyACardThatArrivesOnAnOpenThreadRisesOnce() {
        let session = NSObject()
        let before = row(running: false), running = row(running: true), asked = UUID()
        var live = run([before, running], state: .running(step: 2, maxSteps: 9))
        let old = run([row(running: false)], state: .failed(message: "Boom"))
        let cards = CardArrivals()
        cards.observe(session, latest: live, pending: [asked])
        XCTAssertFalse(cards.isNew(run: old.id, card: old.id), "an earlier turn")
        XCTAssertFalse(cards.isNew(run: live.id, card: before.id), "there when the thread opened")
        XCTAssertFalse(cards.isNew(run: live.id, card: asked), "asked before the thread opened")

        XCTAssertTrue(cards.isNew(run: live.id, card: running.id), "its card arrives when the tool ends")
        cards.didShow(run: live.id, card: running.id)
        live.finish(as: .failed(message: "Boom"))
        cards.observe(session, latest: live, pending: [])
        XCTAssertFalse(cards.isNew(run: live.id, card: running.id), "built again after the run")
        XCTAssertTrue(cards.isNew(run: live.id, card: live.id), "the error card arrives with the failure")

        let reopened = CardArrivals()
        reopened.observe(session, latest: live, pending: [])
        XCTAssertFalse(reopened.isNew(run: live.id, card: live.id))

        // Another tab's conversation in the same view: what it already shows stays still.
        let other = run([before], state: .running(step: 1, maxSteps: 9))
        cards.observe(NSObject(), latest: other, pending: [])
        XCTAssertFalse(cards.isNew(run: other.id, card: before.id))
    }

    private func row(running: Bool) -> BrowserAgentToolCallRow {
        BrowserAgentToolCallRow(
            id: UUID(), callID: "c", runID: UUID(), stepNumber: 1, toolName: "read_page", argumentSummary: "",
            argumentsJSON: "{}", resultSummary: "", resultText: "", duration: nil, isRunning: running,
            isError: false, wasTruncated: false, totalCharacterCount: 0
        )
    }

    private func run(_ rows: [BrowserAgentToolCallRow], state: BrowserAgentRunState) -> BrowserAgentRun {
        BrowserAgentRun(
            id: UUID(), prompt: "p", toolCalls: rows, assistantText: "", state: state,
            tokenUsage: .zero, startedAt: Date(timeIntervalSince1970: 0)
        )
    }

    func testTermsGateLogoAssemblyPlaysOnlyOnFirstAppearanceWithoutReduceMotion() {
        XCTAssertTrue(LogoAssemblyPolicy.shouldAnimateOnTermsGate(isFirstAppearance: true, reduceMotion: false))
        XCTAssertFalse(LogoAssemblyPolicy.shouldAnimateOnTermsGate(isFirstAppearance: false, reduceMotion: false))
        XCTAssertFalse(LogoAssemblyPolicy.shouldAnimateOnTermsGate(isFirstAppearance: true, reduceMotion: true))
        XCTAssertFalse(LogoAssemblyPolicy.shouldAnimateOnTermsGate(isFirstAppearance: false, reduceMotion: true))
        XCTAssertFalse(LogoAssemblyPolicy.shouldAnimateOnTermsGate(isFirstAppearance: true, reduceMotion: false, animationsEnabled: false))
    }

    /// The cold-start logo plays once per process, even when the model or the root view is built again.
    func testTheColdStartLatchClaimsOncePerLaunch() {
        let latch = ColdStartLatch()
        XCTAssertFalse(latch.isClaimed)
        XCTAssertTrue(latch.claim())
        XCTAssertTrue(latch.isClaimed)
        XCTAssertFalse(latch.claim(), "a rebuilt model or view does not play it again")
    }

    /// Asking for the microphone shows Stop only; the halo is for an open microphone.
    func testTheDictationHaloBreathesOnlyWhileListening() {
        XCTAssertTrue(AssistantComposer.pulses(isListening: true, reduceMotion: false))
        XCTAssertFalse(AssistantComposer.pulses(isListening: false, reduceMotion: false), "waiting for permission")
        XCTAssertFalse(AssistantComposer.pulses(isListening: true, reduceMotion: true))
    }

    func testLaunchLogoOverlayPolicyRespectsSettingColdStartTermsAndAccessibility() {
        XCTAssertTrue(LogoAssemblyPolicy.shouldShowLaunchOverlay(
            settingEnabled: true,
            isColdStart: true,
            needsTermsAcceptance: false,
            reduceMotion: false,
            voiceOverRunning: false
        ))
        // Switch off → no overlay.
        XCTAssertFalse(LogoAssemblyPolicy.shouldShowLaunchOverlay(
            settingEnabled: false,
            isColdStart: true,
            needsTermsAcceptance: false,
            reduceMotion: false,
            voiceOverRunning: false
        ))
        // Warm foreground return → no overlay.
        XCTAssertFalse(LogoAssemblyPolicy.shouldShowLaunchOverlay(
            settingEnabled: true,
            isColdStart: false,
            needsTermsAcceptance: false,
            reduceMotion: false,
            voiceOverRunning: false
        ))
        // First run (Terms gate showing) → no overlay.
        XCTAssertFalse(LogoAssemblyPolicy.shouldShowLaunchOverlay(
            settingEnabled: true,
            isColdStart: true,
            needsTermsAcceptance: true,
            reduceMotion: false,
            voiceOverRunning: false
        ))
        // Reduce Motion → no overlay regardless of switch.
        XCTAssertFalse(LogoAssemblyPolicy.shouldShowLaunchOverlay(
            settingEnabled: true,
            isColdStart: true,
            needsTermsAcceptance: false,
            reduceMotion: true,
            voiceOverRunning: false
        ))
        // VoiceOver → no overlay.
        XCTAssertFalse(LogoAssemblyPolicy.shouldShowLaunchOverlay(
            settingEnabled: true,
            isColdStart: true,
            needsTermsAcceptance: false,
            reduceMotion: false,
            voiceOverRunning: true
        ))
    }

    func testBrandLogoAssemblyTimingAndHalfRingsShapeProgress() {
        XCTAssertLessThanOrEqual(BrandLogoAssemblyTiming.assemblyDuration, 0.8)
        XCTAssertLessThanOrEqual(BrandLogoAssemblyTiming.totalOverlayDuration, 0.8)
        XCTAssertLessThan(BrandLogoAssemblyTiming.halvesDuration, BrandLogoAssemblyTiming.assemblyDuration)

        // Rings draw from centre outward (inner > middle > outer at mid-assembly).
        let mid: CGFloat = 0.50
        let inner = BrandLogoAssemblyTiming.ringProgress(index: 0, progress: mid)
        let middle = BrandLogoAssemblyTiming.ringProgress(index: 1, progress: mid)
        let outer = BrandLogoAssemblyTiming.ringProgress(index: 2, progress: mid)
        XCTAssertGreaterThan(inner, middle)
        XCTAssertGreaterThan(middle, outer)

        // At progress 0 no ring paths are drawn; at progress 1 all rings are full.
        let rect = CGRect(x: 0, y: 0, width: 120, height: 120)
        XCTAssertTrue(BrandHalfRingsShape(isLeft: false, progress: 0).path(in: rect).isEmpty)
        XCTAssertTrue(BrandHalfRingsShape(isLeft: true, progress: 0).path(in: rect).isEmpty)
        XCTAssertFalse(BrandHalfRingsShape(isLeft: false, progress: 1).path(in: rect).isEmpty)
        XCTAssertFalse(BrandHalfRingsShape(isLeft: true, progress: 1).path(in: rect).isEmpty)
    }

    func testShowWukongDefaultsOnPersistsAndSyncs() throws {
        XCTAssertTrue(try JSONDecoder().decode(AppSettings.self, from: Data("{}".utf8)).showsWukong)
        var off = AppSettings()
        off.showsWukong = false
        XCTAssertFalse(try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(off)).showsWukong)
        let units = try SyncSchema.settingsUnits(off)
        XCTAssertEqual(units["showsWukong"], .bool(false))
        XCTAssertFalse(try SyncSchema.applying(settingsUnits: units, to: AppSettings()).showsWukong)
    }

    func testLaunchLogoAnimationSettingDefaultsOnPersistsAndSyncs() throws {
        XCTAssertTrue(AppSettings().launchLogoAnimationEnabled)
        let bare = try JSONDecoder().decode(AppSettings.self, from: Data("{}".utf8))
        XCTAssertTrue(bare.launchLogoAnimationEnabled)

        var off = AppSettings()
        off.launchLogoAnimationEnabled = false
        let roundTrip = try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(off))
        XCTAssertFalse(roundTrip.launchLogoAnimationEnabled)

        let units = try SyncSchema.settingsUnits(off)
        XCTAssertEqual(units["launchLogoAnimationEnabled"], .bool(false))
        let merged = try SyncSchema.applying(settingsUnits: units, to: AppSettings())
        XCTAssertFalse(merged.launchLogoAnimationEnabled)
    }
}
