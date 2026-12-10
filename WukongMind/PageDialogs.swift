import UIKit
import WebKit

/// Who answers a page's `alert`, `confirm` or `prompt` (`BrowserTabs` knows; a lone browser is the person's).
enum PageDialogAudience {
    case person
    /// An Agent run drives the tab: Cancel, and the model is told what was asked.
    case agent
    /// A background or closed tab: Cancel.
    case nobody
}

/// One dialog's completion handler, called exactly once (nil: Cancel). The alert's buttons hold it, so an alert that
/// goes away without a tap (or is never presented) releases it and that answers Cancel: WebKit raises if it is never called.
@MainActor
final class PageDialogReply {
    private var handler: (@MainActor @Sendable (String?) -> Void)?

    init(_ handler: @escaping @MainActor @Sendable (String?) -> Void) {
        self.handler = handler
    }

    var isWaiting: Bool { handler != nil }

    func send(_ answer: String?) {
        let waiting = handler
        handler = nil
        waiting?(answer)
    }

    deinit {
        if let handler { Task { @MainActor in handler(nil) } }
    }
}

/// The dialogs of the page on screen, for one browser.
struct PageDialogState {
    /// The page that has been asking; another page starts again from nothing.
    var url: URL?
    var count = 0
    var isBlocked = false
    weak var reply: PageDialogReply?
    weak var alert: UIAlertController?
}

extension ForumBrowserModel {
    private enum PageDialog {
        case alert, confirm, prompt(defaultText: String?)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable () -> Void
    ) {
        ask(.alert, message, frame: frame, reply: PageDialogReply { _ in completionHandler() })
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable (Bool) -> Void
    ) {
        ask(.confirm, message, frame: frame, reply: PageDialogReply { completionHandler($0 != nil) })
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable (String?) -> Void
    ) {
        ask(.prompt(defaultText: defaultText), prompt, frame: frame, reply: PageDialogReply(completionHandler))
    }

    /// The tab is leaving the screen or the page: answers Cancel and takes the alert down.
    func cancelPageDialog() {
        pageDialogs.reply?.send(nil)
        pageDialogs.alert?.dismiss(animated: false)
    }

    private func ask(_ dialog: PageDialog, _ message: String, frame: WKFrameInfo, reply: PageDialogReply) {
        switch pageDialogAudience() {
        case .person:
            break
        case .agent:
            let kind = switch dialog {
            case .alert: "alert"
            case .confirm: "confirm"
            case .prompt: "prompt"
            }
            agentBridge.recordPageDialog(kind: kind, message: message)
            return reply.send(nil)
        case .nobody:
            return reply.send(nil)
        }
        let page = existingWebView?.url
        if pageDialogs.url != page { pageDialogs = PageDialogState(url: page) }
        var presenter = existingWebView?.window?.rootViewController
        while let next = presenter?.presentedViewController, !next.isBeingDismissed { presenter = next }
        guard !pageDialogs.isBlocked, pageDialogs.reply?.isWaiting != true, let presenter else { return reply.send(nil) }
        pageDialogs.count += 1

        // A page's text has no size limit; laying out megabytes in an alert would hang the app.
        let shown = message.count > 2_000 ? message.prefix(2_000) + "…" : message
        let host = frame.securityOrigin.host.isEmpty ? page?.host : frame.securityOrigin.host
        let alert = UIAlertController(title: host, message: shown, preferredStyle: .alert)
        if case .prompt(let defaultText) = dialog {
            alert.addTextField { $0.text = defaultText.map { String($0.prefix(10_000)) } }
        }
        if case .alert = dialog {} else {
            alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { _ in reply.send(nil) })
        }
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default) { [weak alert] _ in
            reply.send(alert?.textFields?.first?.text ?? "")
        })
        if pageDialogs.count > 2 {
            alert.addAction(UIAlertAction(title: String(localized: "Block dialogs on this page"), style: .destructive) {
                [weak self] _ in
                self?.pageDialogs.isBlocked = true
                reply.send(nil)
            })
        }
        pageDialogs.reply = reply
        pageDialogs.alert = alert
        presenter.present(alert, animated: true)
    }
}
