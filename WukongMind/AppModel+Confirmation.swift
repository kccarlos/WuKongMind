import Foundation
import WebKit

// What a send or a delete that waits for the person needs from the app: every page silent while the ticket is read out
// and answered, the voice session's ears and voice, and the hold back from outside the card.

extension AppModel {
    /// Static, as the first tab is made before the app is.
    static func makeConfirmationHouse(_ appBox: WeakBox<AppModel>) -> ConfirmationDesk.House {
        .init(
            hear: { [weak appBox] in appBox?.value?.voice.hear($0) ?? false },
            canSlide: { [weak appBox] in appBox?.value?.voice.isActive ?? false },
            silencePages: { [weak appBox] in await appBox?.value?.silencePages() ?? false },
            restorePages: { [weak appBox] in appBox?.value?.pageHush.end() },
            read: { [weak appBox] in await appBox?.value?.voice.readOut($0) ?? false },
            stopReading: { [weak appBox] in appBox?.value?.voice.stopReadingOut() },
            tell: { [weak appBox] in appBox?.value?.presentToast(TabClosedToastState(message: $0)) },
            announce: { [weak appBox] in appBox?.value?.announce($0) }
        )
    }

    /// UI tests need longer than five seconds to reach the slide: `-dc-confirmation-hold <s>`, never shorter.
    static var confirmationTiming: SpokenConfirmation.Timing {
        var timing = SpokenConfirmation.Timing()
        #if DEBUG
        if let hold = AssistantDebug.value("-dc-confirmation-hold").flatMap(Double.init) {
            timing.hold = max(timing.hold, hold)
            timing.holdLimit = timing.hold + 10
        }
        #endif
        return timing
    }

    private var confirmationDesks: [ConfirmationDesk] { tabs.tabs.compactMap { $0.confirmations.desk } }

    /// A yes was given in any tab and can still be taken back.
    var isHoldingAnswer: Bool { confirmationDesks.contains { $0.isHolding } }

    func holdBackAnswer() {
        for desk in confirmationDesks where desk.isHolding { desk.holdBack() }
    }

    func confirmationsLeft() { confirmationDesks.forEach { $0.left() } }
    func confirmationsReturned() { confirmationDesks.forEach { $0.returned() } }
    func confirmationsLoseVoice() { confirmationDesks.forEach { $0.voiceEnded() } }
    func confirmationsInterrupted() { confirmationDesks.forEach { $0.interrupted() } }

    /// All tabs: any of them could say the words.
    private func silencePages() async -> Bool {
        podcast.cancelReadAloud()
        podcast.player.pause()
        return await pageHush.begin(tabs.tabs.compactMap(\.browser.existingWebView))
    }
}

/// Keeps pages silent. WebKit stops their audio and video and refuses new ones, but not a page that speaks with the
/// system's voice: that is told to stop, again and again, from a script world the page can't reach. (Only in the page's
/// main frame: WebKit gives no way to ask a frame inside it.)
///
/// One for all tabs. Off and on are sent in the order they are asked for and never wait for a page, so one that is stuck
/// in a script keeps no other page silent.
@MainActor
final class PageHush {
    private var pages: [WKWebView] = []
    private var stopsSpeech: [Task<Void, Never>] = []
    /// Moves on with every `begin` and `end`: a `begin` that answers late has no say any more.
    private var serial = 0

    /// False when a page didn't answer, or when this is over already.
    func begin(_ webViews: [WKWebView]) async -> Bool {
        serial += 1
        let mine = serial
        cancelLoops()
        // Those of a `begin` that was not ended are owed their sound too.
        pages = webViews + pages.filter { !webViews.contains($0) }
        for page in webViews { page.setAllMediaPlaybackSuspended(true, completionHandler: nil) }
        // Each page takes this after the line above: its answer says that it is silent.
        for page in webViews {
            guard await Self.stopSpeech(page), serial == mine else { return false }
        }
        stopsSpeech = webViews.map { page in
            Task { [weak page] in
                while !Task.isCancelled, let page {
                    _ = await Self.stopSpeech(page)
                    try? await Task.sleep(for: .milliseconds(250))
                }
            }
        }
        return true
    }

    func end() {
        serial += 1
        cancelLoops()
        for page in pages { page.setAllMediaPlaybackSuspended(false, completionHandler: nil) }
        pages = []
    }

    private func cancelLoops() {
        stopsSpeech.forEach { $0.cancel() }
        stopsSpeech = []
    }

    private static func stopSpeech(_ page: WKWebView) async -> Bool {
        let answer = try? await page.callAsyncJavaScript("window.speechSynthesis && speechSynthesis.cancel(); return true", contentWorld: .defaultClient)
        return answer as? Bool == true
    }
}
