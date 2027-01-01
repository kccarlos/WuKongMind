import UIKit
import UIKit.UIGestureRecognizerSubclass

/// Pull down at the top of a page to load it again, with the system's refresh control. The control is on the page only
/// while a touch that may pull is on it, and it is over just before the scroll view sees the finger go up: the browser
/// bar, which follows the same scroll view and sets its insets then, sees an ordinary drag. A page that turns its
/// bounce off (`overscroll-behavior`) has no pull.
@MainActor
final class PagePullToRefresh: NSObject {
    /// Whether the page can be loaded again now.
    private let canRefresh: () -> Bool
    private let refresh: () -> Void
    private weak var scrollView: UIScrollView?
    private let control = UIRefreshControl()
    private var isPulled = false

    init(webView: UIView, scrollView: UIScrollView, canRefresh: @escaping () -> Bool, refresh: @escaping () -> Void) {
        self.canRefresh = canRefresh
        self.refresh = refresh
        self.scrollView = scrollView
        super.init()
        control.tintColor = UIColor(DCTheme.inkMuted)
        control.addTarget(self, action: #selector(pulled), for: .valueChanged)
        webView.addGestureRecognizer(TouchRecognizer(
            onDown: { [weak self] in self?.touchDown(on: $0) },
            onUp: { [weak self] in if self?.isPulled == true { self?.finish() } }
        ))
    }

    func touchDown(on view: UIView?) {
        guard let scrollView, !isPulled, !scrollView.isDragging, !scrollView.isDecelerating else { return }
        let wanted = canRefresh() && !Self.isInsideInnerScroller(view, of: scrollView) ? control : nil
        if scrollView.refreshControl !== wanted { scrollView.refreshControl = wanted }
    }

    /// The page scrolls a part of itself there: a pull belongs to that part.
    static func isInsideInnerScroller(_ view: UIView?, of page: UIScrollView) -> Bool {
        var next = view
        while let current = next, current !== page {
            if let inner = current as? UIScrollView, inner.contentSize.height > inner.bounds.height + 1 { return true }
            next = current.superview
        }
        return false
    }

    @objc private func pulled() {
        isPulled = true
        if scrollView?.isTracking != true { finish() }
    }

    private func finish() {
        isPulled = false
        control.endRefreshing()
        refresh()
    }

    /// Tells where a finger came down, before anything scrolls, and when the last one goes up, before the scroll view's
    /// own gesture acts on it. Only fingers on the page count. It never recognizes, so it takes nothing from the page.
    final class TouchRecognizer: UIGestureRecognizer {
        private let onDown: (UIView?) -> Void
        private let onUp: () -> Void
        private var down: Set<UITouch> = []

        init(onDown: @escaping (UIView?) -> Void, onUp: @escaping () -> Void) {
            self.onDown = onDown
            self.onUp = onUp
            super.init(target: nil, action: nil)
            cancelsTouchesInView = false
            delaysTouchesEnded = false
        }

        override func canPrevent(_ other: UIGestureRecognizer) -> Bool { false }
        override func canBePrevented(by other: UIGestureRecognizer) -> Bool { false }

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
            if down.isEmpty { onDown(touches.first?.view) }
            down.formUnion(touches)
        }

        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { lift(touches) }
        override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { lift(touches) }

        override func reset() {
            super.reset()
            lift(down)
        }

        private func lift(_ touches: Set<UITouch>) {
            guard !down.isEmpty else { return }
            down.subtract(touches)
            guard down.isEmpty else { return }
            onUp()
            if state == .possible { state = .failed }
        }
    }
}
