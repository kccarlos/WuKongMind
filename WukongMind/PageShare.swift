import LinkPresentation
import SwiftUI
import WebKit

/// What the page menu's Share hands to the system share sheet: the URL with the page title,
/// the `WKWebView` itself, which is what makes "Add to Home Screen" appear (once the
/// entitlement is granted), and a print item that adds Print to the sheet.
enum PageShareItems {
    /// `printed`: what Print takes when it is not the page itself (the Reader).
    static func make(url: URL, title: String?, webView: WKWebView?, printed: WKWebView? = nil) -> [Any] {
        let trimmed = title?.trimmingCharacters(in: .whitespacesAndNewlines)
        var items: [Any] = [PageShareLink(url: url, title: trimmed?.isEmpty == false && trimmed != ForumBrowserModel.defaultPageTitle ? trimmed : nil)]
        if let webView {
            items.append(webView)
            items.append(PagePrintItem(webView: printed ?? webView))
        }
        return items
    }
}

/// The URL as a share item that also carries the page title (subject and link preview).
final class PageShareLink: NSObject, UIActivityItemSource {
    let url: URL
    let title: String?

    init(url: URL, title: String?) {
        self.url = url
        self.title = title
    }

    func activityViewControllerPlaceholderItem(_ activityViewController: UIActivityViewController) -> Any { url }

    func activityViewController(_ activityViewController: UIActivityViewController, itemForActivityType activityType: UIActivity.ActivityType?) -> Any? { url }

    func activityViewController(_ activityViewController: UIActivityViewController, subjectForActivityType activityType: UIActivity.ActivityType?) -> String { title ?? "" }

    func activityViewControllerLinkMetadata(_ activityViewController: UIActivityViewController) -> LPLinkMetadata? {
        let metadata = LPLinkMetadata()
        metadata.originalURL = url
        metadata.url = url
        metadata.title = title
        return metadata
    }
}

/// Makes the system's Print action appear for the page: the web view's print formatter goes to
/// `.print` and nothing goes to any other activity (Copy and Messages still get only the URL).
final class PagePrintItem: NSObject, UIActivityItemSource {
    let webView: WKWebView

    init(webView: WKWebView) {
        self.webView = webView
    }

    func activityViewControllerPlaceholderItem(_ activityViewController: UIActivityViewController) -> Any { webView.viewPrintFormatter() }

    func activityViewController(_ activityViewController: UIActivityViewController, itemForActivityType activityType: UIActivity.ActivityType?) -> Any? {
        activityType == .print ? webView.viewPrintFormatter() : nil
    }
}

/// The system share sheet, shown as a sheet so iPhone and iPad take the same path.
struct PageShareSheet: UIViewControllerRepresentable {
    let items: [Any]
    var excludedActivityTypes: [UIActivity.ActivityType] = []
    /// Called when the sheet goes away, whether or not an activity ran.
    var onFinish: (() -> Void)?

    func makeUIViewController(context: Context) -> UIActivityViewController {
        Self.controller(items: items, excluded: excludedActivityTypes, onFinish: onFinish)
    }

    static func controller(items: [Any], excluded: [UIActivity.ActivityType] = [], onFinish: (() -> Void)? = nil) -> UIActivityViewController {
        let controller = UIActivityViewController(activityItems: items, applicationActivities: nil)
        controller.excludedActivityTypes = excluded
        controller.completionWithItemsHandler = { _, _, _, _ in onFinish?() }
        return controller
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
