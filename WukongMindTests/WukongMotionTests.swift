import UIKit
import XCTest
@testable import WukongMind

/// The panel's one Wukong: what he should do, how he gets there, and where he shows. No test waits: each moves its own clock.
final class WukongMotionTests: XCTestCase {
    private struct Dice: RandomNumberGenerator {
        var state: UInt64
        mutating func next() -> UInt64 {
            state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            return state ^ (state >> 29)
        }
    }

    private func catalog() throws -> WukongCatalog { try XCTUnwrap(WukongCatalog.bundled) }

    // MARK: State

    func testTheMostImportantThingWins() {
        // Each line adds something that matters more than everything before it.
        var scene = WukongScene()
        XCTAssertEqual(scene.state, .none)
        scene.ending = .ended
        XCTAssertEqual(scene.state, .rest, "a failure is told in words, not acted out")
        scene.ending = .done
        XCTAssertEqual(scene.state, .cheer)
        scene.voice = .quiet
        XCTAssertEqual(scene.state, .rest)
        scene.voice = .listening
        XCTAssertEqual(scene.state, .hear)
        scene.voice = .thinking
        XCTAssertEqual(scene.state, .think)
        for (work, state) in [(WukongScene.Work.thinking, WukongState.think), (.reading, .search), (.acting, .run), (.paused, .rest)] {
            scene.work = work
            XCTAssertEqual(scene.state, state)
        }
        scene.needsYou = true
        XCTAssertEqual(scene.state, .ask)
        scene.voice = .hearingYou
        XCTAssertEqual(scene.state, .hear)
        scene.voice = .speaking
        XCTAssertEqual(scene.state, .say)
    }

    func testTheRunDecidesTheScene() {
        func row(_ tool: String, _ arguments: String = "{}") -> BrowserAgentToolCallRow {
            BrowserAgentToolCallRow(callID: "c", runID: UUID(), stepNumber: 1, toolName: tool, argumentSummary: "", argumentsJSON: arguments)
        }
        func state(_ run: BrowserAgentRunState, _ tool: BrowserAgentToolCallRow? = nil, needsYou: Bool = false, isPaused: Bool = false) -> WukongState {
            WukongScene(runState: run, runningTool: tool, needsYou: needsYou, isPaused: isPaused).state
        }
        let running = BrowserAgentRunState.running(step: 2, maxSteps: 10)
        XCTAssertEqual(state(.idle), .none)
        XCTAssertEqual(state(running), .think, "between two tools the model thinks")
        XCTAssertEqual(state(running, row("read_page")), .search)
        XCTAssertEqual(state(running, row("tabs", #"{"action":"read"}"#)), .search)
        XCTAssertEqual(state(running, row("tabs", #"{"action":"open"}"#)), .run)
        XCTAssertEqual(state(running, row("run_js")), .run)
        XCTAssertEqual(state(running, row("run_js"), needsYou: true, isPaused: true), .ask)
        XCTAssertEqual(state(running, row("run_js"), isPaused: true), .rest, "a deletion question is not acted out")
        XCTAssertEqual(state(.completed(steps: 3, duration: 9)), .cheer)
        XCTAssertEqual(state(.failed(message: "Boom")), .rest)
        XCTAssertEqual(state(.stepLimitReached(limit: 15)), .rest)
        XCTAssertEqual(state(.stopped(step: 1)), .rest)
    }

    func testWorkPosesHoldAndTheEndLastsAWhile() {
        var director = WukongDirector()
        var restored = WukongDirector()
        XCTAssertEqual(restored.wish(for: WukongScene(ending: .done), at: 0).state, .none, "a restored conversation is not news")

        XCTAssertEqual(director.wish(for: WukongScene(work: .reading), at: 10).state, .search)
        let held = director.wish(for: WukongScene(work: .acting), at: 10.3)
        XCTAssertEqual(held.state, .search, "a pose flickered")
        XCTAssertEqual(held.until ?? 0, 11.2, accuracy: 0.001)
        XCTAssertEqual(director.wish(for: WukongScene(needsYou: true, work: .acting), at: 10.4).state, .ask, "a question waits for no pose")
        XCTAssertEqual(director.wish(for: WukongScene(work: .acting), at: 10.5).state, .run)

        let done = director.wish(for: WukongScene(ending: .done), at: 20)
        XCTAssertEqual(done.state, .cheer)
        XCTAssertEqual(done.until ?? 0, 24.8, accuracy: 0.001)
        XCTAssertEqual(director.wish(for: WukongScene(ending: .done), at: 24.7).state, .cheer)
        XCTAssertEqual(director.wish(for: WukongScene(ending: .done), at: 24.8).state, .none)
        XCTAssertEqual(director.wish(for: WukongScene(ending: .done), at: 25).state, .none)
    }

    // MARK: Player

    /// Where a clip starts and ends: a loop at one of its moments, or out of sight (nil).
    private struct Pose: Equatable { let state: WukongState; let moment: Int }

    /// Moves to `time` through every event before it and checks that each clip starts where the last one ended.
    private func run(_ player: inout WukongPlayer, from now: inout TimeInterval, to time: TimeInterval, _ catalog: WukongCatalog) {
        let old = player.segment
        player.step(at: now)
        check(old, player.segment, catalog)
        while true {
            let before = player.segment
            let event = player.nextEvent.map { max($0, now) }
            let next = min(event ?? time, time)
            now = next
            player.step(at: now)
            check(before, player.segment, catalog)
            if next >= time, player.nextEvent.map({ $0 > time }) ?? true { return }
        }
    }

    private func check(_ old: WukongPlayer.Segment?, _ new: WukongPlayer.Segment?, _ catalog: WukongCatalog) {
        guard old != new else { return }
        if let old, let new, old.clip == new.clip, old.row == new.row, new.firstFrame > 0 { return }
        var end: Pose?
        if let old {
            switch old.clip {
            case .loop(let state):
                let exits = catalog.info(old.clip)?.exits ?? 1
                let turns = ((new?.start ?? 0) - old.start) / old.duration * Double(exits)
                XCTAssertEqual(turns, turns.rounded(), accuracy: 0.02, "\(old.clip) was left between two moments")
                end = Pose(state: state, moment: Int(turns.rounded()) % exits)
            case .join(_, let to): end = Pose(state: to, moment: 0)
            case .rise, .cheer, .tumble: end = Pose(state: .rest, moment: 0)
            case .duck: end = nil
            case .hello: return XCTFail("the wave is not part of this")
            }
        }
        switch new?.clip {
        case .loop(let state): XCTAssertEqual(end, Pose(state: state, moment: 0))
        case .join(let from, _): XCTAssertEqual(end, Pose(state: from, moment: new?.row ?? -1))
        case .cheer: XCTAssertEqual(end, Pose(state: .cheer, moment: 0))
        case .duck: XCTAssertEqual(end?.state, .rest)
        case .rise, nil: XCTAssertNil(end)
        case .hello, .tumble: XCTFail("only the stage starts these")
        }
        if let old, let new { XCTAssertEqual(new.start, old.isLoop ? new.start : old.end, accuracy: 0.001) }
    }

    func testThousandsOfRandomWishesNeverCutNorGetStuck() throws {
        let catalog = try catalog()
        var dice = Dice(state: 42)
        var player = WukongPlayer(catalog: catalog)
        var now: TimeInterval = 100
        for round in 0..<6_000 {
            let wish = WukongState.allCases.randomElement(using: &dice)!
            player.ask(wish, at: now)
            run(&player, from: &now, to: now + Double.random(in: 0...1.5, using: &dice), catalog)
            guard round % 20 == 19 else { continue }
            // Left alone, he ends at the newest wish. The longest way is a whole jump, then two joins.
            run(&player, from: &now, to: now + 6, catalog)
            let place: WukongState = if case .loop(let state) = player.segment?.clip { state } else { .none }
            XCTAssertEqual(place, wish == .cheer ? .rest : wish, "stuck in round \(round)")
            XCTAssertNil(player.nextEvent)
        }
    }

    func testAskIsInPlaceWithinASecondFromAnywhere() throws {
        let catalog = try catalog()
        for first in WukongState.allCases {
            for second in WukongState.allCases {
                for step in 0..<70 {
                    var player = WukongPlayer(catalog: catalog)
                    var now: TimeInterval = 0
                    player.ask(first, at: now)
                    run(&player, from: &now, to: 4, catalog)
                    player.ask(second, at: now)
                    run(&player, from: &now, to: 4 + Double(step) * 0.05, catalog)
                    player.ask(.ask, at: now)
                    run(&player, from: &now, to: now + 1, catalog)
                    XCTAssertEqual(player.segment?.clip, .loop(.ask), "\(first) to \(second), asked after \(Double(step) * 0.05) s")
                }
            }
        }
    }

    func testHeIsOutOfTheWayWithinASecondFromAnywhere() throws {
        let catalog = try catalog()
        for first in WukongState.allCases {
            for second in WukongState.allCases {
                for step in 0..<70 {
                    var player = WukongPlayer(catalog: catalog)
                    var now: TimeInterval = 0
                    player.ask(first, at: now)
                    run(&player, from: &now, to: 4, catalog)
                    player.ask(second, at: now)
                    run(&player, from: &now, to: 4 + Double(step) * 0.05, catalog)
                    player.ask(.none, inHurry: true, at: now)
                    run(&player, from: &now, to: now + 1, catalog)
                    XCTAssertNil(player.segment, "\(first) to \(second), sent away after \(Double(step) * 0.05) s")
                }
            }
        }
    }

    func testQuickChangesSkipToTheLastOne() throws {
        let catalog = try catalog()
        var player = WukongPlayer(catalog: catalog)
        var now: TimeInterval = 0
        player.ask(.think, at: now)
        run(&player, from: &now, to: 3, catalog)
        var played: [String] = []
        for wish in [WukongState.search, .run, .think, .run, .search] {
            player.ask(wish, at: now)
            run(&player, from: &now, to: now + 0.01, catalog)
        }
        while let event = player.nextEvent {
            now = event
            player.step(at: now)
            if let name = player.segment?.clip.name { played.append(name) }
        }
        XCTAssertEqual(played, ["think-search", "search"])
    }

    // MARK: Stage

    @MainActor
    private final class Theatre {
        var time: TimeInterval = 1_000
        private(set) lazy var stage = WukongStage(clock: { [unowned self] in time }, wakesItself: false)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 400, height: 800))
        var conditions = WukongStage.Conditions()

        func add(_ spot: WukongStage.Spot, _ frame: CGRect) -> WukongSpriteView {
            let view = WukongSpriteView(spot: spot, stage: stage)
            view.frame = frame
            window.addSubview(view)
            return view
        }

        func set(_ change: (inout WukongStage.Conditions) -> Void) {
            change(&conditions)
            stage.update(conditions)
        }

        func wait(_ seconds: TimeInterval) {
            let end = time + seconds
            while let wake = stage.nextWake, time + max(0, wake - stage.now) <= end {
                time += max(0, wake - stage.now)
                stage.advance()
            }
            time = end
            stage.advance()
        }
    }

    @MainActor
    func testOneWukongFromTheEmptyPanelToDone() {
        let theatre = Theatre()
        let stage = theatre.stage
        let middle = theatre.add(.middle, CGRect(x: 136, y: 200, width: 128, height: 128))
        _ = theatre.add(.flight, theatre.window.bounds)
        _ = theatre.add(.composer, CGRect(x: 14, y: 600, width: 72, height: 66))
        XCTAssertEqual(stage.picture?.clip, .hello)
        XCTAssertEqual(stage.picture?.spot, .middle)
        theatre.wait(10)
        XCTAssertEqual(stage.picture?.clip, .hello, "after one wave he stands")
        XCTAssertNil(stage.nextWake)
        XCTAssertFalse(stage.isStanding)

        // SwiftUI may take the empty panel away before the run is seen.
        middle.removeFromSuperview()
        theatre.set { $0.scene.work = .thinking }
        XCTAssertEqual(stage.picture?.clip, .tumble)
        XCTAssertEqual(stage.picture?.spot, .flight)
        XCTAssertTrue(stage.isStanding)
        XCTAssertTrue(stage.isPerforming)
        theatre.wait(3)
        XCTAssertEqual(stage.picture?.clip, .loop(.think))
        XCTAssertEqual(stage.picture?.spot, .composer)

        theatre.set { $0.scene = WukongScene(ending: .done) }
        XCTAssertTrue(stage.isStanding, "the suggestions leave him room at once")
        theatre.wait(1.3)
        XCTAssertEqual(stage.picture?.clip, .cheer)
        theatre.wait(3)
        XCTAssertEqual(stage.picture?.clip, .loop(.rest))
        theatre.wait(2)
        XCTAssertNil(stage.picture)
        XCTAssertFalse(stage.isStanding, "the suggestions get their place back")
        XCTAssertNil(stage.nextWake)
    }

    @MainActor
    func testReduceMotionShowsOneStillPerState() {
        let theatre = Theatre()
        let stage = theatre.stage
        _ = theatre.add(.composer, CGRect(x: 14, y: 600, width: 72, height: 66))
        theatre.set { $0.reduceMotion = true }
        XCTAssertNil(stage.picture)
        for (scene, state) in [
            (WukongScene(work: .thinking), WukongState.think), (WukongScene(needsYou: true, work: .acting), .ask),
            (WukongScene(work: .acting), .run), (WukongScene(ending: .done), .rest)
        ] {
            theatre.set { $0.scene = scene }
            XCTAssertEqual(stage.picture, WukongStage.Picture(spot: .composer, clip: .loop(state), row: 0, segment: nil, frame: 0))
            XCTAssertFalse(stage.isPerforming)
        }
        theatre.wait(5)
        XCTAssertNil(stage.picture)
    }

    @MainActor
    func testHeStandsStillWhileCoveredAndGoesOnAfterwards() {
        let theatre = Theatre()
        let stage = theatre.stage
        _ = theatre.add(.composer, CGRect(x: 14, y: 600, width: 72, height: 66))
        theatre.set { $0.scene.work = .acting }
        theatre.wait(3.13)
        let pauses: [((Bool) -> Void)] = [
            { covered in theatre.set { $0.covered = covered } },
            { hidden in stage.setInBackground(hidden) }
        ]
        for pause in pauses {
            let moving = stage.picture
            XCTAssertNotNil(moving?.segment)
            pause(true)
            let still = stage.picture
            XCTAssertNil(still?.segment)
            XCTAssertNil(stage.nextWake)
            XCTAssertFalse(stage.isPerforming)
            theatre.wait(60.2)
            XCTAssertEqual(stage.picture, still)
            pause(false)
            XCTAssertEqual(stage.picture?.segment, moving?.segment)
            XCTAssertEqual(stage.picture?.frame, still?.frame)
        }
    }

    @MainActor
    func testInAQuietMomentHeHoldsHisPoseUntilSomethingHappens() {
        let theatre = Theatre()
        let stage = theatre.stage
        _ = theatre.add(.composer, CGRect(x: 14, y: 600, width: 72, height: 66))
        theatre.set { $0.scene.voice = .listening }
        theatre.wait(3)
        theatre.set {
            $0.scene.voice = .quiet
            $0.holdsStill = true
        }
        XCTAssertNotNil(stage.nextWake, "he lowers his hand first")
        theatre.wait(3)
        XCTAssertEqual(stage.picture?.clip, .loop(.rest))
        XCTAssertNil(stage.picture?.segment, "no clip runs")
        XCTAssertNil(stage.nextWake)
        theatre.wait(60)
        theatre.set {
            $0.scene.voice = .speaking
            $0.holdsStill = false
        }
        XCTAssertEqual(stage.picture?.clip, .join(.rest, .say), "he goes on from the pose he held")
        theatre.wait(1)
        XCTAssertEqual(stage.picture?.clip, .loop(.say))
    }

    /// A turned iPad swaps the bar he stands on: the new place shows him, the old one doesn't, and he goes on.
    @MainActor
    func testANewPlaceTakesHimOverWithoutASecondOne() throws {
        let theatre = Theatre()
        let old = theatre.add(.composer, CGRect(x: 100, y: 600, width: 72, height: 70))
        theatre.set { $0.scene.voice = .listening }
        theatre.wait(3)
        let clip = theatre.stage.picture?.clip
        let info = try XCTUnwrap(catalog().info(.loop(.hear)))
        let image = try XCTUnwrap(UIGraphicsImageRenderer(size: CGSize(width: 1, height: 1)).image { _ in }.cgImage)
        old.show(image, info: info, picture: try XCTUnwrap(theatre.stage.picture), elapsed: 0, path: nil)
        XCTAssertNotNil(old.layer.sublayers?.first?.contents)
        _ = theatre.add(.composer, CGRect(x: 100, y: 300, width: 72, height: 56))
        XCTAssertNil(old.layer.sublayers?.first?.contents, "two of him")
        old.removeFromSuperview()
        XCTAssertTrue(theatre.stage.isStanding)
        XCTAssertEqual(theatre.stage.picture?.clip, clip)
    }

    @MainActor
    func testHeStandsNowhereWithoutAPlace() {
        for reduceMotion in [true, false] {
            let motion = reduceMotion ? "reduced motion" : "normal motion"
            let theatre = Theatre()
            let stage = theatre.stage
            let place = CGRect(x: 100, y: 600, width: 72, height: 70)
            let view = theatre.add(.composer, place)
            theatre.set {
                $0.reduceMotion = reduceMotion
                $0.scene.voice = .listening
            }
            XCTAssertTrue(stage.isStanding, motion)
            view.removeFromSuperview()
            XCTAssertFalse(stage.isStanding, motion)
            XCTAssertNil(stage.picture, motion)
            theatre.set { $0.scene.voice = .speaking }
            XCTAssertFalse(stage.isStanding, "news without a place, \(motion)")
            _ = theatre.add(.composer, place)
            XCTAssertTrue(stage.isStanding, "he is back with a new place, \(motion)")
        }
    }

    @MainActor
    func testHisFeetStayWhereTheyAreInEveryPose() throws {
        let theatre = Theatre()
        let view = theatre.add(.composer, CGRect(x: 100, y: 600, width: 72, height: 70))
        let image = try XCTUnwrap(UIGraphicsImageRenderer(size: CGSize(width: 1, height: 1)).image { _ in }.cgImage)
        view.layoutIfNeeded()
        for (name, info) in try catalog().loops where name != "hello" && name != "tumble" {
            let picture = WukongStage.Picture(spot: .composer, clip: .loop(.rest), row: 0, segment: nil, frame: 0)
            view.show(image, info: info, picture: picture, elapsed: 0, path: nil)
            let sprite = try XCTUnwrap(view.layer.sublayers?.first)
            XCTAssertEqual(sprite.position, CGPoint(x: 36, y: 70), name)
            XCTAssertEqual(sprite.anchorPoint.x * sprite.bounds.width, -info.rect[0] * 70, accuracy: 0.01, name)
            XCTAssertEqual(sprite.anchorPoint.y * sprite.bounds.height, -info.rect[1] * 70, accuracy: 0.01, name)
        }
    }

    @MainActor
    func testTheKeyboardSendsHimAwayUntilItIsDown() {
        let theatre = Theatre()
        let stage = theatre.stage
        _ = theatre.add(.composer, CGRect(x: 14, y: 600, width: 72, height: 66))
        theatre.set { $0.scene.work = .acting }
        theatre.wait(3)
        theatre.set { $0.keyboardUp = true }
        XCTAssertNil(stage.picture)
        XCTAssertFalse(stage.isStanding)
        theatre.wait(3)
        XCTAssertNil(stage.picture)
        theatre.set { $0.keyboardUp = false }
        XCTAssertEqual(stage.picture?.clip, .rise)
        theatre.wait(3)
        XCTAssertEqual(stage.picture?.clip, .loop(.run))
    }

    // MARK: Drawings

    /// Every clip is there and opens, and each join starts and ends in the pose of the loops it connects.
    func testEveryJoinMeetsTheLoopsItConnects() throws {
        let catalog = try catalog()
        XCTAssertEqual(catalog.loops.count, 12)
        XCTAssertEqual(catalog.joins.count, 46)

        var sheets: [String: CGImage] = [:]
        func pose(_ clip: String, _ info: WukongClipInfo, frame: Int, sheet: String) throws -> [UInt8] {
            if sheets[sheet] == nil {
                let url = try XCTUnwrap(Bundle.main.url(forResource: sheet, withExtension: "webp", subdirectory: WukongCatalog.folder), sheet)
                sheets[sheet] = try XCTUnwrap(UIImage(contentsOfFile: url.path)?.cgImage, sheet)
            }
            let image = try XCTUnwrap(sheets[sheet])
            let cell = WukongSpriteView.cell(frame, info: info)
            let part = try XCTUnwrap(image.cropping(to: CGRect(
                x: cell.minX * Double(image.width), y: cell.minY * Double(image.height),
                width: cell.width * Double(image.width), height: cell.height * Double(image.height)
            ).integral))
            // The same 96-pixel stage for every clip, with his feet on one point.
            var pixels = [UInt8](repeating: 0, count: 96 * 96 * 4)
            try pixels.withUnsafeMutableBytes { buffer in
                let context = try XCTUnwrap(CGContext(
                    data: buffer.baseAddress, width: 96, height: 96, bitsPerComponent: 8, bytesPerRow: 96 * 4,
                    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
                ))
                context.interpolationQuality = .high
                let (x, y, width, height) = (info.rect[0], info.rect[1], info.rect[2], info.rect[3])
                context.draw(part, in: CGRect(x: 48 + x * 96, y: 8 - (y + height) * 96, width: width * 96, height: height * 96))
            }
            return pixels
        }
        func difference(_ a: [UInt8], _ b: [UInt8]) -> Double {
            Double(zip(a, b).reduce(0) { $0 + abs(Int($1.0) - Int($1.1)) }) / Double(a.count)
        }

        for (name, info) in catalog.loops {
            XCTAssertTrue(try pose(name, info, frame: 0, sheet: name).contains { $0 != 0 } || name == "rise", "\(name) is empty")
        }
        for (name, info) in catalog.joins {
            let ends = name.split(separator: "-").map(String.init)
            let from = try XCTUnwrap(catalog.loops[ends[0]]), to = try XCTUnwrap(catalog.loops[ends[1]])
            let exits = try XCTUnwrap(from.exits)
            let goal = try pose(ends[1], to, frame: 0, sheet: ends[1])
            // A join's last frame is the one before the loop's first: at most one frame's step away, which is large for `run`.
            let step = difference(try pose(ends[1], to, frame: to.frames - 1, sheet: ends[1]), goal)
            for row in 0..<exits {
                let sheet = "\(name).\(row)"
                let start = try pose(ends[0], from, frame: row * from.frames / exits, sheet: ends[0])
                let first = difference(start, try pose(name, info, frame: 0, sheet: sheet))
                let last = difference(goal, try pose(name, info, frame: info.frames - 1, sheet: sheet))
                XCTAssertLessThan(first, 6, "\(sheet) does not start in \(ends[0])")
                XCTAssertLessThan(last, max(6, step * 1.25), "\(sheet) does not end in \(ends[1])")
                sheets[sheet] = nil
            }
        }
    }
}
