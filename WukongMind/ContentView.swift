import Combine
import SwiftUI

struct ContentView: View {
    @ObservedObject var app: AppModel
    @ObservedObject private var tabs: BrowserTabs
    @ObservedObject private var router: PresentationRouter
    @State private var addressFocusRequest = 0
    /// The last `AppModel.assistantRequest` shown.
    @State private var handledAssistantRequest = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    init(app: AppModel) {
        self.app = app
        tabs = app.tabs
        router = app.router
    }

    private static var hardwareSafeAreaBottom: CGFloat {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first(where: { !$0.isHidden && $0.windowLevel == .normal })?
            .safeAreaInsets.bottom ?? 0
    }

    var body: some View {
        let _ = PerfProbe.hit("ContentView.body")
        GeometryReader { proxy in
            ContentWorkspaceStage(
                app: app,
                tabs: tabs,
                router: router,
                containerSize: proxy.size,
                safeBottom: max(proxy.safeAreaInsets.bottom, Self.hardwareSafeAreaBottom),
                actions: actions,
                addressFocusRequest: addressFocusRequest,
                onShowBrowser: showBrowser
            )
        }
        // `GeometryReader` can skip re-evaluating its content closure across UIKit
        // interface-orientation transitions on iPad; `onGeometryChange` tracks the
        // live container width reliably across rotations and multitasking resizes.
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width
        } action: { width in
            updateLayout(forWidth: width)
        }
        .background(DCTheme.pageBackground)
        // First-run step 3: the Agent's first run over the page.
        .firstRunHost(app: app)
        #if DEBUG
        .modifier(DebugWindowWidth())
        .overlay(alignment: .topLeading) {
            if AssistantDebug.has("-dc-state-debug"), router.drawerPhase != .shown {
                AppStateDigestDebugView(app: app)
            }
        }
        .overlay(alignment: .bottomLeading) {
            if AssistantDebug.has("-dc-perf-probe") { PerfTimelineState() }
        }
        #endif
        .task {
            #if DEBUG
            app.applyDebugLaunchArguments()
            if let value = AssistantDebug.value("-dc-bar"), let position = BrowserBarPosition(rawValue: value) {
                app.settings.browserBarPosition = position
            }
            if ProcessInfo.processInfo.arguments.contains("-dc-add-forum") {
                try? await Task.sleep(for: .seconds(1.5))
                app.router.item = .addForum
            }
            #endif
            app.restorePendingTasksIfNeeded()
        }
        #if DEBUG
        .task { await app.runPresentationTestTrigger() }
        #endif
        .onOpenURL { url in
            app.handleDeepLink(url)
        }
        .onChange(of: app.assistantRequest, initial: true) {
            // A shared link asked for the assistant (summary/chat/agent),
            // possibly before this view existed (a cold launch).
            guard app.assistantRequest != handledAssistantRequest else { return }
            handledAssistantRequest = app.assistantRequest
            app.showAIView()
        }
        .modifier(AIDrawerCoordinator(app: app))
        .onReceive(NotificationCenter.default.publisher(for: .dcWorkspaceCommand)) { notification in
            if let command = WorkspaceCommand(notification) { perform(command) }
        }
        .modifier(AIDrawerModifier(
            app: app,
            onOpenURL: { _ in showBrowser() },
            onForumAdded: forumAdded
        ))
        // Every root sheet, cover and alert (PresentationRouter.swift); inside
        // the drawer while it is up.
        .modifier(RouterHost(
            app: app,
            active: router.rootHostIsActive,
            onForumAdded: forumAdded
        ))
    }

    private func openPanelRoute(_ route: ExpandedPanelRoute) {
        withAnimation(DCMotion.respecting(reduceMotion)) { app.openPanelRoute(route) }
    }

    private func forumAdded(_ forum: Forum) {
        app.openForum(forum)
    }

    /// The side-by-side page and AI panel layout needs a window wide enough
    /// for both (iPad, not an iPhone in landscape: too short to keep the
    /// panel usable). Narrower windows, iPad included, get the bottom bar and
    /// the drawer.
    static func usesSplitLayout(
        width: CGFloat,
        idiom: UIUserInterfaceIdiom = UIDevice.current.userInterfaceIdiom
    ) -> Bool {
        idiom != .phone && width >= DCTheme.splitLayoutMinimumWidth
    }

    /// Crossing the threshold moves the views inside the system's own size
    /// transition (rotation, Split View, Stage Manager resize), which already
    /// animates; an extra SwiftUI animation on top makes a resizing List (the
    /// Forums home grid) loop in UICollectionView self-sizing and crash.
    /// Widening past it closes the drawer (the panel takes over); narrowing
    /// leaves the drawer closed (the AI button opens it).
    private func updateLayout(forWidth width: CGFloat) {
        guard width > 0 else { return }
        #if DEBUG
        let forceSplit = UIDevice.current.userInterfaceIdiom != .phone && AssistantDebug.has("-dc-force-split")
        #else
        let forceSplit = false
        #endif
        let next = forceSplit ? true : WorkspaceMetrics.nextIsSplit(current: router.splitLayout, width: width)
        let wideSummary = WorkspaceMetrics.usesTwoColumnSummary(windowWidth: width, isSplit: next)
        guard next != router.splitLayout || wideSummary != router.usesWideDrawerSummary || router.windowWidth != width else { return }
        var transaction = Transaction(animation: nil)
        transaction.disablesAnimations = true
        let changedSplit = next != router.splitLayout
        withTransaction(transaction) {
            if router.windowWidth != width {
                router.windowWidth = width
            }
            if router.usesWideDrawerSummary != wideSummary {
                router.usesWideDrawerSummary = wideSummary
            }
            if changedSplit {
                router.splitLayout = next
                if next {
                    // The drawer was the reader's AI view (or a hand-off asked
                    // for it before the first width was known): keep it as the
                    // panel, and leave no drawer request armed.
                    router.splitPanelMode = router.wantsDrawer ? .shown : .auto
                    router.closeDrawer()
                } else if router.splitPanelDragWidth != nil {
                    router.splitPanelDragWidth = nil
                }
            }
        }
        if changedSplit {
            app.syncDrawer()
        }
    }

    private var actions: BrowserActions {
        BrowserActions(
            showLoginInfo: { app.router.item = .loginInfo },
            addForum: { app.router.item = .addForum },
            translatePosts: { app.router.item = .translatePosts },
            openAssistant: openAssistant,
            openPanel: openPanelRoute,
            openForum: { forum in
                app.openForum(forum)
                showBrowser()
            },
            showForumsHome: {
                app.showForumsHome()
                showBrowser()
            },
            openHistory: { openPanelRoute(.history) },
            openSettings: { openPanelRoute(.settings) },
            showShareHowTo: { app.router.item = .shareHowTo }
        )
    }

    // MARK: AI view (drawer or panel)

    /// The page comes forward: a large drawer lowers to medium so the page
    /// shows (the split layout shows both).
    private func showBrowser() {
        if router.usesDrawer, router.drawerDetent == .large {
            withAnimation(DCMotion.respecting(reduceMotion, DCMotion.smooth)) { router.drawerDetent = .medium }
        }
    }

    private func openAssistant() {
        PerfProbe.mark("tap.handler")
        if router.usesDrawer, router.wantsDrawer {
            router.closeDrawer()
            return
        }
        app.showAIView()
    }

    // MARK: Keyboard commands

    private func perform(_ command: WorkspaceCommand) {
        // Not over the first-launch walkthrough.
        guard app.settings.hasCompletedOnboarding else { return }
        let browser = app.browser
        switch command {
        case .focusAddress:
            if router.isTabOverviewPresented {
                app.dismissTabOverview(reduceMotion: reduceMotion)
            }
            showBrowser()
            // The drawer covers the bar.
            if router.usesDrawer { router.closeDrawer() }
            addressFocusRequest += 1
            browser.focusAddressBar()
            router.addressEditRevision &+= 1
        case .newTab:
            if app.openNewTabFromUI(reduceMotion: reduceMotion) != nil {
                addressFocusRequest += 1
                app.browser.focusAddressBar()
                router.addressEditRevision &+= 1
            }
        case .closeTab:
            _ = app.closeTabWithUndo(id: app.tabs.currentTabID)
        case .reopenTab:
            if app.reopenNewestClosedTab() != nil, router.isTabOverviewPresented {
                app.dismissTabOverview(reduceMotion: reduceMotion)
            }
        case .nextTab:
            if router.isTabOverviewPresented {
                app.dismissTabOverview(reduceMotion: reduceMotion)
            }
            _ = app.switchNextTab()
        case .previousTab:
            if router.isTabOverviewPresented {
                app.dismissTabOverview(reduceMotion: reduceMotion)
            }
            _ = app.switchPreviousTab()
        case .reload:
            if browser.currentURL != nil { browser.reload() }
        case .back:
            withAnimation(DCMotion.respecting(reduceMotion)) { browser.navigateBack() }
        case .forward:
            browser.goForward()
        case .forumsHome:
            withAnimation(DCMotion.respecting(reduceMotion)) { app.showForumsHome() }
            showBrowser()
        case .settings:
            openPanelRoute(.settings)
        case .history:
            openPanelRoute(.history)
        case .togglePanel:
            app.toggleAIView()
        case .nextResult:
            if app.browseCursor.hasNext { Task { await app.next() } }
        case .previousResult:
            if app.browseCursor.hasPrevious { Task { await app.previous() } }
        }
    }
}

/// Dedicated `@ObservedObject` view inside `ContentView`'s `GeometryReader` so `tabs` and
/// `router` changes always invalidate the stage body directly without `GeometryReader` closure caching.
private struct ContentWorkspaceStage: View {
    @ObservedObject var app: AppModel
    @ObservedObject var tabs: BrowserTabs
    @ObservedObject var router: PresentationRouter
    let containerSize: CGSize
    let safeBottom: CGFloat
    let actions: BrowserActions
    let addressFocusRequest: Int
    let onShowBrowser: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let liveWidth = router.windowWidth > 0 ? router.windowWidth : containerSize.width
        let overviewShown = router.isTabOverviewPresented
        let isPadOverview = UIDevice.current.userInterfaceIdiom == .pad && liveWidth >= 680
        let cols = TabOverviewTransitionMetrics.columnCount(
            isPadOverview: isPadOverview,
            isAccessibilitySize: dynamicTypeSize.isAccessibilitySize
        )
        let activeIndex = tabs.index(of: tabs.currentTabID) ?? 0
        let zoomAnchor = TabOverviewTransitionMetrics.cardZoomAnchor(
            index: activeIndex,
            columnCount: cols,
            isPadOverview: isPadOverview
        )
        let usesZoom = TabOverviewTransitionMetrics.usesZoom(reduceMotion: reduceMotion)
        let isSplit = router.splitLayout ?? ContentView.usesSplitLayout(width: liveWidth)
        let barPosition = isSplit ? BrowserBarPosition.top : app.settings.browserBarPosition.resolved(isSplit: false)
        let activeBrowser = tabs.currentTab.browser

        ZStack {
            WorkspaceView(
                app: app,
                browser: activeBrowser,
                router: router,
                width: liveWidth,
                actions: actions,
                addressFocusRequest: addressFocusRequest,
                onOpenURL: { _ in onShowBrowser() }
            )
            .scaleEffect(overviewShown && usesZoom ? 0.52 : 1.0, anchor: zoomAnchor)
            .opacity(overviewShown ? 0 : 1)
            .allowsHitTesting(!overviewShown)

            if overviewShown {
                TabOverviewView(
                    app: app,
                    tabs: tabs,
                    containerWidth: liveWidth,
                    safeAreaBottom: safeBottom
                )
                .transition(
                    usesZoom
                        ? .scale(scale: 1.08, anchor: zoomAnchor).combined(with: .opacity)
                        : .opacity
                )
                .zIndex(2)
            }
        }
        .overlay(alignment: .bottom) {
            if !overviewShown, let toast = app.tabClosedToast {
                let bottomOffset: CGFloat = if isSplit || barPosition == .top {
                    max(16, safeBottom)
                } else {
                    max(8, safeBottom - 4) + 64
                }
                TabClosedUndoToast(message: toast.message, action: toast.action, symbol: toast.symbol, accentSymbol: toast.accentSymbol, onDismiss: { app.dismissTabClosedToast() })
                .frame(maxWidth: isSplit ? 460 : .infinity)
                .padding(.horizontal, 16)
                .padding(.bottom, bottomOffset)
                .ignoresSafeArea(.container, edges: .bottom)
                .transition(DCMotion.slide(.bottom, reduceMotion: reduceMotion))
                .zIndex(3)
            }
        }
        .animation(DCMotion.respecting(reduceMotion, DCMotion.spring), value: app.tabClosedToast?.id)
        .background {
            TabKeyCommandResponder()
                .frame(width: 0, height: 0)
        }
    }
}

/// Callbacks the browser bar needs from the screen that owns sheets.
struct BrowserActions {
    var showLoginInfo: () -> Void
    var addForum: () -> Void
    /// Translate the posts on screen into the reading language.
    var translatePosts: () -> Void = {}
    /// The bar's AI button: opens the drawer, or shows the panel.
    var openAssistant: () -> Void = {}
    /// History and Settings: sheets over the drawer, the panel in the split.
    var openPanel: (ExpandedPanelRoute) -> Void = { _ in }
    var openForum: (Forum) -> Void
    var showForumsHome: () -> Void
    /// Home's top bar.
    var openHistory: () -> Void = {}
    var openSettings: () -> Void = {}
    /// The Share how-to page ("Share from Safari or Chrome" on Home).
    var showShareHowTo: (() -> Void)?
}

/// The web view, with Home over it when no page is loaded or the user asked
/// for it. The web view stays mounted so its page and scroll position
/// survive a trip to Home. The result cards
/// (ResultCards.swift) sit at the bottom of the page, the crash banner at
/// the top; neither covers the browser bar, which is outside this view.
struct BrowserContent: View {
    @ObservedObject var app: AppModel
    @ObservedObject var browser: ForumBrowserModel
    @ObservedObject var voice: VoiceController
    let actions: BrowserActions
    /// Room the cards leave at the bottom (above the floating browser bar).
    var cardsBottomInset: CGFloat = 0
    /// Bottom inset for Home (defaults to `cardsBottomInset`; clears the edit bar while editing).
    var homeBottomInset: CGFloat? = nil
    /// Room Home and top banners leave under the floating iPhone top bar.
    var floatingTopBarInset: CGFloat = 0
    /// iPhone: the page runs under the bottom toolbar and the home indicator
    /// (WKWebView insets its own scroll view); the cards stay above them.
    var webViewIgnoresBottomSafeArea = false
    /// Split layout with the panel hidden: the Dock floats bottom-right.
    var dockFloatsTrailing = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Defers mounting the Home overlay by one run-loop turn on tap so `AddressEditBar`
    /// mounts and requests keyboard focus first without waiting on Home's first frame.
    @State private var isHomeOverlayMounted = false

    var body: some View {
        let showsHomeOverlay = browser.isEditingAddress && !browser.showsForumsHome
        let showsHome = browser.showsForumsHome || (showsHomeOverlay && isHomeOverlayMounted)
        let blocksWebView = browser.showsForumsHome || showsHomeOverlay
        ZStack {
            BrowserTabsWebHost(tabs: app.tabs, router: app.router)
                .background(Color(uiColor: .systemBackground))
                .ignoresSafeArea(.container, edges: webViewIgnoresBottomSafeArea ? .bottom : [])
                .ignoresSafeArea(.keyboard, edges: .bottom)
                .allowsHitTesting(!blocksWebView)
                .accessibilityHidden(blocksWebView)
            if showsHome {
                HomeView(
                    app: app,
                    isEditingAddress: browser.isEditingAddress,
                    currentURL: browser.currentURL,
                    actions: actions
                )
                    .safeAreaPadding(.top, floatingTopBarInset)
                    .safeAreaPadding(.bottom, homeBottomInset ?? cardsBottomInset)
                    .transition(.opacity)
                    .zIndex(1)
                    .accessibilityAction(.escape) {
                        if browser.isEditingAddress {
                            browser.setEditingAddress(false)
                            app.router.addressEditRevision &+= 1
                        }
                    }
            }
        }
        .animation(UIView.areAnimationsEnabled ? .easeOut(duration: 0.18) : nil, value: isHomeOverlayMounted)
        .onChange(of: showsHomeOverlay, initial: true) { _, shown in
            if shown {
                DispatchQueue.main.async {
                    guard browser.isEditingAddress, !browser.showsForumsHome else { return }
                    isHomeOverlayMounted = true
                    if UIAccessibility.isVoiceOverRunning {
                        UIAccessibility.post(notification: .screenChanged, argument: nil)
                    }
                }
            } else {
                isHomeOverlayMounted = false
            }
        }
        .overlay(alignment: .top) {
            if browser.showsCrashNotice, !showsHome {
                WebContentCrashBanner(onReload: browser.retryAfterCrash, onDismiss: browser.dismissCrashNotice)
                    .padding(.top, DCTheme.spacingS + floatingTopBarInset)
                    .padding(.horizontal, DCTheme.spacingM)
                    .transition(DCMotion.slide(.top, reduceMotion: reduceMotion))
            }
        }
        .overlay(alignment: .top) {
            if let prompt = browser.appOpenPrompt, !showsHome {
                AppOpenBanner(prompt: prompt, onOpen: browser.confirmAppOpen, onDismiss: browser.dismissAppOpenPrompt)
                    .padding(.top, DCTheme.spacingS + floatingTopBarInset)
                    .padding(.horizontal, DCTheme.spacingM)
                    .transition(DCMotion.slide(.top, reduceMotion: reduceMotion))
            }
        }
        .overlay(alignment: .top) {
            PagePDFPillHost(export: app.pdfExport)
                .padding(.top, DCTheme.spacingS + floatingTopBarInset)
                .padding(.horizontal, DCTheme.spacingM)
        }
        .overlay(alignment: .bottom) {
            // Cards, then the Dock or a row (Dock.swift); the Dock stays over
            // the Forums home (a session can start there).
            DockLayer(
                app: app,
                browser: browser,
                voice: voice,
                router: app.router,
                podcast: app.podcast,
                showsHome: showsHome,
                floatsTrailing: dockFloatsTrailing
            )
            .frame(maxWidth: .infinity, alignment: dockFloatsTrailing ? .trailing : .center)
            .padding(.horizontal, DCTheme.spacingM)
            .padding(.bottom, DCTheme.spacingS + cardsBottomInset)
            .background(alignment: .bottom) {
                // The page height the cards and the voice bar cover, so the
                // bridge's "posts on screen" leaves those out.
                GeometryReader { proxy in
                    Color.clear.preference(key: CoveredHeightKey.self, value: proxy.size.height)
                }
            }
        }
        .onPreferenceChange(CoveredHeightKey.self) { height in
            // Only the padding: nothing floats over the page.
            let covers = height > DCTheme.spacingS + cardsBottomInset + 1
            browser.setCoveredBottomInset(covers ? height : 0)
        }
        #if DEBUG
        .overlay(alignment: .topLeading) {
            if AssistantDebug.has("-dc-browse-debug") {
                VStack(alignment: .leading, spacing: 0) {
                    BrowseDebugState(app: app, browser: app.browser)
                    BrowserBarDebugState(browser: app.browser, progressModel: app.browser.barProgressModel)
                }
            }
        }
        #endif
        .animation(DCMotion.respecting(reduceMotion, DCMotion.spring), value: browser.showsCrashNotice)
        .animation(DCMotion.respecting(reduceMotion, DCMotion.spring), value: browser.appOpenPrompt)
    }
}

/// "This page wants to open <app>": small, non-modal, with Open.
private struct AppOpenBanner: View {
    let prompt: AppOpenPrompt
    let onOpen: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        HStack(spacing: DCTheme.spacingM) {
            Image(systemName: "arrow.up.forward.app.fill")
                .foregroundStyle(DCTheme.ink)
                .accessibilityHidden(true)
            Text(prompt.message ?? String(localized: "This page wants to open \(prompt.appName)"))
                .font(.subheadline.weight(.semibold))
                .frame(maxWidth: .infinity, alignment: .leading)
            if prompt.url != nil {
                Button("Open", action: onOpen)
                    .buttonStyle(DCActionButtonStyle(prominent: true))
                    .accessibilityIdentifier("appOpenBannerOpen")
            }
            Button(action: onDismiss) {
                Image(systemName: "xmark").font(.caption.weight(.bold))
            }
            .buttonStyle(DCIconButtonStyle())
            .accessibilityLabel("Dismiss")
        }
        .padding(.leading, DCTheme.spacingM)
        .padding(.trailing, DCTheme.spacingXS)
        .padding(.vertical, DCTheme.spacingXS)
        .frame(maxWidth: 520)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: DCTheme.cardCornerRadius, style: .continuous))
        .shadow(color: .black.opacity(0.12), radius: 10, y: 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("appOpenBanner")
    }
}

private struct CoveredHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

#if DEBUG
/// `-dc-browse-debug`: the page position and the current list as an
/// accessibility element for UI tests (`browseDebugState`). The highlighted
/// posts are the ones the bridge reports marked on the page; `top` is the
/// first post in the viewport.
private struct BrowseDebugState: View {
    @ObservedObject var app: AppModel
    @ObservedObject var browser: ForumBrowserModel

    private var state: String {
        let context = app.pageContext
        let highlighted = context.highlightedPosts.map(String.init).joined(separator: ",")
        let current = app.browseCursor.index.map { String($0 + 1) } ?? "-"
        return "post=\(context.postNumber.map(String.init) ?? "-") highlighted=\(highlighted) "
            + "cards=\(app.browseCursor.items.count) current=\(current) "
            + "top=\(context.visiblePosts.first.map(String.init) ?? "-")"
    }

    var body: some View {
        Text(verbatim: state)
            .font(.system(size: 2))
            .frame(width: 4, height: 4)
            .opacity(0.02)
            .allowsHitTesting(false)
            .accessibilityLabel(Text(verbatim: state))
            .accessibilityIdentifier("browseDebugState")
    }
}

/// `-dc-browse-debug`: exposes morph progress, rest state, and `WKWebView.scrollView`
/// bottom insets to UI tests (`browserBarDebugState`).
private struct BrowserBarDebugState: View {
    @ObservedObject var browser: ForumBrowserModel
    @ObservedObject var progressModel: BrowserBarProgressModel
    @State private var layoutTick = 0

    private var state: String {
        _ = layoutTick
        _ = browser.barDebugTick
        _ = browser.isLoading
        _ = progressModel.progress
        let scrollView = browser.webView.scrollView
        let morph = browser.barMorphState
        let topInset = scrollView.adjustedContentInset.top
        let sample = BrowserScrollSample(
            offsetY: scrollView.contentOffset.y + topInset,
            contentHeight: scrollView.contentSize.height,
            viewportHeight: scrollView.bounds.height - topInset,
            bottomInset: scrollView.adjustedContentInset.bottom,
            boundsHeight: scrollView.bounds.height
        )
        let offsetY = Int(sample.offsetY.rounded())
        let maxOffsetY = Int(sample.maxOffsetY.rounded())
        let insetTop = Int(scrollView.contentInset.top.rounded())
        let insetBottom = Int(scrollView.contentInset.bottom.rounded())
        let adjustedBottom = Int(scrollView.adjustedContentInset.bottom.rounded())
        return String(
            format: "p=%.3f displayP=%.3f minimized=%d atRest=%d insetBottom=%d adjustedBottom=%d offsetY=%d maxOffsetY=%d minCount=%d expCount=%d insetTop=%d",
            morph.progress,
            browser.barProgress,
            browser.isChromeMinimized ? 1 : 0,
            morph.isAtRest ? 1 : 0,
            insetBottom,
            adjustedBottom,
            offsetY,
            maxOffsetY,
            morph.minimizeCount,
            morph.expandCount,
            insetTop
        )
    }

    var body: some View {
        Text(verbatim: state)
            .font(.system(size: 2))
            .frame(width: 4, height: 4)
            .opacity(0.02)
            .allowsHitTesting(false)
            .accessibilityLabel(Text(verbatim: state))
            .accessibilityIdentifier("browserBarDebugState")
            .onReceive(browser.webView.scrollView.publisher(for: \.contentSize)) { _ in
                layoutTick &+= 1
            }
            .onReceive(browser.webView.scrollView.publisher(for: \.contentInset)) { _ in
                layoutTick &+= 1
            }
    }
}
#endif

/// Non-blocking notice after the page's web process quit more than once in a
/// short time (auto-reload is paused so it can't loop).
private struct WebContentCrashBanner: View {
    let onReload: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        HStack(spacing: DCTheme.spacingM) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(DCTheme.warning)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text("This page stopped responding")
                    .font(.subheadline.weight(.semibold))
                Text("It closed unexpectedly more than once.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            Spacer(minLength: 0)
            Button("Reload", action: onReload)
                .buttonStyle(DCActionButtonStyle(prominent: true))
                .accessibilityIdentifier("crashBannerReload")
            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.caption.weight(.bold))
            }
            .buttonStyle(DCIconButtonStyle())
            .accessibilityLabel("Dismiss")
        }
        .padding(.leading, DCTheme.spacingM)
        .padding(.trailing, DCTheme.spacingXS)
        .padding(.vertical, DCTheme.spacingXS)
        .frame(maxWidth: 520)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: DCTheme.cardCornerRadius, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DCTheme.cardCornerRadius, style: .continuous)
                .stroke(DCTheme.warning.opacity(0.35))
        }
        .shadow(color: .black.opacity(0.12), radius: 10, y: 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("webContentCrashBanner")
    }
}


/// How the bar shows a page's address.
enum BrowserAddress {
    /// Host without "www.", as Safari shows it.
    static func host(_ url: URL?) -> String {
        guard let host = url?.host() else { return "" }
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }

    /// Host and path without the scheme (the part people read); a bare "/"
    /// path is dropped. Middle truncation keeps both ends visible.
    static func display(_ url: URL?) -> String {
        guard let url else { return "" }
        var text = host(url)
        let path = url.path()
        if !path.isEmpty, path != "/" { text += path }
        if let query = url.query(), !query.isEmpty { text += "?" + query }
        return text.isEmpty ? url.absoluteString : text
    }
}

/// Why an address typed into the bar could not be opened.
struct AddressError: Identifiable {
    let address: String
    let hasForum: Bool

    var id: String { address }

    private var isPath: Bool {
        let text = address.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.hasPrefix("/") || (!text.contains(".") && text.contains("/"))
    }

    var title: String {
        address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? String(localized: "Enter an address")
            : String(localized: "Can’t open this address")
    }

    var message: String {
        if isPath, !hasForum {
            return String(localized: "Open a site first, then enter a path such as /about.")
        }
        return hasForum
            ? String(localized: "Enter a web address such as en.wikipedia.org or a full https:// link. A path such as /about opens on the current site.")
            : String(localized: "Enter a web address such as en.wikipedia.org or a full https:// link.")
    }
}

/// Thin page-load progress line along the bar's edge next to the page. It
/// fades out when loading ends, so the bar never changes height.
struct LoadingLine: View {
    let progress: Double
    let isLoading: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        GeometryReader { proxy in
            Capsule()
                .fill(DCTheme.gold)
                .frame(width: proxy.size.width * max(0.06, min(1, progress)))
                .animation(reduceMotion ? nil : .easeOut(duration: 0.25), value: progress)
        }
        .frame(height: 2.5)
        .opacity(isLoading ? 1 : 0)
        .animation(.easeOut(duration: isLoading ? 0.1 : 0.45), value: isLoading)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

struct LoginReadinessView: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var app: AppModel
    @ObservedObject private var browser: ForumBrowserModel

    init(app: AppModel) {
        self.app = app
        _browser = ObservedObject(wrappedValue: app.browser)
    }

    /// Nil on a site without a sign-in page: the entries below are then hidden.
    private var loginURL: URL? { app.loginURL }

    private var forumHost: String {
        browser.homeSiteURL.map { ForumSite.host(of: $0) } ?? String(localized: "the site")
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    // Explicit rows: LabeledContent stretches these rows to
                    // several hundred points on compact (iPhone) widths.
                    statusRow("Site session") {
                        Label(
                            browser.isAuthenticated ? "Signed in" : "Not signed in",
                            systemImage: browser.isAuthenticated
                                ? "checkmark.circle.fill"
                                : "person.crop.circle.badge.questionmark"
                        )
                        .foregroundStyle(browser.isAuthenticated ? DCTheme.success : .secondary)
                    }
                } header: {
                    Text("Status")
                } footer: {
                    Text(forumHost)
                }

                Section("Signing in") {
                    Text("Sign in on the site’s page with your username and password, email link, or single sign-on. Your session stays in this app’s browser, so summaries and Ask this site can read pages you can see.")
                    .foregroundStyle(.secondary)
                }

                if let loginURL {
                    Section {
                        Button {
                            app.loadLogin()
                            dismiss()
                        } label: {
                            Label("Open site sign in", systemImage: "person.badge.key")
                        }

                        Link(destination: loginURL) {
                            Label("Open sign in in Safari", systemImage: "safari")
                        }
                    }
                }
            }
            .navigationTitle("Site Login")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .keyboardShortcut(.cancelAction)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .dcFormSheet()
    }

    private func statusRow<Value: View>(
        _ title: LocalizedStringKey,
        @ViewBuilder value: () -> Value
    ) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(title)
            Spacer(minLength: 12)
            value()
                .multilineTextAlignment(.trailing)
        }
    }
}

#Preview {
    ContentView(app: AppModel())
        .frame(width: 1_200, height: 820)
}
