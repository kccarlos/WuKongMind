import XCTest
@testable import WukongMind

/// Which fingers a pull listens to. The pull itself is in PullToRefreshUITests.
@MainActor
final class PagePullToRefreshTests: XCTestCase {
    private final class Event: UIEvent {
        var all: Set<UITouch> = []
        override var allTouches: Set<UITouch>? { all }
    }

    private final class Finger: UITouch {
        var now = UITouch.Phase.began
        override var phase: UITouch.Phase { now }
    }

    private var log: [String] = []
    private var recognizer: PagePullToRefresh.TouchRecognizer!

    override func setUp() async throws {
        log = []
        recognizer = .init(onDown: { [weak self] _ in self?.log.append("down") }, onUp: { [weak self] in self?.log.append("up") })
    }

    func testAFingerOutsideThePageDoesNotHoldThePull() {
        let outside = Finger(), finger = Finger(), event = Event()
        outside.now = .stationary
        event.all = [outside, finger]
        recognizer.touchesBegan([finger], with: event)
        XCTAssertEqual(log, ["down"])
        finger.now = .ended
        recognizer.touchesEnded([finger], with: event)
        XCTAssertEqual(log, ["down", "up"])
    }

    func testTheLastFingerOnThePageEndsThePullAndNoneIsLeftBehind() {
        let first = Finger(), second = Finger(), event = Event()
        event.all = [first, second]
        recognizer.touchesBegan([first], with: event)
        recognizer.touchesBegan([second], with: event)
        first.now = .ended
        recognizer.touchesEnded([first], with: event)
        XCTAssertEqual(log, ["down"], "one finger is still on the page")
        second.now = .cancelled
        recognizer.touchesCancelled([second], with: event)
        XCTAssertEqual(log, ["down", "up"])

        recognizer.touchesBegan([Finger()], with: event)
        recognizer.reset()
        XCTAssertEqual(log, ["down", "up", "down", "up"], "a reset ends it too")
        recognizer.reset()
        XCTAssertEqual(log.count, 4)
        recognizer.touchesBegan([Finger()], with: event)
        XCTAssertEqual(log.last, "down", "the next finger is a first one again")
    }
}
