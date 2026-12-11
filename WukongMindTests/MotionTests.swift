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
            // Tab overview, until M9.
            ("BrowserTabsOverview.swift", ".easeInOut(duration: duration(reduceMotion: reduceMotion))"),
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

    func testTermsGateLogoAssemblyPlaysOnlyOnFirstAppearanceWithoutReduceMotion() {
        XCTAssertTrue(LogoAssemblyPolicy.shouldAnimateOnTermsGate(isFirstAppearance: true, reduceMotion: false))
        XCTAssertFalse(LogoAssemblyPolicy.shouldAnimateOnTermsGate(isFirstAppearance: false, reduceMotion: false))
        XCTAssertFalse(LogoAssemblyPolicy.shouldAnimateOnTermsGate(isFirstAppearance: true, reduceMotion: true))
        XCTAssertFalse(LogoAssemblyPolicy.shouldAnimateOnTermsGate(isFirstAppearance: false, reduceMotion: true))
        XCTAssertFalse(LogoAssemblyPolicy.shouldAnimateOnTermsGate(isFirstAppearance: true, reduceMotion: false, animationsEnabled: false))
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
