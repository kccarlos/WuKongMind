import XCTest
@testable import WukongMind

/// Settings › Voice › How the gestures work: where the finger is in the moving pictures.
final class VoiceGesturesTests: XCTestCase {
    func testEachPictureShowsItsGestureAndComesRound() {
        let period = VoiceGestureMoment.period
        for gesture in VoiceGesture.allCases {
            let start = VoiceGestureMoment(gesture, at: 0)
            XCTAssertEqual(start.travel, 0, "\(gesture)")
            XCTAssertEqual(start, VoiceGestureMoment(gesture, at: period), "\(gesture) does not come round")
            let end = VoiceGestureMoment(gesture, at: period * 0.7)
            let still = VoiceGestureMoment.still(gesture)
            if gesture == .tap {
                XCTAssertEqual(end.travel, 0, "A tap stays where it is")
                XCTAssertEqual(still.press, 1, accuracy: 0.001, "The still picture of a tap is pressed")
            } else {
                XCTAssertEqual(end.travel, 1, "\(gesture) does not reach the end")
                XCTAssertGreaterThan(still.travel, 0.6, "The still picture of \(gesture) looks like a tap")
            }
        }
    }

    func testThePullPointsAwayFromTheEdgeTheBarIsOn() {
        XCTAssertNotEqual(VoiceGesture.pull.title(barOnTop: true), VoiceGesture.pull.title(barOnTop: false))
        XCTAssertEqual(SettingsPage.parse("gestures"), .gestures)
    }
}
