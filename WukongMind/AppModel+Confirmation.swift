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
            restorePages: { [weak appBox] in await appBox?.value?.restorePageSound() },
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
    func confirmationsInterrupted() { confirmationDesks.forEach { $0.interrupted() } }

    /// All tabs: any of them could say the words.
    private func silencePages() async -> Bool {
        podcast.cancelReadAloud()
        podcast.player.pause()
        return await pageHush.begin(tabs.tabs.compactMap(\.browser.existingWebView))
    }

    private func restorePageSound() async { await pageHush.end() }
}

/// Keeps pages silent. WebKit stops their audio and video and refuses new ones, but not a page that speaks with the
/// system's voice: that is told to stop, again and again, from a script world the page can't reach. (Only in the page's
/// main frame: WebKit gives no way to ask a frame inside it.)
@MainActor
final class PageHush {
    private var pages: [WKWebView] = []
    private var stopsSpeech: Task<Void, Never>?

    /// False when a page didn't answer.
    func begin(_ webViews: [WKWebView]) async -> Bool {
        pages = webViews
        for page in webViews { await page.setAllMediaPlaybackSuspended(true) }
        guard await stopSpeech() else { return false }
        stopsSpeech?.cancel()
        stopsSpeech = Task { [weak self] in
            while !Task.isCancelled, await self?.stopSpeech() != nil {
                try? await Task.sleep(for: .milliseconds(250))
            }
        }
        return true
    }

    func end() async {
        stopsSpeech?.cancel()
        stopsSpeech = nil
        for page in pages { await page.setAllMediaPlaybackSuspended(false) }
        pages = []
    }

    private func stopSpeech() async -> Bool {
        for page in pages {
            let answer = try? await page.callAsyncJavaScript("window.speechSynthesis && speechSynthesis.cancel(); return true", contentWorld: .defaultClient)
            guard answer as? Bool == true else { return false }
        }
        return true
    }
}
