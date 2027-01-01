import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - State & Pure Metrics

/// The one toast slot (a closed tab's Undo, a saved bookmark): a message and an optional action. The newest toast wins.
struct TabClosedToastState: Identifiable, Equatable {
    struct Action {
        let title: String
        let run: @MainActor () -> Void
        var accessibilityLabel: String?
    }

    let id = UUID()
    let message: String
    var hadConversation = false
    var action: Action?
    /// A leading SF Symbol (a download's arrow, check or warning); none for the other toasts.
    var symbol: String?
    /// Paints the symbol in `undoGold` (a download's started arrow, board frame 2).
    var accentSymbol = false
    /// A tap on the toast's body (a download's toast opens the list).
    var onTap: (@MainActor () -> Void)?

    static func == (lhs: Self, rhs: Self) -> Bool { lhs.id == rhs.id }
}

enum TabOverviewTransitionMetrics {
    static func usesZoom(reduceMotion: Bool) -> Bool {
        !reduceMotion
    }

    static func columnCount(isPadOverview: Bool, isAccessibilitySize: Bool) -> Int {
        if isPadOverview {
            return isAccessibilitySize ? 2 : 4
        }
        return isAccessibilitySize ? 1 : 2
    }

    /// Where the active page lands when the overview opens: the grid's formula puts the current card's
    /// preview at `center` (in the page's own coordinates) with the page shrunk to the card's width, and
    /// `anchor` is the scale anchor that carries the page's middle there.
    struct CardZoomTarget: Equatable {
        var anchor: UnitPoint
        var scale: CGFloat
    }

    /// The overview opens scrolled so the current card sits mid-screen (clamped at either end of the grid),
    /// so the target follows from the same numbers the grid is drawn with, whatever the tab count.
    static func cardZoomTarget(index: Int, tabCount: Int, pageSize: CGSize, grid: TabOverviewGridLayout) -> CardZoomTarget {
        let cols = max(1, grid.columnCount)
        let safeIndex = min(max(0, index), max(0, tabCount - 1))
        let col = safeIndex % cols
        let row = safeIndex / cols
        let rows = max(1, (max(1, tabCount) + cols - 1) / cols)

        let cardWidth = max(1, (pageSize.width - 2 * grid.horizontalPadding - CGFloat(cols - 1) * grid.columnSpacing) / CGFloat(cols))
        let rowHeight = grid.previewHeight + TabOverviewGridLayout.titleBlockHeight
        let rowTop = grid.topPadding + CGFloat(row) * (rowHeight + grid.rowSpacing)
        let contentHeight = grid.topPadding + CGFloat(rows) * rowHeight + CGFloat(rows - 1) * grid.rowSpacing + grid.bottomPadding
        let viewportHeight = pageSize.height - grid.scrollTop
        let offset = min(max(0, rowTop + rowHeight / 2 - viewportHeight / 2), max(0, contentHeight - viewportHeight))

        let centerX = grid.horizontalPadding + CGFloat(col) * (cardWidth + grid.columnSpacing) + cardWidth / 2
        let centerY = grid.scrollTop + rowTop + grid.previewHeight / 2 - offset

        let scale = min(0.9, cardWidth / max(1, pageSize.width))
        let pageCenterX = pageSize.width / 2
        let pageCenterY = pageSize.height / 2
        // The anchor P with P + scale * (pageCenter - P) = center.
        let anchorX = (centerX - scale * pageCenterX) / (1 - scale)
        let anchorY = (centerY - scale * pageCenterY) / (1 - scale)
        return CardZoomTarget(
            anchor: UnitPoint(x: anchorX / max(1, pageSize.width), y: anchorY / max(1, pageSize.height)),
            scale: scale
        )
    }

    static func cardAccessibilityLabel(
        title: String,
        host: String?,
        isHome: Bool,
        isCurrent: Bool,
        isAgentWorking: Bool,
        groupName: String? = nil
    ) -> String {
        var parts: [String] = [title]
        if !isHome,
           let host,
           !host.isEmpty,
           host.caseInsensitiveCompare(title) != .orderedSame {
            parts.append(host)
        }
        if let groupName { parts.append(groupName) }
        if isCurrent {
            parts.append(
                String(
                    localized: "current tab",
                    comment: "VoiceOver segment on the active tab card in the tab overview"
                )
            )
        }
        if isAgentWorking {
            parts.append(
                String(
                    localized: "Agent working",
                    comment: "VoiceOver segment and badge on a tab card while its Agent is working"
                )
            )
        }
        return parts.joined(separator: ", ")
    }
}

/// The page's zoom to and from its card. Used with `ignoredByLayout()`: under a plain `scaleEffect` the page is laid out
/// where it is drawn, off the home indicator's edge, so the bar stood that much higher until the zoom ended and then jumped.
struct TabOverviewPageZoom: GeometryEffect {
    var scale: CGFloat
    var anchor: UnitPoint

    var animatableData: AnimatablePair<CGFloat, UnitPoint.AnimatableData> {
        get { AnimatablePair(scale, anchor.animatableData) }
        set { (scale, anchor.animatableData) = (newValue.first, newValue.second) }
    }

    func effectValue(size: CGSize) -> ProjectionTransform {
        ProjectionTransform(CGAffineTransform(
            a: scale, b: 0, c: 0, d: scale,
            tx: size.width * anchor.x * (1 - scale), ty: size.height * anchor.y * (1 - scale)
        ))
    }
}

/// The overview grid's measurements: drawn by `TabOverviewView` and read by `cardZoomTarget`, so the zoom lands where the card is.
struct TabOverviewGridLayout: Equatable {
    var columnCount: Int
    var columnSpacing: CGFloat
    var rowSpacing: CGFloat
    var horizontalPadding: CGFloat
    var previewHeight: CGFloat
    var topPadding: CGFloat
    var bottomPadding: CGFloat
    /// Distance from the overview's top edge to the scroll view (the iPad's bar sits above it).
    var scrollTop: CGFloat

    /// The title row under a card's preview: the 6 pt gap and about two lines of footnote text.
    static let titleBlockHeight: CGFloat = 40

    /// The iPad's 30-tab banner under the bar: its 10 pt gap and one footnote line in an 8 pt padded box.
    static let padLimitBannerHeight: CGFloat = 44

    /// `hasNotice`: a toast or the 30-tab banner sits above the phone's bottom bar. `hasLimitBanner`: the 30-tab
    /// banner pushes the iPad's grid down (the iPad's toast floats over it).
    init(containerWidth: CGFloat, isPadOverview: Bool, columnCount: Int, isLandscapePhone: Bool, safeAreaBottom: CGFloat, hasNotice: Bool, hasLimitBanner: Bool) {
        self.columnCount = columnCount
        columnSpacing = isPadOverview ? (containerWidth < 900 ? 16 : 24) : 14
        rowSpacing = isPadOverview ? 24 : 14
        horizontalPadding = isPadOverview ? (containerWidth < 900 ? 24 : 40) : 16
        previewHeight = isPadOverview ? 220 : 214
        if isPadOverview {
            topPadding = 24
            bottomPadding = 40
            scrollTop = 56 + (hasLimitBanner ? Self.padLimitBannerHeight : 0)
        } else {
            let barHeight: CGFloat = isLandscapePhone ? 48 : 56
            topPadding = 12
            bottomPadding = barHeight + max(8, safeAreaBottom - 4) + (hasNotice ? 84 : 24)
            scrollTop = 0
        }
    }
}

// MARK: - Browser Bar Tabs Button & Native Long-Press Menu

/// The two-overlapping-squares button in the iPhone and iPad browser bars (`design-browser-bar-tabs-models.md` §2):
/// tap opens the tab overview; long press opens a native `UIMenu` with New Tab, Close This Tab, and open tabs.
/// Uses a single `UIControl` like `PhoneBackButton` so `performAccessibilityAudit` sees one labeled 44 pt button
/// with Large Content Viewer and circular context-menu highlight preview.
struct BrowserTabsButton: UIViewRepresentable {
    @ObservedObject var app: AppModel
    @ObservedObject private var tabs: BrowserTabs
    var isEnabled: Bool = true
    var isActive: Bool = true

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(app: AppModel, isEnabled: Bool = true, isActive: Bool = true) {
        self.app = app
        self.tabs = app.tabs
        self.isEnabled = isEnabled
        self.isActive = isActive
    }

    func makeUIView(context: Context) -> ControlView {
        let view = ControlView()
        configure(view)
        return view
    }

    func updateUIView(_ uiView: ControlView, context: Context) {
        configure(uiView)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: ControlView, context: Context) -> CGSize {
        CGSize(
            width: max(0, proposal.width ?? DCTheme.controlHeight),
            height: max(0, proposal.height ?? DCTheme.controlHeight)
        )
    }

    private func configure(_ view: ControlView) {
        let reduceMotion = reduceMotion
        let enabled = isEnabled && isActive
        view.app = app
        view.canActivate = enabled
        view.onTap = { [weak app] in
            guard let app else { return }
            DCHaptics.tap()
            app.presentTabOverview(reduceMotion: reduceMotion)
        }
        view.isHidden = !isActive
        view.isUserInteractionEnabled = isActive
        view.isAccessibilityElement = isActive
        view.accessibilityElementsHidden = !isActive
        view.iconView.tintColor = UIColor(isEnabled ? DCTheme.ink : DCTheme.inkFaint)
        let title = String(localized: "Tabs", comment: "Browser bar button opening the tab overview")
        view.accessibilityLabel = title
        view.largeContentTitle = title
        view.accessibilityTraits = isEnabled ? .button : [.button, .notEnabled]
    }

    final class ControlView: DCFocusableControl, UIGestureRecognizerDelegate, UILargeContentViewerInteractionDelegate {
        let iconView = UIImageView()
        weak var app: AppModel?
        var canActivate = true
        var onTap: (() -> Void)?
        override var isInteractive: Bool { canActivate }
        override func activateFromKeyboard() { onTap?() }
        private var isTapCandidate = false
        private var didTriggerForActiveTouch = false
        private var isShowingLargeContent = false
        private var storedAccessibilityIdentifier: String? = "browserTabsButton"

        override var accessibilityIdentifier: String? {
            get { storedAccessibilityIdentifier ?? "browserTabsButton" }
            set {
                if let newValue, !newValue.isEmpty {
                    storedAccessibilityIdentifier = newValue
                }
            }
        }

        override init(frame: CGRect) {
            super.init(frame: frame)
            backgroundColor = .clear
            isUserInteractionEnabled = true
            isAccessibilityElement = true
            accessibilityIdentifier = "browserTabsButton"

            showsLargeContentViewer = true
            scalesLargeContentImage = true
            largeContentImage = UIImage(systemName: "square.on.square")
            let lcvInteraction = UILargeContentViewerInteraction(delegate: self)
            addInteraction(lcvInteraction)
            lcvInteraction.gestureRecognizerForExclusionRelationship.addTarget(
                self,
                action: #selector(handleLargeContentGesture(_:))
            )

            let symbolConfig = UIImage.SymbolConfiguration(pointSize: 17, weight: .semibold)
            iconView.image = UIImage(systemName: "square.on.square", withConfiguration: symbolConfig)
            iconView.contentMode = .center
            iconView.translatesAutoresizingMaskIntoConstraints = false
            iconView.isUserInteractionEnabled = false
            iconView.isAccessibilityElement = false
            addSubview(iconView)

            NSLayoutConstraint.activate([
                iconView.centerXAnchor.constraint(equalTo: centerXAnchor),
                iconView.centerYAnchor.constraint(equalTo: centerYAnchor),
            ])

            let tapRecognizer = UITapGestureRecognizer(target: self, action: #selector(handleTap(_:)))
            tapRecognizer.cancelsTouchesInView = false
            tapRecognizer.delaysTouchesBegan = false
            tapRecognizer.delaysTouchesEnded = false
            tapRecognizer.delegate = self
            tapRecognizer.require(toFail: lcvInteraction.gestureRecognizerForExclusionRelationship)
            addGestureRecognizer(tapRecognizer)

            let menuInteraction = UIContextMenuInteraction(delegate: self)
            addInteraction(menuInteraction)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError() }

        @objc private func handleLargeContentGesture(_ recognizer: UIGestureRecognizer) {
            switch recognizer.state {
            case .began, .changed:
                isShowingLargeContent = true
                isTapCandidate = false
                didTriggerForActiveTouch = true
            case .ended, .cancelled, .failed:
                isShowingLargeContent = false
            default:
                break
            }
        }

        func largeContentViewerInteraction(
            _ interaction: UILargeContentViewerInteraction,
            didEndOn item: (any UILargeContentViewerItem)?,
            at point: CGPoint
        ) {
            isShowingLargeContent = false
            if item as AnyObject === self, bounds.contains(point), canActivate {
                onTap?()
            }
        }

        @objc private func handleTap(_ recognizer: UITapGestureRecognizer) {
            guard recognizer.state == .ended, !didTriggerForActiveTouch, !isShowingLargeContent else { return }
            didTriggerForActiveTouch = true
            isTapCandidate = false
            if canActivate { onTap?() }
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
        ) -> Bool {
            true
        }

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
            super.touchesBegan(touches, with: event)
            isTapCandidate = touches.count == 1
            didTriggerForActiveTouch = false
        }

        override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
            super.touchesMoved(touches, with: event)
            guard isTapCandidate, let touch = touches.first else { return }
            if !bounds.insetBy(dx: -16, dy: -16).contains(touch.location(in: self)) {
                isTapCandidate = false
            }
        }

        override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
            isTapCandidate = false
            super.touchesCancelled(touches, with: event)
        }

        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
            let shouldTrigger = !didTriggerForActiveTouch
                && isTapCandidate
                && canActivate
                && (touches.first.map { bounds.insetBy(dx: -16, dy: -16).contains($0.location(in: self)) } ?? false)
            isTapCandidate = false
            super.touchesEnded(touches, with: event)
            if shouldTrigger {
                didTriggerForActiveTouch = true
                onTap?()
            }
        }

        override func accessibilityActivate() -> Bool {
            guard canActivate else { return false }
            onTap?()
            return true
        }

        override func contextMenuInteraction(
            _ interaction: UIContextMenuInteraction,
            configurationForMenuAtLocation location: CGPoint
        ) -> UIContextMenuConfiguration? {
            guard !UILargeContentViewerInteraction.isEnabled else { return nil }
            let configuration = UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
                guard let app = self?.app else { return UIMenu(children: []) }
                return UIMenu(children: BrowserTabsButton.buildMenuElements(for: app))
            }
            configuration.preferredMenuElementOrder = .fixed // the newest closed tab stays at the top
            return configuration
        }

        override func contextMenuInteraction(
            _ interaction: UIContextMenuInteraction,
            configuration: UIContextMenuConfiguration,
            highlightPreviewForItemWithIdentifier identifier: any NSCopying
        ) -> UITargetedPreview? {
            guard window != nil, bounds.width > 0, bounds.height > 0 else { return nil }
            let params = UIPreviewParameters()
            params.backgroundColor = .clear
            params.visiblePath = UIBezierPath(ovalIn: bounds.insetBy(dx: 4, dy: 4))
            return UITargetedPreview(view: self, parameters: params)
        }

        override func contextMenuInteraction(
            _ interaction: UIContextMenuInteraction,
            willDisplayMenuFor configuration: UIContextMenuConfiguration,
            animator: (any UIContextMenuInteractionAnimating)?
        ) {
            isTapCandidate = false
            didTriggerForActiveTouch = true
            super.contextMenuInteraction(interaction, willDisplayMenuFor: configuration, animator: animator)
        }
    }

    static func menuSubtitle(for tab: BrowserTab, isWorking: Bool) -> String? {
        let host = tab.showsHome ? "" : BrowserAddress.host(tab.url)
        var subtitleParts: [String] = []
        if !host.isEmpty, host.caseInsensitiveCompare(tab.title) != .orderedSame {
            subtitleParts.append(host)
        }
        if isWorking {
            subtitleParts.append(
                String(
                    localized: "Agent working",
                    comment: "VoiceOver segment and badge on a tab card while its Agent is working"
                )
            )
        }
        return subtitleParts.isEmpty ? nil : subtitleParts.joined(separator: " · ")
    }

    /// The Recently Closed submenu, or nil while nothing can be reopened. Rows are disabled with the limit
    /// message at 30 tabs, as New Tab is.
    @MainActor
    static func recentlyClosedMenu(for app: AppModel) -> UIMenu? {
        let rows = app.recentlyClosedRows
        guard !rows.isEmpty else { return nil }
        let canOpen = app.tabs.canOpenTab
        let reopenActions: [UIMenuElement] = rows.map { row in
            UIAction(
                title: row.title,
                subtitle: canOpen ? row.subtitle : BrowserTabs.personTabLimitMessage,
                image: UIImage(systemName: "clock.arrow.circlepath"),
                attributes: canOpen ? [] : [.disabled]
            ) { [weak app, id = row.id] _ in
                DCHaptics.selection()
                _ = app?.reopenClosedTabFromUI(id: id)
            }
        }
        let clear = UIAction(
            title: String(localized: "Clear Recently Closed", comment: "Recently Closed menu action that forgets every closed tab"),
            image: UIImage(systemName: "trash"),
            attributes: .destructive
        ) { [weak app] _ in
            DCHaptics.tap()
            app?.clearRecentlyClosed()
        }
        return UIMenu(
            title: String(localized: "Recently Closed", comment: "Tabs menu submenu and tab overview button for reopening recently closed tabs"),
            image: UIImage(systemName: "clock.arrow.circlepath"),
            children: reopenActions + [UIMenu(title: "", options: [.displayInline, .destructive], children: [clear])]
        )
    }

    @MainActor
    static func buildMenuElements(for app: AppModel) -> [UIMenuElement] {
        let tabs = app.tabs
        let canOpen = tabs.canOpenTab

        let newTabAction = UIAction(
            title: String(localized: "New Tab", comment: "Tabs button long-press menu action to open a new tab"),
            subtitle: canOpen ? nil : BrowserTabs.personTabLimitMessage,
            image: UIImage(systemName: "plus"),
            attributes: canOpen ? [] : [.disabled]
        ) { [weak app] _ in
            guard let app else { return }
            DCHaptics.tap()
            _ = app.openNewTabFromUI()
        }

        let closeTabAction = UIAction(
            title: String(localized: "Close This Tab", comment: "Tabs button long-press menu action to close the current tab"),
            image: UIImage(systemName: "xmark"),
            attributes: .destructive
        ) { [weak app] _ in
            guard let app else { return }
            DCHaptics.tap()
            _ = app.closeTabWithUndo(id: app.tabs.currentTabID)
        }

        let moveMenu = app.moveToGroupMenu(tabID: tabs.currentTabID, staysInFront: true)
        let topSection = UIMenu(title: "", options: .displayInline, children: [newTabAction, moveMenu, closeTabAction])

        let tabItems: [UIMenuElement] = tabs.shownTabs.map { tab in
            let subtitle = menuSubtitle(for: tab, isWorking: tabs.runningTabIDs.contains(tab.id))
            return UIAction(
                title: tab.shownTitle,
                subtitle: subtitle,
                image: UIImage(systemName: tab.showsHome ? "square.grid.2x2" : "globe"),
                state: tabs.isCurrent(tab) ? .on : .off
            ) { [weak app, tabID = tab.id] _ in
                guard let app else { return }
                DCHaptics.selection()
                app.switchToTabFromUI(id: tabID)
            }
        }
        let openTabsSection = UIMenu(title: "", options: .displayInline, children: tabItems)
        return [topSection] + (recentlyClosedMenu(for: app).map { [$0] } ?? []) + [openTabsSection]
    }
}

// MARK: - Tab Overview Screen (iPhone & iPad)

struct TabOverviewView: View {
    @ObservedObject var app: AppModel
    @ObservedObject var tabs: BrowserTabs
    @ObservedObject private var router: PresentationRouter
    let containerWidth: CGFloat
    let safeAreaBottom: CGFloat

    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @State private var draggingTabID: String?
    @State private var lastDropTargetID: String?
    @State private var searchText = ""

    init(app: AppModel, tabs: BrowserTabs, containerWidth: CGFloat, safeAreaBottom: CGFloat) {
        self.app = app
        self.tabs = tabs
        router = app.router
        self.containerWidth = containerWidth
        self.safeAreaBottom = safeAreaBottom
    }

    /// The typed words; empty when there is no search.
    private var searchWords: [String] { router.isSearchingTabs ? TabSearch.words(searchText) : [] }

    private var isPadOverview: Bool {
        UIDevice.current.userInterfaceIdiom == .pad && containerWidth >= 680
    }

    private var isLandscapePhone: Bool {
        !isPadOverview && verticalSizeClass == .compact
    }

    private var columnCount: Int {
        TabOverviewTransitionMetrics.columnCount(
            isPadOverview: isPadOverview,
            isAccessibilitySize: dynamicTypeSize.isAccessibilitySize
        )
    }

    private var grid: TabOverviewGridLayout {
        TabOverviewGridLayout(
            containerWidth: containerWidth,
            isPadOverview: isPadOverview,
            columnCount: columnCount,
            isLandscapePhone: isLandscapePhone,
            safeAreaBottom: safeAreaBottom,
            hasNotice: app.tabClosedToast != nil || !tabs.canOpenTab,
            hasLimitBanner: !tabs.canOpenTab
        )
    }

    private var gridColumns: [GridItem] {
        Array(
            repeating: GridItem(.flexible(minimum: 0, maximum: .infinity), spacing: grid.columnSpacing, alignment: .top),
            count: columnCount
        )
    }

    var body: some View {
        ZStack {
            DCTheme.pageBackground
                .ignoresSafeArea()

            if isPadOverview {
                padBody
            } else {
                phoneBody
            }

            #if DEBUG
            if AssistantDebug.has("-dc-tab-ax-debug") {
                TabAccessibilityDebugOverlay(tabs: tabs)
                    .zIndex(10)
            }
            #endif
        }
    }

    private var padBody: some View {
        VStack(spacing: 0) {
            overviewBar(height: 52)
                .padding(.horizontal, 12)
                .padding(.top, 4)

            if !tabs.canOpenTab {
                limitBanner
                    .padding(.top, 10)
                    .padding(.horizontal, 24)
            }

            cardsScrollView
        }
        .overlay(alignment: .bottom) {
            if let toast = app.tabClosedToast {
                TabClosedUndoToast(message: toast.message, action: toast.action, symbol: toast.symbol, accentSymbol: toast.accentSymbol, onDismiss: { app.dismissTabClosedToast() }, onTap: toast.onTap)
                .frame(maxWidth: 460)
                .padding(.horizontal, 24)
                .padding(.bottom, 24)
                .transition(DCMotion.slide(.bottom, reduceMotion: reduceMotion))
            }
        }
        .animation(DCMotion.respecting(reduceMotion, DCMotion.standard), value: app.tabClosedToast?.id)
    }

    private var phoneBody: some View {
        let bottomClearance = max(8, safeAreaBottom - 4)
        let barHeight: CGFloat = isLandscapePhone ? 48 : 56
        return cardsScrollView
        .overlay(alignment: .bottom) {
            VStack(spacing: 12) {
                if let toast = app.tabClosedToast {
                    TabClosedUndoToast(message: toast.message, action: toast.action, symbol: toast.symbol, accentSymbol: toast.accentSymbol, onDismiss: { app.dismissTabClosedToast() }, onTap: toast.onTap)
                    .padding(.horizontal, 16)
                    .transition(DCMotion.slide(.bottom, reduceMotion: reduceMotion))
                } else if !tabs.canOpenTab {
                    limitBanner
                        .padding(.horizontal, 16)
                }

                overviewBar(height: barHeight)
                    .frame(maxWidth: isLandscapePhone ? 520 : .infinity)
                    .padding(.horizontal, 16)
            }
            .padding(.bottom, bottomClearance)
            .ignoresSafeArea(.container, edges: .bottom)
        }
        .ignoresSafeArea(.container, edges: .bottom)
        .animation(DCMotion.respecting(reduceMotion, DCMotion.standard), value: app.tabClosedToast?.id)
    }

    private var cardsScrollView: some View {
        let grid = grid
        let words = searchWords
        let isFiltering = !words.isEmpty
        let shown = isFiltering ? tabs.tabs.filter { TabSearch.matches(title: $0.title, url: $0.url, words: words) } : tabs.shownTabs
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVGrid(columns: gridColumns, alignment: .leading, spacing: grid.rowSpacing) {
                    ForEach(Array(shown.enumerated()), id: \.element.id) { index, tab in
                        TabOverviewCard(
                            app: app,
                            tab: tab,
                            browser: tab.browser,
                            isCurrent: tabs.isCurrent(tab),
                            isAgentWorking: tabs.runningTabIDs.contains(tab.id),
                            // Among search results there is no order to change.
                            index: isFiltering ? 0 : index,
                            totalCount: isFiltering ? 1 : shown.count,
                            // A search goes over all groups: a hit in another one names it.
                            groupName: isFiltering ? app.otherGroupName(of: tab.groupID) : nil,
                            previewHeight: grid.previewHeight,
                            reduceTransparency: reduceTransparency,
                            increasedContrast: colorSchemeContrast == .increased,
                            draggingTabID: $draggingTabID,
                            lastDropTargetID: $lastDropTargetID,
                            onSelect: {
                                DCHaptics.tap()
                                app.selectTabFromOverview(id: tab.id, reduceMotion: reduceMotion)
                            },
                            onClose: {
                                DCHaptics.tap()
                                withAnimation(DCMotion.respecting(reduceMotion, DCMotion.standard)) {
                                    _ = app.closeTabWithUndo(id: tab.id)
                                }
                            },
                            onMoveEarlier: {
                                DCHaptics.selection()
                                withAnimation(DCMotion.respecting(reduceMotion, DCMotion.standard)) {
                                    _ = tabs.moveTabEarlier(id: tab.id)
                                }
                            },
                            onMoveLater: {
                                DCHaptics.selection()
                                withAnimation(DCMotion.respecting(reduceMotion, DCMotion.standard)) {
                                    _ = tabs.moveTabLater(id: tab.id)
                                }
                            },
                            onDropReorder: { sourceID in
                                guard !isFiltering, sourceID != tab.id,
                                      lastDropTargetID != tab.id,
                                      let targetIndex = tabs.index(of: tab.id) else { return }
                                lastDropTargetID = tab.id
                                DCHaptics.selection()
                                withAnimation(DCMotion.respecting(reduceMotion, DCMotion.standard)) {
                                    _ = tabs.moveTab(id: sourceID, to: targetIndex)
                                }
                            }
                        )
                        // A tab that Undo brings back is a new object: its card starts over, never swiped away.
                        .id(tab.viewID)
                        .id(tab.id)
                    }
                }
                .padding(.horizontal, grid.horizontalPadding)
                .padding(.top, grid.topPadding)
                .padding(.bottom, isFiltering ? grid.rowSpacing : grid.bottomPadding)
                if isFiltering {
                    TabSearchClosedResults(
                        query: searchText.trimmingCharacters(in: .whitespacesAndNewlines),
                        rows: app.recentlyClosedRows(matching: words),
                        hasOpenMatches: !shown.isEmpty,
                        canOpenTab: tabs.canOpenTab,
                        onOpen: { app.openClosedTabFromSearch(id: $0, reduceMotion: reduceMotion) }
                    )
                    .padding(.horizontal, grid.horizontalPadding)
                    .padding(.bottom, grid.bottomPadding)
                }
            }
            .scrollDismissesKeyboard(.immediately)
            .accessibilityIdentifier("tabOverview")
            .onAppear {
                // Before the first frame: the zoom was aimed at where the card sits once scrolled here.
                var transaction = Transaction()
                transaction.disablesAnimations = true
                withTransaction(transaction) {
                    proxy.scrollTo(tabs.currentTabID, anchor: .center)
                }
            }
            .onChange(of: tabs.currentGroupID) { proxy.scrollTo(tabs.currentTabID, anchor: .center) }
        }
    }

    @ViewBuilder
    private func overviewBar(height: CGFloat) -> some View {
        Group {
            if router.isSearchingTabs {
                TabSearchField(text: $searchText) {
                    searchText = ""
                    router.isSearchingTabs = false
                }
            } else {
                overviewButtons
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .padding(.horizontal, 6)
        .frame(height: height)
        .modifier(
            TabGlassCapsuleSurface(
                reduceTransparency: reduceTransparency,
                increasedContrast: colorSchemeContrast == .increased
            )
        )
        .accessibilityElement(children: .contain)
    }

    private var overviewButtons: some View {
        HStack(spacing: 8) {
            Button {
                DCHaptics.tap()
                _ = app.openNewTabFromUI(reduceMotion: reduceMotion)
            } label: {
                Image(systemName: "plus")
                    .font(.system(size: 19, weight: .semibold))
                    .foregroundStyle(tabs.canOpenTab ? DCTheme.ink : DCTheme.inkFaint)
                    .frame(width: DCTheme.controlHeight, height: DCTheme.controlHeight)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!tabs.canOpenTab)
            .accessibilityLabel(Text("New tab", comment: "Tab overview bar button that opens a new tab on Home"))
            .accessibilityShowsLargeContentViewer {
                Label {
                    Text("New tab", comment: "Tab overview bar button that opens a new tab on Home")
                } icon: {
                    Image(systemName: "plus")
                }
            }
            .accessibilityIdentifier("tabOverviewNewTab")

            if !app.recentlyClosedRows.isEmpty {
                recentlyClosedButton
            }

            Spacer(minLength: 4)

            TabGroupMenu(app: app, tabs: tabs)

            Spacer(minLength: 4)

            searchButton

            Button {
                DCHaptics.tap()
                app.dismissTabOverview(reduceMotion: reduceMotion)
            } label: {
                Text("Done")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(DCTheme.goldInk)
                    .padding(.horizontal, 14)
                    .frame(minHeight: DCTheme.controlHeight)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .keyboardShortcut(.cancelAction)
            .accessibilityShowsLargeContentViewer()
            .accessibilityIdentifier("tabOverviewDone")
        }
    }

    private var searchButton: some View {
        let title = Text("Search tabs", comment: "Tab overview: button that starts a search, and the search field's placeholder")
        return Button {
            DCHaptics.tap()
            router.isSearchingTabs = true
        } label: {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 19, weight: .semibold))
                .foregroundStyle(DCTheme.ink)
                .frame(width: DCTheme.controlHeight, height: DCTheme.controlHeight)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityShowsLargeContentViewer {
            Label { title } icon: { Image(systemName: "magnifyingglass") }
        }
        .accessibilityIdentifier("tabOverviewSearch")
    }

    /// Required at accessibility sizes, where the Tabs long-press menu does not open (design-recently-closed.md §6).
    private var recentlyClosedButton: some View {
        let rows = app.recentlyClosedRows
        let canOpen = tabs.canOpenTab
        let title = Text("Recently Closed", comment: "Tabs menu submenu and tab overview button for reopening recently closed tabs")
        return Menu {
            ForEach(rows) { row in
                Button {
                    DCHaptics.selection()
                    _ = app.reopenClosedTabFromUI(id: row.id)
                } label: {
                    Text(row.title)
                    if let subtitle = canOpen ? row.subtitle : BrowserTabs.personTabLimitMessage {
                        Text(subtitle)
                    }
                    Image(systemName: "clock.arrow.circlepath")
                }
                .disabled(!canOpen)
                .accessibilityIdentifier("recentlyClosedRow-\(row.id)")
            }
            Divider()
            Button(role: .destructive) {
                DCHaptics.tap()
                app.clearRecentlyClosed()
            } label: {
                Label(
                    String(localized: "Clear Recently Closed", comment: "Recently Closed menu action that forgets every closed tab"),
                    systemImage: "trash"
                )
            }
            .accessibilityIdentifier("recentlyClosedClear")
        } label: {
            Image(systemName: "clock.arrow.circlepath")
                .font(.system(size: 19, weight: .semibold))
                .foregroundStyle(DCTheme.ink)
                .frame(width: DCTheme.controlHeight, height: DCTheme.controlHeight)
                .contentShape(Rectangle())
        }
        .menuOrder(.fixed)
        .accessibilityLabel(title)
        .accessibilityShowsLargeContentViewer {
            Label {
                title
            } icon: {
                Image(systemName: "clock.arrow.circlepath")
            }
        }
        .accessibilityIdentifier("tabOverviewRecentlyClosed")
    }

    private var limitBanner: some View {
        Text(BrowserTabs.personTabLimitMessage)
            .font(.footnote.weight(.semibold))
            .foregroundStyle(DCTheme.inkMuted)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity)
            .background(
                DCTheme.surfaceRaised,
                in: RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous)
            )
            .overlay {
                RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous)
                    .strokeBorder(DCTheme.hairline, lineWidth: DCTheme.hairlineWidth)
            }
            .accessibilityIdentifier("tabOverviewLimitNotice")
    }
}

// MARK: - Single Tab Card

private struct TabOverviewCard: View {
    let app: AppModel
    @ObservedObject var tab: BrowserTab
    @ObservedObject var browser: ForumBrowserModel
    let isCurrent: Bool
    let isAgentWorking: Bool
    let index: Int
    let totalCount: Int
    let groupName: String?
    let previewHeight: CGFloat
    let reduceTransparency: Bool
    let increasedContrast: Bool
    @Binding var draggingTabID: String?
    @Binding var lastDropTargetID: String?
    let onSelect: () -> Void
    let onClose: () -> Void
    let onMoveEarlier: () -> Void
    let onMoveLater: () -> Void
    let onDropReorder: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.layoutDirection) private var layoutDirection
    @State private var swipeOffsetX: CGFloat = 0
    /// Where a committed swipe leaves the card: from then on it is never drawn again, whatever the finger does.
    @State private var swipedTo: CGFloat?
    @State private var isHovered = false
    @State private var isKeyFocused = false

    private static let webPreviewPaper = Color(light: 0xFBFAF7, dark: 0x121212)

    private var titleText: String {
        tab.shownTitle
    }

    private var hostText: String? {
        guard !tab.showsHome else { return nil }
        let host = BrowserAddress.host(tab.url)
        return host.isEmpty ? nil : host
    }

    private var voiceOverLabel: String {
        TabOverviewTransitionMetrics.cardAccessibilityLabel(
            title: titleText,
            host: hostText,
            isHome: tab.showsHome,
            isCurrent: isCurrent,
            isAgentWorking: isAgentWorking,
            groupName: groupName
        )
    }

    private var swipeOpacity: Double {
        if swipedTo != nil { return 0 }
        let travel = Double(abs(swipeOffsetX))
        return max(0.25, 1.0 - travel / 220.0)
    }

    var body: some View {
        let cardShape = RoundedRectangle(cornerRadius: DCTheme.radiusLg, style: .continuous)

        VStack(alignment: .leading, spacing: 6) {
            ZStack(alignment: .topTrailing) {
                Group {
                    if tab.showsHome {
                        TabMiniHomePreview()
                    } else if let snapshot = tab.snapshot {
                        GeometryReader { proxy in
                            Image(uiImage: snapshot)
                                .resizable()
                                .interpolation(.high)
                                .scaledToFill()
                                .frame(width: proxy.size.width, height: proxy.size.height, alignment: .top)
                                .clipped()
                        }
                    } else {
                        TabMiniWebPlaceholder(title: titleText)
                    }
                }
                .frame(maxWidth: .infinity)
                .frame(height: previewHeight)
                .background(tab.showsHome ? DCTheme.pageBackground : Self.webPreviewPaper)
                .clipShape(cardShape)

                if isAgentWorking {
                    agentWorkingChip
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
                        .padding(8)
                        .allowsHitTesting(false)
                }

                closeDiscVisual
                    .allowsHitTesting(false)
            }
            .frame(height: previewHeight)
            .overlay {
                cardShape.strokeBorder(
                    isCurrent ? DCTheme.ink : (isHovered ? DCTheme.borderStrong : DCTheme.hairline),
                    lineWidth: isCurrent ? 3 : (isHovered ? 2 : DCTheme.hairlineWidth)
                )
                .allowsHitTesting(false)
            }
            .dcFocusRing(isKeyFocused, cornerRadius: DCTheme.radiusLg)
            .accessibilityHidden(true)

            HStack(alignment: .center, spacing: 6) {
                TabCardSiteBadge(app: app, tab: tab)
                VStack(alignment: .leading, spacing: 1) {
                    Text(titleText)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(DCTheme.ink)
                        .lineLimit(groupName == nil ? 2 : 1)
                    if let groupName {
                        Label { Text(verbatim: groupName) } icon: { Image(systemName: "square.stack") }
                            .labelStyle(.titleAndIcon)
                            .font(.caption2)
                            .foregroundStyle(DCTheme.inkMuted)
                            .lineLimit(1)
                    }
                }
                .truncationMode(.tail)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 2)
        }
        .accessibilityHidden(true)
        .overlay {
            TabCardTouchLayer(
                app: app,
                tabID: tab.id,
                voiceOverLabel: voiceOverLabel,
                index: index,
                totalCount: totalCount,
                closeHitSize: CGSize(width: DCTheme.controlHeight, height: DCTheme.controlHeight),
                reduceMotion: reduceMotion,
                draggingTabID: $draggingTabID,
                lastDropTargetID: $lastDropTargetID,
                onTapCard: onSelect,
                onTapClose: onClose,
                onHoverChanged: { isHovered = $0 },
                onFocusChanged: { isKeyFocused = $0 },
                onMoveEarlier: onMoveEarlier,
                onMoveLater: onMoveLater,
                onSwipeOffsetChanged: { dx in
                    swipeOffsetX = dx
                },
                onSwipeCommitClose: { directionSign in
                    guard swipedTo == nil else { return }
                    withAnimation(DCMotion.respecting(reduceMotion, DCMotion.quick)) {
                        // Reduce Motion fades the card where the finger left it, without a slide.
                        swipedTo = reduceMotion ? swipeOffsetX : directionSign * 260
                    }
                    // Not the animation's completion: that never runs if the overview stops drawing.
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.16) { onClose() }
                },
                onSwipeCancel: {
                    withAnimation(DCMotion.respecting(reduceMotion, DCMotion.standard)) {
                        swipeOffsetX = 0
                    }
                },
                onDropReorder: onDropReorder
            )
        }
        // The pan reports screen directions, and SwiftUI mirrors `offset` in right-to-left layouts.
        .offset(x: (swipedTo ?? swipeOffsetX) * (layoutDirection == .rightToLeft ? -1 : 1))
        .opacity(draggingTabID == tab.id ? 0.55 : swipeOpacity)
    }

    private var closeDiscVisual: some View {
        let discFill: Color = if reduceTransparency || increasedContrast {
            DCTheme.ink
        } else if colorScheme == .dark {
            Color(hex: 0xF4EEE2, opacity: 0.30)
        } else {
            Color(hex: 0x14110E, opacity: 0.55)
        }
        let glyphColor: Color = (reduceTransparency || increasedContrast) ? DCTheme.ground : .white

        return ZStack {
            Circle()
                .fill(discFill)
                .frame(width: 24, height: 24)
            Image(systemName: "xmark")
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(glyphColor)
        }
        .frame(width: DCTheme.controlHeight, height: DCTheme.controlHeight)
        .accessibilityHidden(true)
    }

    private var agentWorkingChip: some View {
        let chipShape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        return HStack(spacing: 6) {
            DCAgentRing(state: .working, size: 16, lineWidth: 2.5)
            Text("Agent working", comment: "VoiceOver segment and badge on a tab card while its Agent is working")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(DCTheme.goldInk)
                .lineLimit(1)
        }
        .padding(.leading, 5)
        .padding(.trailing, 8)
        .padding(.vertical, 3)
        .background {
            if reduceTransparency || increasedContrast {
                chipShape.fill(DCTheme.surface)
            } else {
                chipShape.fill(.ultraThinMaterial)
            }
        }
        .overlay {
            chipShape.strokeBorder(
                (reduceTransparency || increasedContrast) ? DCTheme.borderStrong : DCTheme.hairline,
                lineWidth: DCTheme.hairlineWidth
            )
        }
        .accessibilityHidden(true)
    }
}

// MARK: - Unified Card Touch Layer (Tap, Close Tap, Horizontal Swipe, Long-Press Drag Reorder)

private struct TabCardTouchLayer: UIViewRepresentable {
    let app: AppModel
    let tabID: String
    let voiceOverLabel: String
    let index: Int
    let totalCount: Int
    let closeHitSize: CGSize
    let reduceMotion: Bool
    @Binding var draggingTabID: String?
    @Binding var lastDropTargetID: String?
    let onTapCard: () -> Void
    let onTapClose: () -> Void
    let onHoverChanged: (Bool) -> Void
    let onFocusChanged: (Bool) -> Void
    let onMoveEarlier: () -> Void
    let onMoveLater: () -> Void
    let onSwipeOffsetChanged: (CGFloat) -> Void
    let onSwipeCommitClose: (CGFloat) -> Void
    let onSwipeCancel: () -> Void
    let onDropReorder: (String) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeUIView(context: Context) -> TouchView {
        let view = TouchView()
        view.backgroundColor = .clear
        view.isAccessibilityElement = true
        view.accessibilityTraits = .button

        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleTap(_:)))
        view.addGestureRecognizer(tap)

        let pan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handlePan(_:)))
        pan.delegate = context.coordinator
        view.addGestureRecognizer(pan)

        view.addGestureRecognizer(UIHoverGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleHover(_:))))

        let dragInteraction = UIDragInteraction(delegate: context.coordinator)
        dragInteraction.isEnabled = true
        view.addInteraction(dragInteraction)

        let dropInteraction = UIDropInteraction(delegate: context.coordinator)
        view.addInteraction(dropInteraction)
        // Long press: the menu; moving the finger from there drags the card.
        view.addInteraction(UIContextMenuInteraction(delegate: context.coordinator))

        configureAccessibility(on: view)
        return view
    }

    func updateUIView(_ uiView: TouchView, context: Context) {
        context.coordinator.parent = self
        configureAccessibility(on: uiView)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: TouchView, context: Context) -> CGSize {
        CGSize(width: max(0, proposal.width ?? 0), height: max(0, proposal.height ?? 0))
    }

    private func configureAccessibility(on view: TouchView) {
        view.cardTabID = tabID
        view.accessibilityIdentifier = "tabOverviewCard-\(tabID)"
        view.accessibilityLabel = voiceOverLabel
        view.onActivate = onTapCard
        view.onFocusChanged = onFocusChanged

        let closeAction = UIAccessibilityCustomAction(
            name: String(localized: "Close", comment: "VoiceOver custom action on a tab card to close the tab")
        ) { [onTapClose] _ in
            onTapClose()
            return true
        }
        var customActions: [UIAccessibilityCustomAction] = [closeAction]
        if index > 0 {
            customActions.append(
                UIAccessibilityCustomAction(
                    name: String(localized: "Move earlier", comment: "VoiceOver custom action on a tab card to move it one position earlier")
                ) { [onMoveEarlier] _ in
                    onMoveEarlier()
                    return true
                }
            )
        }
        if index < totalCount - 1 {
            customActions.append(
                UIAccessibilityCustomAction(
                    name: String(localized: "Move later", comment: "VoiceOver custom action on a tab card to move it one position later")
                ) { [onMoveLater] _ in
                    onMoveLater()
                    return true
                }
            )
        }
        // VoiceOver: one action per group, straight from the card. Nothing without groups.
        for target in app.tabs.groups.isEmpty ? [] : app.moveTargets(forTabID: tabID) {
            customActions.append(
                UIAccessibilityCustomAction(
                    name: String(localized: "Move to \(target.name)", comment: "VoiceOver custom action on a tab card to move it to another tab group; the argument is the group's name")
                ) { [app, tabID] _ in
                    app.moveTabFromUI(id: tabID, toGroup: target.id, staysInFront: false)
                    return true
                }
            )
        }
        view.accessibilityCustomActions = customActions
    }

    final class TouchView: UIView {
        var cardTabID: String = ""
        private var storedAccessibilityIdentifier: String?
        var onActivate: (() -> Void)?
        var onFocusChanged: ((Bool) -> Void)?

        override var canBecomeFocused: Bool { true }

        override func didUpdateFocus(in context: UIFocusUpdateContext, with coordinator: UIFocusAnimationCoordinator) {
            super.didUpdateFocus(in: context, with: coordinator)
            onFocusChanged?(context.nextFocusedItem === self)
        }

        override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
            if !presses.activatesFocusedItem { super.pressesBegan(presses, with: event) }
        }

        override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
            if presses.activatesFocusedItem {
                onActivate?()
            } else {
                super.pressesEnded(presses, with: event)
            }
        }

        override var isAccessibilityElement: Bool {
            get { true }
            set {}
        }

        override var accessibilityIdentifier: String? {
            get { storedAccessibilityIdentifier ?? (cardTabID.isEmpty ? nil : "tabOverviewCard-\(cardTabID)") }
            set {
                if let newValue, !newValue.isEmpty {
                    storedAccessibilityIdentifier = newValue
                }
            }
        }

        override func accessibilityActivate() -> Bool {
            onActivate?()
            return true
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate, UIDragInteractionDelegate, UIDropInteractionDelegate, UIContextMenuInteractionDelegate {
        var parent: TabCardTouchLayer

        init(_ parent: TabCardTouchLayer) {
            self.parent = parent
        }

        private func closeRect(in view: UIView) -> CGRect {
            let isRTL = view.effectiveUserInterfaceLayoutDirection == .rightToLeft
            let x = isRTL ? 0 : max(0, view.bounds.width - parent.closeHitSize.width)
            return CGRect(x: x, y: 0, width: parent.closeHitSize.width, height: parent.closeHitSize.height)
        }

        @objc func handleHover(_ recognizer: UIHoverGestureRecognizer) {
            switch recognizer.state {
            case .began, .changed: parent.onHoverChanged(true)
            default: parent.onHoverChanged(false)
            }
        }

        @objc func handleTap(_ recognizer: UITapGestureRecognizer) {
            guard recognizer.state == .ended, let view = recognizer.view else { return }
            let point = recognizer.location(in: view)
            if closeRect(in: view).contains(point) {
                parent.onTapClose()
            } else {
                parent.onTapCard()
            }
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let pan = gestureRecognizer as? UIPanGestureRecognizer, let view = pan.view else {
                return true
            }
            if parent.draggingTabID != nil {
                return false
            }
            let velocity = pan.velocity(in: view)
            return abs(velocity.x) > abs(velocity.y) * 1.15
        }

        @objc func handlePan(_ recognizer: UIPanGestureRecognizer) {
            guard let view = recognizer.view else { return }
            let dx = recognizer.translation(in: view).x
            let vx = recognizer.velocity(in: view).x
            switch recognizer.state {
            case .began, .changed:
                parent.onSwipeOffsetChanged(dx)
            case .ended:
                let threshold = max(68, view.bounds.width * 0.30)
                if abs(dx) >= threshold || abs(vx) >= 450 {
                    let sign: CGFloat = (abs(dx) >= 8 ? dx : vx) >= 0 ? 1 : -1
                    parent.onSwipeCommitClose(sign)
                } else {
                    parent.onSwipeCancel()
                }
            case .cancelled, .failed:
                parent.onSwipeCancel()
            default:
                break
            }
        }

        // MARK: UIDragInteractionDelegate

        func dragInteraction(_ interaction: UIDragInteraction, itemsForBeginning session: any UIDragSession) -> [UIDragItem] {
            // The card counts as dragged only from `sessionWillBegin`: a long press can end in the menu, without a drag.
            let id = parent.tabID
            let provider = NSItemProvider(object: id as NSString)
            let item = UIDragItem(itemProvider: provider)
            item.localObject = id
            return [item]
        }

        func dragInteraction(_ interaction: UIDragInteraction, previewForLifting item: UIDragItem, session: any UIDragSession) -> UITargetedDragPreview? {
            guard let sourceView = interaction.view?.superview ?? interaction.view else { return nil }
            let params = UIDragPreviewParameters()
            params.visiblePath = UIBezierPath(roundedRect: sourceView.bounds, cornerRadius: DCTheme.radiusLg)
            params.backgroundColor = .clear
            return UITargetedDragPreview(view: sourceView, parameters: params)
        }

        func dragInteraction(_ interaction: UIDragInteraction, sessionWillBegin session: any UIDragSession) {
            DCHaptics.selection()
            parent.draggingTabID = parent.tabID
            parent.lastDropTargetID = nil
        }

        func dragInteraction(_ interaction: UIDragInteraction, session: any UIDragSession, didEndWith operation: UIDropOperation) {
            if parent.draggingTabID == parent.tabID {
                parent.draggingTabID = nil
                parent.lastDropTargetID = nil
            }
        }

        // MARK: UIContextMenuInteractionDelegate

        func contextMenuInteraction(_ interaction: UIContextMenuInteraction, configurationForMenuAtLocation location: CGPoint) -> UIContextMenuConfiguration? {
            UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
                guard let parent = self?.parent else { return nil }
                let close = UIAction(
                    title: String(localized: "Close", comment: "VoiceOver custom action on a tab card to close the tab"),
                    image: UIImage(systemName: "xmark"), attributes: .destructive
                ) { _ in parent.onTapClose() }
                return UIMenu(children: [parent.app.moveToGroupMenu(tabID: parent.tabID, staysInFront: false), close])
            }
        }

        /// This view is clear, over the card: what lifts is a picture of the card from the scroll view, which has nothing
        /// of the bar over it, with a small margin.
        func contextMenuInteraction(
            _ interaction: UIContextMenuInteraction, configuration: UIContextMenuConfiguration,
            highlightPreviewForItemWithIdentifier identifier: any NSCopying
        ) -> UITargetedPreview? {
            guard let view = interaction.view, view.window != nil,
                  let cards = sequence(first: view, next: \.superview).first(where: { $0 is UIScrollView }),
                  let card = cards.resizableSnapshotView(from: view.convert(view.bounds.insetBy(dx: -6, dy: -6), to: cards), afterScreenUpdates: false, withCapInsets: .zero)
            else { return nil }
            let shape = UIPreviewParameters()
            shape.backgroundColor = DCTheme.groundUIColor
            shape.visiblePath = UIBezierPath(roundedRect: card.bounds, cornerRadius: DCTheme.radiusLg + 6)
            return UITargetedPreview(view: card, parameters: shape, target: UIPreviewTarget(container: view, center: CGPoint(x: view.bounds.midX, y: view.bounds.midY)))
        }

        // MARK: UIDropInteractionDelegate

        func dropInteraction(_ interaction: UIDropInteraction, canHandle session: any UIDropSession) -> Bool {
            session.localDragSession != nil || session.canLoadObjects(ofClass: NSString.self)
        }

        func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnter session: any UIDropSession) {
            guard let sourceID = session.localDragSession?.items.first?.localObject as? String else { return }
            if sourceID == parent.tabID {
                parent.lastDropTargetID = nil
            } else {
                parent.onDropReorder(sourceID)
            }
        }

        func dropInteraction(_ interaction: UIDropInteraction, sessionDidUpdate session: any UIDropSession) -> UIDropProposal {
            if let sourceID = session.localDragSession?.items.first?.localObject as? String {
                if sourceID == parent.tabID {
                    parent.lastDropTargetID = nil
                } else {
                    parent.onDropReorder(sourceID)
                }
            }
            return UIDropProposal(operation: .move)
        }

        func dropInteraction(_ interaction: UIDropInteraction, performDrop session: any UIDropSession) {
            if let sourceID = session.localDragSession?.items.first?.localObject as? String,
               sourceID != parent.tabID {
                parent.onDropReorder(sourceID)
            }
            parent.draggingTabID = nil
            parent.lastDropTargetID = nil
        }
    }
}

// MARK: - Card Site Icon & Mini Previews

private struct TabCardSiteBadge: View {
    let app: AppModel
    let tab: BrowserTab

    var body: some View {
        if tab.showsHome {
            ZStack {
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(DCTheme.inkMuted)
                Text(verbatim: "H")
                    .font(.system(size: 10, weight: .heavy, design: .rounded))
                    .foregroundStyle(.white)
            }
            .frame(width: 16, height: 16)
            .accessibilityHidden(true)
        } else {
            TabSiteIcon(app: app, tab: tab, size: 16)
        }
    }
}

private struct TabMiniHomePreview: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Home")
                .font(.system(size: 16, weight: .bold))
                .foregroundStyle(DCTheme.ink)
                .padding(.trailing, 30)

            RoundedRectangle(cornerRadius: 5, style: .continuous)
                .fill(DCTheme.surface)
                .frame(height: 18)
                .overlay {
                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                        .strokeBorder(DCTheme.hairline, lineWidth: DCTheme.hairlineWidth)
                }

            HStack(spacing: 6) {
                ForEach(0..<4, id: \.self) { _ in
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(DCTheme.surface)
                        .aspectRatio(1, contentMode: .fit)
                        .overlay {
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(DCTheme.hairline, lineWidth: DCTheme.hairlineWidth)
                        }
                }
            }
            .padding(.top, 2)

            Spacer(minLength: 0)
        }
        .padding(10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .accessibilityHidden(true)
    }
}

private struct TabMiniWebPlaceholder: View {
    let title: String

    private static let lineColor = Color(light: 0xDDD6CC, dark: 0x2E2B27)
    private static let blockColor = Color(light: 0xDCD3C4, dark: 0x2E2A24)
    private static let textColor = Color(light: 0x1E1E1E, dark: 0xE8E6E1)

    var body: some View {
        GeometryReader { proxy in
            let innerWidth = max(40, proxy.size.width - 20)
            VStack(alignment: .leading, spacing: 6) {
                Text(title)
                    .font(.system(size: 11, weight: .bold, design: .serif))
                    .foregroundStyle(Self.textColor)
                    .lineLimit(2)
                    .padding(.trailing, 30)

                Capsule()
                    .fill(Self.lineColor)
                    .frame(width: innerWidth * 0.80, height: 6)

                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(Self.blockColor)
                    .frame(height: 44)

                Capsule()
                    .fill(Self.lineColor)
                    .frame(height: 6)
                Capsule()
                    .fill(Self.lineColor)
                    .frame(width: innerWidth * 0.90, height: 6)
                Capsule()
                    .fill(Self.lineColor)
                    .frame(width: innerWidth * 0.70, height: 6)

                Spacer(minLength: 0)
            }
            .padding(10)
        }
        .accessibilityHidden(true)
    }
}

// MARK: - Closed Tab Undo Toast (`PhoneTabs.dc.html` Frame 3)

struct TabClosedUndoToast: View {
    let message: String
    let action: TabClosedToastState.Action?
    var symbol: String?
    var accentSymbol = false
    /// Swipe down dismisses the toast.
    var onDismiss: (() -> Void)?
    var onTap: (@MainActor () -> Void)?
    @Environment(\.dynamicTypeSize) private var typeSize

    static let undoGold = Color(light: 0xE8BD55, dark: 0x8A6200)

    var body: some View {
        // At accessibility sizes the button goes under the whole message (board frame 13).
        let large = typeSize.isAccessibilitySize
        let layout = large ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 4)) : AnyLayout(HStackLayout(spacing: 10))
        return layout {
            HStack(spacing: 10) {
                if let symbol {
                    Image(systemName: symbol)
                        .foregroundStyle(accentSymbol ? Self.undoGold : DCTheme.ground)
                        .accessibilityHidden(true)
                }
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(DCTheme.ground)
                    .lineLimit(large ? nil : 2)
                    .fixedSize(horizontal: false, vertical: large)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("tabClosedToast")
                    .accessibilityAddTraits(onTap == nil ? [] : .isButton)
            }

            if let action {
                Button {
                    DCHaptics.tap()
                    action.run()
                } label: {
                    Text(verbatim: action.title)
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(Self.undoGold)
                        .padding(.horizontal, 12)
                        .frame(minHeight: DCTheme.controlHeight)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(action.accessibilityLabel ?? action.title)
                .accessibilityIdentifier("tabClosedUndoButton")
            }
        }
        .padding(.leading, 16)
        .padding(.trailing, action == nil ? 16 : 6)
        .padding(.vertical, 4)
        .frame(minHeight: 52)
        .background(
            DCTheme.ink,
            in: RoundedRectangle(cornerRadius: DCTheme.radiusLg, style: .continuous)
        )
        .dcShadowPop()
        .onTapGesture { onTap?() }
        .gesture(DragGesture(minimumDistance: 12).onEnded { drag in
            if drag.translation.height > 24 { onDismiss?() }
        })
    }
}

// MARK: - Glass Capsule Surface

struct TabGlassCapsuleSurface: ViewModifier {
    let reduceTransparency: Bool
    let increasedContrast: Bool

    func body(content: Content) -> some View {
        if reduceTransparency || increasedContrast {
            content
                .background(DCTheme.surface, in: Capsule())
                .overlay {
                    Capsule().strokeBorder(DCTheme.borderStrong, lineWidth: 1)
                }
        } else if #available(iOS 26.0, *) {
            content
                .background {
                    Capsule()
                        .fill(.clear)
                        .glassEffect(.regular, in: .capsule)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
        } else {
            content
                .background(.bar, in: Capsule())
                .overlay {
                    Capsule().strokeBorder(Color.primary.opacity(0.14), lineWidth: DCTheme.hairlineWidth)
                }
                .shadow(color: .black.opacity(0.18), radius: 14, y: 6)
        }
    }
}

// MARK: - Hardware Keyboard Shortcuts Responder (⌘T, ⌘W, ⌃Tab, ⌃⇧Tab)

enum TabCycleShortcutGate {
    @MainActor private static var lastFireAt: ContinuousClock.Instant?

    @MainActor static func postOncePerKeystroke(_ command: WorkspaceCommand) {
        let now = ContinuousClock.now
        if let lastFireAt, now - lastFireAt <= .milliseconds(40) { return }
        lastFireAt = now
        command.post()
    }
}

private extension UIResponder {
    @objc func dcHandleNextTabKeyCommand(_ sender: Any?) {
        MainActor.assumeIsolated {
            TabCycleShortcutGate.postOncePerKeystroke(.nextTab)
        }
    }

    @objc func dcHandlePreviousTabKeyCommand(_ sender: Any?) {
        MainActor.assumeIsolated {
            TabCycleShortcutGate.postOncePerKeystroke(.previousTab)
        }
    }
}

/// Installs priority `UIKeyCommand`s on the window's root view controller so `⌃Tab` and `⌃⇧Tab`
/// cycle tabs reliably on iPad even when `WKWebView` or UIKit focus navigation is active.
struct TabKeyCommandResponder: UIViewRepresentable {
    func makeUIView(context: Context) -> AnchorView {
        let view = AnchorView()
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = false
        view.isAccessibilityElement = false
        view.accessibilityElementsHidden = true
        return view
    }

    func updateUIView(_ uiView: AnchorView, context: Context) {
        uiView.installIfNeeded()
    }

    final class AnchorView: UIView {
        override func didMoveToWindow() {
            super.didMoveToWindow()
            installIfNeeded()
        }

        func installIfNeeded() {
            guard let rootVC = window?.rootViewController else { return }
            let nextAction = #selector(UIResponder.dcHandleNextTabKeyCommand(_:))
            let alreadyInstalled = rootVC.keyCommands?.contains(where: { $0.action == nextAction }) == true
            guard !alreadyInstalled else { return }

            let nextTab = UIKeyCommand(
                input: "\t",
                modifierFlags: .control,
                action: nextAction
            )
            nextTab.discoverabilityTitle = String(localized: "Show Next Tab", comment: "Keyboard shortcut command to switch to the next open tab")
            nextTab.wantsPriorityOverSystemBehavior = true

            let prevTab = UIKeyCommand(
                input: "\t",
                modifierFlags: [.control, .shift],
                action: #selector(UIResponder.dcHandlePreviousTabKeyCommand(_:))
            )
            prevTab.discoverabilityTitle = String(localized: "Show Previous Tab", comment: "Keyboard shortcut command to switch to the previous open tab")
            prevTab.wantsPriorityOverSystemBehavior = true

            rootVC.addKeyCommand(nextTab)
            rootVC.addKeyCommand(prevTab)
            TabKeyCommands.make().forEach(rootVC.addKeyCommand)
        }
    }
}

// MARK: - UIKit Accessibility Tree Walker (Used by Unit Tests & Optional `-dc-tab-ax-debug` UI Test Hook)

#if DEBUG
@MainActor
enum TabCardAccessibilityInspector {
    /// Finds the live UIAccessibility element in `root` matching `identifier` by walking
    /// both `accessibilityElements` containers and `UIView` subview hierarchies.
    static func findElement(withIdentifier identifier: String, in root: Any) -> NSObject? {
        guard let object = root as? NSObject else { return nil }
        if let touchView = object as? TabCardTouchLayer.TouchView,
           "tabOverviewCard-\(touchView.cardTabID)" == identifier {
            return touchView
        }
        if let ident = (object as? UIAccessibilityIdentification)?.accessibilityIdentifier,
           ident == identifier,
           object.isAccessibilityElement {
            return object
        }
        if let view = object as? UIView {
            for subview in view.subviews {
                if let match = findElement(withIdentifier: identifier, in: subview) {
                    return match
                }
            }
        }
        if let elements = object.accessibilityElements {
            for child in elements {
                if let match = findElement(withIdentifier: identifier, in: child) {
                    return match
                }
            }
        }
        let count = object.accessibilityElementCount()
        if count != NSNotFound, count > 0 {
            for idx in 0..<count {
                if let child = object.accessibilityElement(at: idx),
                   let match = findElement(withIdentifier: identifier, in: child) {
                    return match
                }
            }
        }
        return nil
    }

    static func customActionNames(forCardID tabID: String, in root: Any) -> [String] {
        guard let element = findElement(withIdentifier: "tabOverviewCard-\(tabID)", in: root) else {
            return []
        }
        return (element.accessibilityCustomActions ?? []).map(\.name)
    }

    @discardableResult
    static func invokeCustomAction(named actionName: String, forCardID tabID: String, in root: Any) -> Bool {
        guard let element = findElement(withIdentifier: "tabOverviewCard-\(tabID)", in: root),
              let action = element.accessibilityCustomActions?.first(where: { $0.name == actionName }) else {
            return false
        }
        if let handler = action.actionHandler {
            return handler(action)
        }
        if let target = action.target {
            _ = target.perform(action.selector, with: action)
            return true
        }
        return false
    }
}

private struct TabAccessibilityDebugOverlay: View {
    @ObservedObject var tabs: BrowserTabs

    private static func invoke(_ actionName: String, for tabID: String) {
        let windows = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
        for window in windows where !window.isHidden {
            if TabCardAccessibilityInspector.invokeCustomAction(named: actionName, forCardID: tabID, in: window) {
                return
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(tabs.tabs) { tab in
                HStack(spacing: 8) {
                    Button {
                        Self.invoke(String(localized: "Close", comment: "VoiceOver custom action on a tab card to close the tab"), for: tab.id)
                    } label: {
                        Text(verbatim: "\(tab.id)-X")
                            .font(.caption2.monospaced())
                            .frame(width: 52, height: 44)
                            .background(DCTheme.surface, in: RoundedRectangle(cornerRadius: 6))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("tabAXInvoke-\(tab.id)-close")

                    Button {
                        Self.invoke(String(localized: "Move earlier", comment: "VoiceOver custom action on a tab card to move it one position earlier"), for: tab.id)
                    } label: {
                        Text(verbatim: "\(tab.id)-<")
                            .font(.caption2.monospaced())
                            .frame(width: 52, height: 44)
                            .background(DCTheme.surface, in: RoundedRectangle(cornerRadius: 6))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("tabAXInvoke-\(tab.id)-earlier")

                    Button {
                        Self.invoke(String(localized: "Move later", comment: "VoiceOver custom action on a tab card to move it one position later"), for: tab.id)
                    } label: {
                        Text(verbatim: "\(tab.id)->")
                            .font(.caption2.monospaced())
                            .frame(width: 52, height: 44)
                            .background(DCTheme.surface, in: RoundedRectangle(cornerRadius: 6))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("tabAXInvoke-\(tab.id)-later")
                }
            }
        }
        .padding(.leading, 16)
        .padding(.top, 68)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}
#endif
