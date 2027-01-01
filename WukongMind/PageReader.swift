import Combine
import UIKit
import WebKit

// MARK: - Reader: the page's article in a page of our own
//
// The Reader is a second web view over the tab's page, filled from `ReaderArticle`. The page stays loaded below it, at
// its place, so closing the Reader needs no load, and the Agent, read aloud and summaries go on reading the page itself.
// What the person does with their hands goes to the Reader: scrolling, find, selected text, print and PDF.

/// How the Reader looks. Kept on this device, for every page.
struct ReaderStyle: Equatable, Sendable {
    enum Font: String, CaseIterable, Sendable {
        case system, newYork, georgia, palatino

        /// Fonts keep their own names; only the system's has a word for it.
        var title: String {
            switch self {
            case .system: String(localized: "System", comment: "Reader font: the system's own")
            case .newYork: "New York"
            case .georgia: "Georgia"
            case .palatino: "Palatino"
            }
        }
    }

    enum Background: String, CaseIterable, Sendable {
        case automatic, light, sepia, dark

        var title: String {
            switch self {
            case .automatic: String(localized: "Automatic", comment: "Reader background: light or dark like the system")
            case .light: String(localized: "Light", comment: "Reader background")
            case .sepia: String(localized: "Sepia", comment: "Reader background: warm paper")
            case .dark: String(localized: "Dark", comment: "Reader background")
            }
        }

        var interfaceStyle: UIUserInterfaceStyle {
            switch self {
            case .automatic: .unspecified
            case .light, .sepia: .light
            case .dark: .dark
            }
        }

        /// The color behind the page before it is drawn and past its ends; the same as in `ReaderArticle`'s style.
        var color: UIColor {
            self == .sepia
                ? UIColor(hex: 0xF4ECD8)
                : UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: 0x14110E) : .white }
        }
    }

    static let scales = [0.8, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2.1]
    static let normalSize = 2

    var size = normalSize { didSet { size = min(max(size, 0), Self.scales.count - 1) } }
    var font = Font.system
    var background = Background.automatic

    var cssClass: String { font.rawValue + (background == .sepia ? " sepia" : "") }

    func points(_ bodySize: Double) -> Int { Int((bodySize * Self.scales[size]).rounded()) }
}

@MainActor
final class ReaderStyleStore: ObservableObject {
    static let shared = ReaderStyleStore()
    private let defaults: UserDefaults

    @Published var style: ReaderStyle {
        didSet {
            defaults.set(style.size, forKey: "reader.size")
            defaults.set(style.font.rawValue, forKey: "reader.font")
            defaults.set(style.background.rawValue, forKey: "reader.background")
        }
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        var style = ReaderStyle()
        if defaults.object(forKey: "reader.size") != nil { style.size = defaults.integer(forKey: "reader.size") }
        style.font = defaults.string(forKey: "reader.font").flatMap(ReaderStyle.Font.init) ?? .system
        style.background = defaults.string(forKey: "reader.background").flatMap(ReaderStyle.Background.init) ?? .automatic
        self.style = style
    }
}

@MainActor
final class PageReader: NSObject, ObservableObject {
    /// The page on screen has an article.
    @Published private(set) var isOffered = false
    /// The Reader's web view while it covers the page.
    @Published private(set) var webView: PageWebView?
    let styles: ReaderStyleStore

    private weak var browser: ForumBrowserModel?
    private var blocker: ContentBlocker?
    private var styleWatch: AnyCancellable?
    private var checking: Task<Void, Never>?
    /// The path the page had at the last check.
    private var path: String?
    /// The address the article stands under, until it is in.
    private var filling: URL?

    init(browser: ForumBrowserModel, styles: ReaderStyleStore? = nil) {
        self.browser = browser
        self.styles = styles ?? .shared
    }

    // MARK: The page below

    /// Another document, or none: the article is gone.
    func pageChanged() {
        checking?.cancel()
        path = nil
        if isOffered { isOffered = false }
        hide()
    }

    /// A page that swaps its content without a load (an app page) has another article, or none.
    func routeChanged(to url: URL) {
        guard let path, path != url.path else { return }
        pageChanged()
        checkPage()
    }

    /// Asks the page, after its load, whether it has an article. Some pages write their text late: asked again twice.
    func checkPage() {
        checking?.cancel()
        path = browser?.currentURL?.path
        guard canHoldArticle else { return }
        checking = Task { [weak self] in
            for delay in [0.0, 1.5, 4] {
                if delay > 0 { try? await Task.sleep(for: .seconds(delay)) }
                guard !Task.isCancelled, let self else { return }
                let isArticle = await ask(full: false) != nil
                guard !Task.isCancelled else { return }
                if isArticle {
                    if !isOffered { isOffered = true }
                    return
                }
            }
        }
    }

    /// Forum pages have the app's own reading view; a blog post is an article.
    private var canHoldArticle: Bool {
        guard let context = browser?.pageContext else { return false }
        return !context.isForum || context.site == .wordpress
    }

    private func ask(full: Bool) async -> String? {
        guard let page = browser?.existingWebView, page.url.map(ForumBrowserModel.isBrowsableURL) == true else { return nil }
        return await page.bounded(.seconds(full ? 6 : 3)) {
            page.callAsyncJavaScript(
                ReaderArticle.script, arguments: ["full": full], in: nil, in: BrowseScript.world, completionHandler: $0
            )
        } as? String
    }

    // MARK: Show and hide

    /// False when the page gave no article after all.
    func show() async -> Bool {
        guard webView == nil else { return true }
        guard let browser, let page = browser.existingWebView, let url = page.url, let answer = await ask(full: true) else { return false }
        let style = styles.style, size = Self.bodySize, host = BrowserAddress.host(url)
        let html = await Task.detached(priority: .userInitiated) {
            ReaderArticle.parse(answer)?.html(host: host, style: style, bodySize: size)
        }.value
        // The person went on meanwhile.
        guard browser.existingWebView === page, page.url == url, webView == nil else { return true }
        guard let html else { return false }
        let reader = makeWebView(over: page, at: url, in: browser)
        filling = url
        reader.loadHTMLString(html, baseURL: url)
        browser.objectWillChange.send()
        webView = reader
        setPageVisible(false)
        browser.barFollowsShownPage()
        styleWatch = styles.$style.dropFirst().sink { [weak self] in self?.apply($0) }
        UIAccessibility.post(notification: .screenChanged, argument: reader)
        return true
    }

    /// Back to the page, which has not moved.
    func hide() {
        guard let reader = webView else { return }
        styleWatch = nil
        reader.navigationDelegate = nil
        reader.uiDelegate = nil
        reader.scrollView.delegate = nil
        reader.onSelectionAction = nil
        reader.stopLoading()
        browser?.objectWillChange.send()
        webView = nil
        blocker = nil
        setPageVisible(browser?.showsForumsHome == false)
        browser?.barFollowsShownPage()
    }

    /// As `BrowserTabsWebHostView` does it, at once.
    private func setPageVisible(_ isVisible: Bool) {
        guard let page = browser?.existingWebView else { return }
        page.alpha = isVisible ? 1 : 0
        page.isUserInteractionEnabled = isVisible
        page.accessibilityElementsHidden = !isVisible
    }

    /// A web view that runs nothing of its content: no scripts, and only pictures load (the policy in `ReaderArticle.html`).
    /// It shares the page's cache, so the pictures the page has shown are there already, and its ad and tracker blocking.
    private func makeWebView(over page: WKWebView, at url: URL, in browser: ForumBrowserModel) -> PageWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = page.configuration.websiteDataStore
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        #if DEBUG
        if ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil {
            ForumBrowserModel.disableWebKitScreenTimeForTesting(in: configuration)
        }
        #endif
        let blocker = ContentBlocker(controller: configuration.userContentController, library: browser.contentRules)
        blocker.policy = browser.contentBlocker.policy
        blocker.prepare(forTopURL: url)
        self.blocker = blocker
        let reader = PageWebView(frame: page.bounds, configuration: configuration)
        reader.customUserAgent = page.customUserAgent
        reader.navigationDelegate = self
        reader.uiDelegate = browser
        reader.allowsLinkPreview = true
        reader.isFindInteractionEnabled = true
        reader.onSelectionAction = { [weak browser] in browser?.onSelectionAction?($0) }
        reader.addGestureRecognizer(PageTouchRecognizer { [weak browser] in browser?.onPageTouch?($0) })
        color(reader, as: styles.style.background)
        return reader
    }

    // MARK: Look

    private static var bodySize: Double { UIFont.preferredFont(forTextStyle: .body).pointSize }

    private func color(_ reader: WKWebView, as background: ReaderStyle.Background) {
        reader.overrideUserInterfaceStyle = background.interfaceStyle
        reader.backgroundColor = background.color
        reader.scrollView.backgroundColor = background.color
    }

    /// The open article takes the new look at once; the line at the top of the screen stays there.
    private func apply(_ style: ReaderStyle) {
        guard let webView else { return }
        color(webView, as: style.background)
        webView.callAsyncJavaScript(
            """
            const line = [...document.querySelectorAll("main > *")].find((el) => el.getBoundingClientRect().bottom > 0);
            const before = line && line.getBoundingClientRect();
            const root = document.documentElement;
            root.className = look;
            root.style.setProperty("--size", size + "px");
            if (before && window.scrollY > 0) {
              const after = line.getBoundingClientRect();
              // The same part of a paragraph that began above the screen.
              window.scrollBy(0, after.top - before.top * (before.top < 0 ? after.height / before.height : 1));
            }
            """,
            arguments: ["look": style.cssClass, "size": style.points(Self.bodySize)], in: nil, in: BrowseScript.world
        )
    }
}

extension PageReader: WKNavigationDelegate {
    /// The article itself and its footnotes stay; any other address opens in the tab, which closes the Reader when it comes.
    func webView(
        _ webView: WKWebView,
        decidePolicyFor action: WKNavigationAction,
        preferences: WKWebpagePreferences,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy, WKWebpagePreferences) -> Void
    ) {
        preferences.allowsContentJavaScript = false
        guard let url = action.request.url else { return decisionHandler(.cancel, preferences) }
        func document(_ url: URL?) -> String? { url?.absoluteString.components(separatedBy: "#").first }
        if let filling, document(url) == document(filling), action.navigationType == .other {
            self.filling = nil
            return decisionHandler(.allow, preferences)
        }
        if url.fragment != nil, document(url) == document(webView.url) { return decisionHandler(.allow, preferences) }
        decisionHandler(.cancel, preferences)
        if webView === self.webView, ForumBrowserModel.isBrowsableURL(url) { browser?.load(url) }
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) { filling = nil }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === self.webView { hide() }
    }
}

extension ForumBrowserModel {
    /// What the person sees in this tab: the Reader, or the page.
    var shownWebView: WKWebView? { reader.webView ?? existingWebView }

    /// The bar follows the scrolling of what is on screen and gives it its insets.
    func barFollowsShownPage() {
        guard let shown = shownWebView?.scrollView else { return }
        if let page = existingWebView?.scrollView, page !== shown { page.delegate = nil }
        barMorph.attach(to: shown)
        // The other scroll view's place is no movement.
        if !isLoading {
            barMorph.setLoading(true)
            barMorph.setLoading(false)
        }
        expandChrome()
    }
}

extension AppModel {
    /// The page menu's Show Reader and Hide Reader.
    func toggleReader(in browser: ForumBrowserModel) {
        guard browser.reader.webView == nil else { return browser.reader.hide() }
        Task {
            guard await !browser.reader.show() else { return }
            presentToast(TabClosedToastState(message: String(
                localized: "Couldn't make a Reader view of this page.", comment: "Toast after Show Reader when the page gives no article"
            )))
        }
    }
}
